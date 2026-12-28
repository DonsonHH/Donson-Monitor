package main

import (
	"os"
	"runtime"
	"strconv"
	"strings"

	"github.com/shirou/gopsutil/v3/mem"
)

const maxReasonableCgroupLimit = uint64(1 << 60)

type memorySnapshot struct {
	ramUsed   uint64
	ramTotal  uint64
	swapUsed  uint64
	swapTotal uint64
	hasRAM    bool
	hasSwap   bool
}

func readMemorySnapshot() memorySnapshot {
	snapshot := memorySnapshot{}
	if runtime.GOOS == "linux" {
		procMem, _ := readProcMeminfo("/proc/meminfo")
		cgroup := readCgroupMemory("/sys/fs/cgroup", "/proc/self/cgroup")
		snapshot = mergeMemorySnapshot(procMem, cgroup, isLinuxContainer())
	}
	if !snapshot.hasRAM {
		if memInfo, err := mem.VirtualMemory(); err == nil {
			snapshot.ramUsed = memInfo.Used
			snapshot.ramTotal = memInfo.Total
			snapshot.hasRAM = true
		}
	}
	if !snapshot.hasSwap {
		if swapInfo, err := mem.SwapMemory(); err == nil {
			snapshot.swapUsed = swapInfo.Used
			snapshot.swapTotal = swapInfo.Total
			snapshot.hasSwap = true
		}
	}
	if snapshot.ramUsed > snapshot.ramTotal {
		snapshot.ramUsed = snapshot.ramTotal
	}
	if snapshot.swapUsed > snapshot.swapTotal {
		snapshot.swapUsed = snapshot.swapTotal
	}
	return snapshot
}

func mergeMemorySnapshot(procMem memorySnapshot, cgroup memorySnapshot, containerized bool) memorySnapshot {
	snapshot := procMem
	if cgroup.hasRAM {
		snapshot.ramUsed = cgroup.ramUsed
		snapshot.ramTotal = cgroup.ramTotal
		snapshot.hasRAM = true
	}
	if containerized && cgroup.hasRAM && procMem.hasSwap {
		snapshot.swapUsed = procMem.swapUsed
		snapshot.swapTotal = procMem.swapTotal
		snapshot.hasSwap = true
		if snapshot.swapTotal > snapshot.ramTotal*4 {
			snapshot.swapUsed = 0
			snapshot.swapTotal = 0
		}
	} else if cgroup.hasSwap {
		snapshot.swapUsed = cgroup.swapUsed
		snapshot.swapTotal = cgroup.swapTotal
		snapshot.hasSwap = true
	} else if containerized && cgroup.hasRAM {
		snapshot.swapUsed = 0
		snapshot.swapTotal = 0
		snapshot.hasSwap = true
	}
	if snapshot.ramUsed > snapshot.ramTotal {
		snapshot.ramUsed = snapshot.ramTotal
	}
	if snapshot.swapUsed > snapshot.swapTotal {
		snapshot.swapUsed = snapshot.swapTotal
	}
	return snapshot
}

func isLinuxContainer() bool {
	if data, err := os.ReadFile("/proc/self/cgroup"); err == nil && detectContainerFromCgroup(string(data)) != "" {
		return true
	}
	if _, err := os.Stat("/run/.containerenv"); err == nil {
		return true
	}
	if _, err := os.Stat("/dev/.lxc-boot-id"); err == nil {
		return true
	}
	return false
}

func readProcMeminfo(path string) (memorySnapshot, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return memorySnapshot{}, err
	}
	return parseProcMeminfo(string(data)), nil
}

func parseProcMeminfo(data string) memorySnapshot {
	values := map[string]uint64{}
	for _, line := range strings.Split(data, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		value, err := strconv.ParseUint(fields[1], 10, 64)
		if err != nil {
			continue
		}
		values[strings.TrimSuffix(fields[0], ":")] = value * 1024
	}

	total := values["MemTotal"]
	free := values["MemFree"]
	cached := values["Cached"]
	reclaimable := values["SReclaimable"]
	buffers := values["Buffers"]
	shmem := values["Shmem"]
	swapTotal, hasSwapTotal := values["SwapTotal"]
	swapFree := values["SwapFree"]
	swapCached := values["SwapCached"]

	snapshot := memorySnapshot{}
	if total > 0 {
		usedDiff := free + cached + reclaimable + buffers
		if total >= usedDiff {
			snapshot.ramUsed = total - usedDiff
		} else {
			snapshot.ramUsed = total - free
		}
		snapshot.ramUsed += shmem
		snapshot.ramTotal = total
		snapshot.hasRAM = true
	}
	if hasSwapTotal {
		usedDiff := swapFree + swapCached
		if swapTotal >= usedDiff {
			snapshot.swapUsed = swapTotal - usedDiff
		} else {
			snapshot.swapUsed = swapTotal - swapFree
		}
		snapshot.swapTotal = swapTotal
		snapshot.hasSwap = true
	}
	return snapshot
}
