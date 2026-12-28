package main

import (
	"strings"

	gnet "github.com/shirou/gopsutil/v3/net"
)

// defaultExcludedNetworkInterfacePrefixes 是默认不计入流量/速率的网卡前缀。
//
// 两类：
//   - 桥接、容器、虚拟交换机（br/docker/veth/...）——本机内部转发，不是进出 VPS 的流量。
//   - 隧道与 VPN（wg/tun/tailscale/warp/...）——**与物理网卡承载同一份流量**，
//     同时统计会把同一份流量数两遍，正是面板远高于商家计量的原因。
//
// ⚠️ 常见的反向直觉是「不统计隧道会漏算」，方向是反的：数据要离开本机必然经过
// 物理网卡，那里已经算过一遍；隧道口上再算一遍才是多算。
var defaultExcludedNetworkInterfacePrefixes = []string{
	"br",
	"cni",
	"docker",
	"flannel",
	"lo",
	"podman",
	"veth",
	"virbr",
	"vmbr",
	"tap",
	"fwbr",
	"fwpr",
	// 隧道 / VPN / 叠加网络
	"wg",
	"tun",
	"utun",
	"tailscale",
	"warp",
	"zt",
	"nordlynx",
	"proton",
	"mullvad",
	"gre",
	"ipip",
	"sit",
	"ip6tnl",
	"vxlan",
	"geneve",
	"nebula",
	"gif",
	"stf",
	"awdl",
	"llw",
	// 纯本地/测试用虚拟设备
	"dummy",
	"ifb",
}

// interfaceCounters 是单个网卡的累计收发字节数。
type interfaceCounters struct {
	sent uint64
	recv uint64
}

func interfaceMatchesFilter(name string, filters []string) bool {
	if len(filters) == 0 {
		return false
	}
	return matchFilter(name, filters)
}

func isDefaultExcludedNetworkInterface(name string) bool {
	name = strings.ToLower(name)
	for _, prefix := range defaultExcludedNetworkInterfacePrefixes {
		if strings.HasPrefix(name, prefix) {
			return true
		}
	}
	return false
}

func includeNetworkInterface(name string, includeFilters []string, excludeFilters []string) bool {
	if len(includeFilters) > 0 && !interfaceMatchesFilter(name, includeFilters) {
		return false
	}
	if len(includeFilters) == 0 && isDefaultExcludedNetworkInterface(name) {
		return false
	}
	return !interfaceMatchesFilter(name, excludeFilters)
}

// selectTrafficInterfaces 决定参与统计的网卡集合。
//
// **累计流量与实时速率必须共用同一个集合**，否则两个数字会互相矛盾（曾出现过：
// 速率按网卡独立基线算、流量按标量汇总算，同一台机器上速率正常而总量翻倍）。
// 因此这里只算一次，两条路径都吃这份结果。
//
// 规则（优先级由上到下）：
//  1. 显式 --nic-include：完全听用户的，只在其中再应用 --nic-exclude。
//     多公网口分走不同线路的机器要靠这个。
//  2. 否则先剔除虚拟/隧道网卡（见 defaultExcludedNetworkInterfacePrefixes）。
//  3. 若剩下的网卡里有承载默认路由的，只统计它们——这正是商家计量的那个口，
//     也能避开内网网卡把内部流量算进去。
//  4. 若默认路由落在被剔除的隧道上（全流量走 VPN 的机器），第 3 步会得到空集，
//     此时退回第 2 步的全部物理网卡：流量终究要从物理口出去，仍是单份计量。
//  5. 最后应用 --nic-exclude。
func selectTrafficInterfaces(names []string, include string, exclude string, defaultRouteNames []string) map[string]bool {
	includeFilters := parseFilterList(include)
	excludeFilters := parseFilterList(exclude)
	selected := make(map[string]bool, len(names))

	if len(includeFilters) > 0 {
		for _, name := range names {
			if includeNetworkInterface(name, includeFilters, excludeFilters) {
				selected[name] = true
			}
		}
		return selected
	}

	candidates := make([]string, 0, len(names))
	for _, name := range names {
		if isDefaultExcludedNetworkInterface(name) {
			continue
		}
		candidates = append(candidates, name)
	}

	if len(defaultRouteNames) > 0 {
		routeSet := make(map[string]bool, len(defaultRouteNames))
		for _, name := range defaultRouteNames {
			if trimmed := strings.ToLower(strings.TrimSpace(name)); trimmed != "" {
				routeSet[trimmed] = true
			}
		}
		preferred := make([]string, 0, len(candidates))
		for _, name := range candidates {
			if routeSet[strings.ToLower(name)] {
				preferred = append(preferred, name)
			}
		}
		if len(preferred) > 0 {
			candidates = preferred
		}
	}

	for _, name := range candidates {
		if interfaceMatchesFilter(name, excludeFilters) {
			continue
		}
		selected[name] = true
	}
	return selected
}

func sumNetworkCounters(counters []gnet.IOCountersStat, selected map[string]bool) (int64, int64) {
	var sent, received int64
	for _, counter := range counters {
		if !selected[counter.Name] {
			continue
		}
		sent += int64(counter.BytesSent)
		received += int64(counter.BytesRecv)
	}
	return sent, received
}

// collectPerInterfaceCounters 按接口名返回参与统计的网卡累计计数。
// 速率计算需要它来做「按接口独立基线」，避免接口集合变化时把某块网卡的
// 历史累计流量误算成一个采样周期内的增量。
func collectPerInterfaceCounters(counters []gnet.IOCountersStat, selected map[string]bool) map[string]interfaceCounters {
	perInterface := make(map[string]interfaceCounters, len(counters))
	for _, counter := range counters {
		if !selected[counter.Name] {
			continue
		}
		perInterface[counter.Name] = interfaceCounters{
			sent: counter.BytesSent,
			recv: counter.BytesRecv,
		}
	}
	return perInterface
}

// networkDelta 计算两次采样之间的收发增量，按接口独立处理：
//   - 只累加「两次采样中都存在」的接口的增量；
//   - 新出现的接口本轮只建基线、计 0，其历史累计流量不会被算成本周期增量；
//   - 单个接口计数器回绕或重置（新值小于旧值）时只重建该接口基线，
//     不影响同一轮里其他接口的正常增量。
func networkDelta(previous, current map[string]interfaceCounters) (int64, int64) {
	var up, down int64
	for name, now := range current {
		last, existed := previous[name]
		if !existed {
			continue
		}
		if now.sent >= last.sent {
			up += int64(now.sent - last.sent)
		}
		if now.recv >= last.recv {
			down += int64(now.recv - last.recv)
		}
	}
	return up, down
}
