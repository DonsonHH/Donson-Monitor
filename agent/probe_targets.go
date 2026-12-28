package main

import (
	"context"
	"fmt"
	"net"
	"strings"
	"time"
)

var blockedPingTargetCIDRs = mustParseCIDRs(
	"0.0.0.0/8",
	"10.0.0.0/8",
	"100.64.0.0/10",
	"127.0.0.0/8",
	"169.254.0.0/16",
	"172.16.0.0/12",
	"192.0.0.0/24",
	"192.0.2.0/24",
	"192.88.99.0/24",
	"192.168.0.0/16",
	"198.18.0.0/15",
	"198.51.100.0/24",
	"203.0.113.0/24",
	"224.0.0.0/4",
	"240.0.0.0/4",
	"::/128",
	"::1/128",
	"100::/64",
	"2001:db8::/32",
	"2001::/23",
	"2002::/16",
	"3fff::/20",
	"fc00::/7",
	"fe80::/10",
	"ff00::/8",
)

func mustParseCIDRs(cidrs ...string) []*net.IPNet {
	networks := make([]*net.IPNet, 0, len(cidrs))
	for _, cidr := range cidrs {
		_, network, err := net.ParseCIDR(cidr)
		if err != nil {
			panic(err)
		}
		networks = append(networks, network)
	}
	return networks
}

func isBlockedTargetHost(host string) bool {
	normalized := strings.ToLower(strings.Trim(strings.TrimSpace(host), "[]"))
	return normalized == "" ||
		normalized == "localhost" ||
		strings.HasSuffix(normalized, ".localhost") ||
		normalized == "metadata.google.internal"
}

func isBlockedTargetIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	if ip4 := ip.To4(); ip4 != nil {
		ip = ip4
	} else if v6 := ip.To16(); v6 == nil || v6[0]&0xe0 != 0x20 {
		return true
	}
	for _, network := range blockedPingTargetCIDRs {
		if network.Contains(ip) {
			return true
		}
	}
	return ip.IsUnspecified() ||
		ip.IsLoopback() ||
		ip.IsPrivate() ||
		ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() ||
		ip.IsMulticast()
}

func resolvePublicIPs(ctx context.Context, host string) ([]net.IP, error) {
	host = strings.Trim(strings.TrimSpace(host), "[]")
	if isBlockedTargetHost(host) {
		return nil, fmt.Errorf("blocked ping target host %q", host)
	}
	if ip := net.ParseIP(host); ip != nil {
		if isBlockedTargetIP(ip) {
			return nil, fmt.Errorf("blocked ping target IP %s", ip.String())
		}
		return []net.IP{ip}, nil
	}

	addrs, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return nil, err
	}
	ips := make([]net.IP, 0, len(addrs))
	for _, addr := range addrs {
		if isBlockedTargetIP(addr.IP) {
			return nil, fmt.Errorf("blocked ping target resolved IP %s", addr.IP.String())
		}
		ips = append(ips, addr.IP)
	}
	if len(ips) == 0 {
		return nil, fmt.Errorf("no IP addresses for %q", host)
	}
	return ips, nil
}

var resolvePublicIPsForPing = resolvePublicIPs

func normalizeTCPTargetAddress(target string) (string, string, string, error) {
	target = strings.TrimSpace(target)
	if target == "" {
		return "", "", "", fmt.Errorf("empty TCP ping target")
	}
	host, port, err := net.SplitHostPort(target)
	if err == nil {
		return net.JoinHostPort(host, port), strings.Trim(host, "[]"), port, nil
	}
	trimmed := strings.Trim(target, "[]")
	if ip := net.ParseIP(trimmed); ip != nil {
		return net.JoinHostPort(trimmed, "80"), trimmed, "80", nil
	}
	if !strings.Contains(target, ":") {
		host, port = target, "80"
		return net.JoinHostPort(host, port), host, port, nil
	}
	return "", "", "", err
}

func dialPublicTCP(ctx context.Context, network, host, port string, timeout time.Duration) (net.Conn, error) {
	ips, err := resolvePublicIPsForPing(ctx, host)
	if err != nil {
		return nil, err
	}
	return dialResolvedTCP(ctx, network, ips, port, timeout)
}

func dialResolvedTCP(ctx context.Context, network string, ips []net.IP, port string, timeout time.Duration) (net.Conn, error) {
	dialer := &net.Dialer{Timeout: timeout}
	var lastErr error
	for _, ip := range ips {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
		if err == nil {
			return conn, nil
		}
		lastErr = err
	}
	if lastErr != nil {
		return nil, lastErr
	}
	return nil, fmt.Errorf("no dialable IP addresses")
}
