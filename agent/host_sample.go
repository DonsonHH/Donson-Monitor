package main

import (
	"context"
	"time"

	"github.com/shirou/gopsutil/v3/cpu"
	"github.com/shirou/gopsutil/v3/load"
	gnet "github.com/shirou/gopsutil/v3/net"
)

func collectReportWithInterval(intervalSec int) Report {
	now := time.Now()
	r := Report{Version: Version, ReportInterval: intervalSec, Timestamp: now.UnixMilli()}
	nodeMetrics.sampleHost(&r, now)
	r.Temp = nodeMetrics.temperature(context.Background())
	diskSnapshot := nodeMetrics.diskSnapshot(mountInclude, mountExclude)
	r.Disk, r.DiskTotal = diskSnapshot.used, diskSnapshot.total
	r.DiskSource, r.DiskSampledAt = diskSnapshot.source, diskSnapshot.sampledAt
	r.Uptime = nodeMetrics.uptime()

	return r
}

func sampleHost(r *Report, now time.Time) {
	r.IPv4, r.IPv6 = localIPAddresses()

	if percent, err := cpu.Percent(time.Second, false); err == nil && len(percent) > 0 {
		r.CPU = &percent[0]
	}
	memory := readMemorySnapshot()
	if memory.hasRAM {
		r.RAM = new(int64(memory.ramUsed))
		r.RAMTotal = new(int64(memory.ramTotal))
	}
	if memory.hasSwap {
		r.Swap = new(int64(memory.swapUsed))
		r.SwapTotal = new(int64(memory.swapTotal))
	}
	if loadInfo, err := load.Avg(); err == nil && loadAverageReportable() {
		value := loadInfo.Load1
		r.Load = &value
	}
	if netIO, err := gnet.IOCounters(true); err == nil && len(netIO) > 0 {
		r.recordNetwork(netIO, trafficInterfaceSelection(netIO), trafficTracker, now)
	}
	r.ProcessCount = processCount()
	r.Connections, r.ConnectionsUdp = connectionsCount()
	// GPU details
	gpuDetailsMu.Lock()
	if len(globalGPUDetails) > 0 {
		// Refresh GPU data for each report
		_, gpuDetails := detectGPU()
		r.GPUs = gpuDetails
		var totalUtil float64
		var measured int
		for _, g := range gpuDetails {
			if g.Utilization != nil {
				totalUtil += *g.Utilization
				measured++
			}
		}
		if measured > 0 {
			r.GPU = new(totalUtil / float64(measured))
		}
	}
	gpuDetailsMu.Unlock()

}

// Select once for both counters. A change of monthly cycle must not reset the
// independent per-interface baseline used to calculate real-time rates.
func (r *Report) recordNetwork(counters []gnet.IOCountersStat, selected map[string]bool, tracker *trafficResetTracker, now time.Time) {
	r.netPerInterface = collectPerInterfaceCounters(counters, selected)
	if len(r.netPerInterface) == 0 {
		return
	}
	r.hasRawNetTotals = true
	r.rawNetTotalUp, r.rawNetTotalDown = sumNetworkCounters(counters, selected)
	up, down := r.rawNetTotalUp, r.rawNetTotalDown
	if tracker != nil {
		up, down = tracker.adjustInterfaces(r.netPerInterface, now)
	}
	r.NetTotalUp, r.NetTotalDown = &up, &down
}
