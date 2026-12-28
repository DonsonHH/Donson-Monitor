package main

import (
	"log"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	gnet "github.com/shirou/gopsutil/v3/net"
)

// parseIPv4DefaultRouteInterfaces 从 /proc/net/route 的内容里取出承载默认路由的网卡名。
// 字段序：Iface Destination Gateway Flags RefCnt Use Metric Mask ...
// 默认路由即目标与掩码都是 0.0.0.0。
func parseIPv4DefaultRouteInterfaces(data string) []string {
	var names []string
	for index, line := range strings.Split(data, "\n") {
		if index == 0 {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 8 {
			continue
		}
		if !isZeroHexField(fields[1]) || !isZeroHexField(fields[7]) {
			continue
		}
		names = appendUniqueInterfaceName(names, fields[0])
	}
	return names
}

// parseIPv6DefaultRouteInterfaces 从 /proc/net/ipv6_route 的内容里取出承载默认路由的网卡名。
// 字段序：dest dest_prefixlen src src_prefixlen next_hop metric refcnt use flags dev
// 默认路由即目标地址全零且前缀长度为 0。
func parseIPv6DefaultRouteInterfaces(data string) []string {
	var names []string
	for _, line := range strings.Split(data, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 10 {
			continue
		}
		if !isZeroHexField(fields[0]) || !isZeroHexField(fields[1]) {
			continue
		}
		names = appendUniqueInterfaceName(names, fields[9])
	}
	return names
}

func isZeroHexField(field string) bool {
	if field == "" {
		return false
	}
	return strings.Trim(field, "0") == ""
}

func appendUniqueInterfaceName(names []string, candidate string) []string {
	candidate = strings.TrimSpace(candidate)
	if candidate == "" || strings.EqualFold(candidate, "lo") {
		return names
	}
	for _, existing := range names {
		if strings.EqualFold(existing, candidate) {
			return names
		}
	}
	return append(names, candidate)
}

func procDefaultRouteInterfaces(root string) []string {
	names := []string{}
	if data, err := os.ReadFile(filepath.Join(root, "net", "route")); err == nil {
		for _, name := range parseIPv4DefaultRouteInterfaces(string(data)) {
			names = appendUniqueInterfaceName(names, name)
		}
	}
	if data, err := os.ReadFile(filepath.Join(root, "net", "ipv6_route")); err == nil {
		for _, name := range parseIPv6DefaultRouteInterfaces(string(data)) {
			names = appendUniqueInterfaceName(names, name)
		}
	}
	return names
}

// outboundRouteInterfaces 是非 Linux 平台的默认路由探测：向公网地址建一个 UDP
// “连接”（不发包）拿到内核选出的源地址，再反查这个地址属于哪块网卡。
func outboundRouteInterfaces() []string {
	names := []string{}
	for _, probe := range []struct{ network, address string }{
		{"udp4", "8.8.8.8:53"},
		{"udp6", "[2001:4860:4860::8888]:53"},
	} {
		ip := outboundIP(probe.network, probe.address)
		if ip == "" {
			continue
		}
		if name := interfaceNameForIP(ip); name != "" {
			names = appendUniqueInterfaceName(names, name)
		}
	}
	return names
}

func interfaceNameForIP(target string) string {
	parsed := net.ParseIP(target)
	if parsed == nil {
		return ""
	}
	interfaces, err := net.Interfaces()
	if err != nil {
		return ""
	}
	for _, iface := range interfaces {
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
			if ip != nil && ip.Equal(parsed) {
				return iface.Name
			}
		}
	}
	return ""
}

const defaultRouteInterfaceCacheTTL = time.Minute

var (
	defaultRouteInterfaceMu     sync.Mutex
	defaultRouteInterfaceCache  []string
	defaultRouteInterfaceStamp  time.Time
	trafficInterfaceSelectionMu sync.Mutex
	trafficInterfaceSelectionID string
)

// cachedDefaultRouteInterfaces 缓存默认路由网卡，避免每个采样周期都读 /proc 或建探测连接。
// 路由变化（切线路、隧道起落）最迟一分钟后被采纳。
func cachedDefaultRouteInterfaces() []string {
	defaultRouteInterfaceMu.Lock()
	defer defaultRouteInterfaceMu.Unlock()

	if !defaultRouteInterfaceStamp.IsZero() && time.Since(defaultRouteInterfaceStamp) < defaultRouteInterfaceCacheTTL {
		return defaultRouteInterfaceCache
	}

	names := []string{}
	if runtime.GOOS == "linux" {
		names = procDefaultRouteInterfaces("/proc")
	}
	if len(names) == 0 {
		names = outboundRouteInterfaces()
	}

	defaultRouteInterfaceCache = names
	defaultRouteInterfaceStamp = time.Now()
	return names
}

// trafficInterfaceSelection 算出本轮采样参与统计的网卡集合，并在集合变化时打一条日志。
// 「面板上的流量到底算了哪些网卡」是排查口径问题的第一个问题，日志里必须能查到。
func trafficInterfaceSelection(counters []gnet.IOCountersStat) map[string]bool {
	names := make([]string, 0, len(counters))
	for _, counter := range counters {
		names = append(names, counter.Name)
	}
	selected := selectTrafficInterfaces(names, nicInclude, nicExclude, cachedDefaultRouteInterfaces())

	sorted := make([]string, 0, len(selected))
	for name := range selected {
		sorted = append(sorted, name)
	}
	sort.Strings(sorted)
	fingerprint := strings.Join(sorted, ",")

	trafficInterfaceSelectionMu.Lock()
	changed := fingerprint != trafficInterfaceSelectionID
	trafficInterfaceSelectionID = fingerprint
	trafficInterfaceSelectionMu.Unlock()

	if changed {
		if fingerprint == "" {
			log.Printf("traffic interfaces: none matched (check --nic-include/--nic-exclude)")
		} else {
			log.Printf("traffic interfaces: %s", fingerprint)
		}
	}
	return selected
}
