package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

const publicIPProbeTimeout = 3 * time.Second
const publicIPProbeBodyLimit = 4096

var (
	publicIPv4ProbeURLs = []string{
		"https://api.ipify.org",
		"https://ipv4.icanhazip.com",
	}
	publicIPv6ProbeURLs = []string{
		"https://api6.ipify.org",
		"https://ipv6.icanhazip.com",
	}
	nodeAddressCache = struct {
		sync.Mutex
		ipv4      string
		ipv6      string
		expiresAt time.Time
	}{}
)

func outboundIP(network, address string) string {
	conn, err := net.DialTimeout(network, address, time.Second)
	if err != nil {
		return ""
	}
	defer conn.Close()

	if addr, ok := conn.LocalAddr().(*net.UDPAddr); ok && addr.IP != nil {
		return addr.IP.String()
	}
	return ""
}

func reportableInterfaceIP(ip net.IP, publicOnly bool) bool {
	if ip == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() {
		return false
	}
	return !publicOnly || (ip.IsGlobalUnicast() && !isBlockedTargetIP(ip))
}

func fallbackInterfaceIPs(publicOnly bool) (string, string) {
	var ipv4, ipv6 string
	interfaces, err := net.Interfaces()
	if err != nil {
		return "", ""
	}

	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}

		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			var ip net.IP
			switch value := addr.(type) {
			case *net.IPNet:
				ip = value.IP
			case *net.IPAddr:
				ip = value.IP
			}
			if !reportableInterfaceIP(ip, publicOnly) {
				continue
			}
			if ip4 := ip.To4(); ip4 != nil {
				if ipv4 == "" {
					ipv4 = ip4.String()
				}
				continue
			}
			if ip.To16() != nil && ipv6 == "" {
				ipv6 = ip.String()
			}
		}
	}

	return ipv4, ipv6
}

func publicIPHTTPClient(network string) *http.Client {
	dialer := &net.Dialer{Timeout: publicIPProbeTimeout}
	return &http.Client{
		CheckRedirect: refuseRedirect,
		Transport: &http.Transport{
			Proxy: http.ProxyFromEnvironment,
			DialContext: func(ctx context.Context, _ string, addr string) (net.Conn, error) {
				return dialer.DialContext(ctx, network, addr)
			},
			TLSHandshakeTimeout: publicIPProbeTimeout,
		},
		Timeout: publicIPProbeTimeout,
	}
}

func extractPublicIP(body string, wantIPv6 bool) string {
	fields := strings.FieldsFunc(body, func(r rune) bool {
		return !((r >= '0' && r <= '9') || (r >= 'a' && r <= 'f') || (r >= 'A' && r <= 'F') || r == '.' || r == ':')
	})
	for _, field := range fields {
		ip := net.ParseIP(strings.Trim(field, "[]"))
		if ip == nil || isBlockedTargetIP(ip) {
			continue
		}
		if (ip.To4() == nil) == wantIPv6 {
			return ip.String()
		}
	}
	return ""
}

func fetchPublicIPFromURLs(ctx context.Context, client *http.Client, urls []string, wantIPv6 bool) string {
	for _, rawURL := range urls {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
		if err != nil {
			continue
		}
		req.Header.Set("User-Agent", "donson-monitor-agent/"+Version)
		resp, err := client.Do(req)
		if err != nil {
			continue
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, publicIPProbeBodyLimit))
		_ = resp.Body.Close()
		if readErr != nil || resp.StatusCode < 200 || resp.StatusCode >= 300 {
			continue
		}
		if ip := extractPublicIP(string(body), wantIPv6); ip != "" {
			return ip
		}
	}
	return ""
}

func publicIPAddresses() (string, string) {
	ctx, cancel := context.WithTimeout(context.Background(), publicIPProbeTimeout)
	defer cancel()

	var ipv4, ipv6 string
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		ipv4 = fetchPublicIPFromURLs(ctx, publicIPHTTPClient("tcp4"), publicIPv4ProbeURLs, false)
	}()
	go func() {
		defer wg.Done()
		ipv6 = fetchPublicIPFromURLs(ctx, publicIPHTTPClient("tcp6"), publicIPv6ProbeURLs, true)
	}()
	wg.Wait()
	return ipv4, ipv6
}

func localIPAddresses() (string, string) {
	if ipMode == "off" {
		return "", ""
	}
	now := time.Now()
	nodeAddressCache.Lock()
	if now.Before(nodeAddressCache.expiresAt) {
		ipv4, ipv6 := nodeAddressCache.ipv4, nodeAddressCache.ipv6
		nodeAddressCache.Unlock()
		return ipv4, ipv6
	}
	nodeAddressCache.Unlock()

	source := addressSource{external: publicIPAddresses, interfaces: fallbackInterfaceIPs, outbound: outboundIP}
	ipv4, ipv6 := source.read(ipMode)
	ttl := basicInfoRefreshInterval
	if ipv4 == "" && ipv6 == "" {
		ttl = 5 * time.Minute
	}
	nodeAddressCache.Lock()
	nodeAddressCache.ipv4 = ipv4
	nodeAddressCache.ipv6 = ipv6
	nodeAddressCache.expiresAt = time.Now().Add(ttl)
	nodeAddressCache.Unlock()
	return ipv4, ipv6
}

type addressSource struct {
	external   func() (string, string)
	interfaces func(publicOnly bool) (string, string)
	outbound   func(network, address string) string
}

// Third-party address lookup and reporting a private fallback address each
// require an explicit choice. Invalid settings fail closed before sampling.
func (s addressSource) read(mode string) (string, string) {
	switch mode {
	case "local":
		return s.interfaces(true)
	case "public":
		return s.external()
	case "legacy":
		// Previous behavior used an outbound route or interface when a
		// service could not determine one of the address families.
	default:
		return "", ""
	}
	ipv4, ipv6 := s.external()
	if ipv4 != "" && ipv6 != "" {
		return ipv4, ipv6
	}

	if ipv4 == "" {
		ipv4 = s.outbound("udp4", "1.1.1.1:80")
	}
	if ipv6 == "" {
		ipv6 = s.outbound("udp6", "[2606:4700:4700::1111]:80")
	}
	if ipv4 != "" && ipv6 != "" {
		return ipv4, ipv6
	}

	fallbackIPv4, fallbackIPv6 := s.interfaces(false)
	if ipv4 == "" {
		ipv4 = fallbackIPv4
	}
	if ipv6 == "" {
		ipv6 = fallbackIPv6
	}
	return ipv4, ipv6
}
