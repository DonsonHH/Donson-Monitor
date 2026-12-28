package main

import (
	"context"
	"os"
	"runtime"
	"strings"

	"github.com/shirou/gopsutil/v3/cpu"
	"github.com/shirou/gopsutil/v3/host"
)

func getBasicInfo() BasicInfo {
	info := BasicInfo{
		Arch:    runtime.GOARCH,
		OS:      runtime.GOOS,
		Version: Version,
	}
	if clientName != "" {
		info.Name = clientName
	}
	nodeMetrics.inventory(&info)
	if uptime := nodeMetrics.uptime(); uptime != nil {
		info.Uptime = *uptime
	}
	if _, diskTotal := nodeMetrics.diskUsageTotals(mountInclude, mountExclude); diskTotal != nil {
		info.DiskTotal = *diskTotal
	}

	return info
}

func inventoryHost(info *BasicInfo) {
	info.IPv4, info.IPv6 = localIPAddresses()

	if hostInfo, err := host.Info(); err == nil {
		info.KernelVersion = hostInfo.KernelVersion
		info.OS = strings.TrimSpace(hostInfo.Platform + " " + hostInfo.PlatformVersion)
		if runtime.GOOS == "linux" {
			info.OS = linuxOSName("/etc/os-release")
		}
		info.Virtualization = detectVirtualization(hostInfo.VirtualizationSystem)
	}
	if cpuName, cpuCores := readCPUBasicInfo(); cpuName != "" || cpuCores > 0 {
		info.CPUName = cpuName
		info.CPUCores = cpuCores
	}
	memory := readMemorySnapshot()
	if memory.hasRAM {
		info.MemTotal = int64(memory.ramTotal)
	}
	if memory.hasSwap {
		info.SwapTotal = new(int64(memory.swapTotal))
	}
	// GPU detection
	gpuName, gpuDetails := detectGPU()
	info.GPUName = gpuName

	// Store detailed GPU info globally for reports
	gpuDetailsMu.Lock()
	globalGPUDetails = gpuDetails
	gpuDetailsMu.Unlock()

}

func linuxOSName(osReleasePath string) string {
	data, err := os.ReadFile(osReleasePath)
	if err != nil {
		return "Linux"
	}
	for _, line := range strings.Split(string(data), "\n") {
		if strings.HasPrefix(line, "PRETTY_NAME=") {
			return strings.Trim(strings.TrimPrefix(line, "PRETTY_NAME="), `"`)
		}
	}
	return "Linux"
}

func detectVirtualization(current string) string {
	if runtime.GOOS != "linux" {
		return current
	}
	if out, err := runBoundedCommand(context.Background(), auxiliaryCommandTimeout, "systemd-detect-virt"); err == nil {
		if virt := strings.TrimSpace(string(out)); virt != "" {
			return virt
		}
	}
	if data, err := os.ReadFile("/proc/self/cgroup"); err == nil {
		if container := detectContainerFromCgroup(string(data)); container != "" {
			return container
		}
	}
	if _, err := os.Stat("/.dockerenv"); err == nil {
		return "docker"
	}
	if _, err := os.Stat("/run/.containerenv"); err == nil {
		return "container"
	}
	if _, err := os.Stat("/dev/.lxc-boot-id"); err == nil {
		return "lxc"
	}
	if current != "" {
		return current
	}
	return "none"
}

func detectContainerFromCgroup(data string) string {
	lower := strings.ToLower(data)
	switch {
	case strings.Contains(lower, "/lxc/"):
		return "lxc"
	case strings.Contains(lower, "/docker/") || strings.Contains(lower, "/docker-") || strings.Contains(lower, "/cri-containerd/"):
		return "docker"
	case strings.Contains(lower, "/libpod") || strings.Contains(lower, "/podman"):
		return "podman"
	case strings.Contains(lower, "/kubepods"):
		return "kubernetes"
	case strings.Contains(lower, "/crio-"):
		return "container"
	default:
		return ""
	}
}

func readCPUBasicInfo() (string, int) {
	cpuName := "Unknown"
	if cpuInfo, err := cpu.Info(); err == nil && len(cpuInfo) > 0 {
		cpuName = strings.TrimSpace(cpuInfo[0].ModelName)
		if cpuName == "" {
			cpuName = strings.TrimSpace(cpuInfo[0].VendorID + " " + cpuInfo[0].Family)
		}
	}
	if cpuName == "" || cpuName == "Unknown" {
		if name, err := readCPUNameFromProc("/proc/cpuinfo"); err == nil && name != "" {
			cpuName = name
		}
	}
	cores := 1
	if count, err := cpu.Counts(true); err == nil && count > 0 {
		cores = count
	}
	return cpuName, cores
}

func readCPUNameFromProc(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	for _, line := range strings.Split(string(data), "\n") {
		if strings.HasPrefix(line, "Model\t") || strings.HasPrefix(line, "Hardware\t") ||
			strings.HasPrefix(line, "Processor\t") || strings.HasPrefix(line, "model name") {
			parts := strings.SplitN(line, ":", 2)
			if len(parts) == 2 {
				return strings.TrimSpace(parts[1]), nil
			}
		}
	}
	return "", nil
}
