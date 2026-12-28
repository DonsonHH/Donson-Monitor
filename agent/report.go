package main

import (
	"fmt"
	"log"
	"sync"
	"time"
)

type reportPreparer struct {
	collect func(int) Report
	// Retain the latest policy across reconnects without changing CLI defaults.
	lastSampleInterval  time.Duration
	lastNetUp           int64
	lastNetDown         int64
	lastNetCountersRaw  bool
	lastNetPerInterface map[string]interfaceCounters
	lastTimestampMs     int64
	lastBasicInfoAt     time.Time
	basicInfoMu         sync.Mutex
	pendingBasicInfo    *BasicInfo
	basicInfoRevision   uint64
	ready               bool
}

func policyDurations(policy agentPolicy, fallback time.Duration) (time.Duration, time.Duration) {
	reportSec := policy.ReportIntervalSec
	if reportSec < 1 {
		reportSec = intervalSeconds(fallback)
	}
	sampleSec := policy.SampleIntervalSec
	if sampleSec < 1 {
		sampleSec = reportSec
	}
	return normalizeReportDuration(time.Duration(sampleSec) * time.Second),
		normalizeReportDuration(time.Duration(reportSec) * time.Second)
}

func normalizeReportDuration(interval time.Duration) time.Duration {
	if interval < minReportInterval {
		return minReportInterval
	}
	return interval
}

func intervalSeconds(interval time.Duration) int {
	return int(normalizeReportDuration(interval) / time.Second)
}

func resetTimer(timer *time.Timer, interval time.Duration) {
	if !timer.Stop() {
		select {
		case <-timer.C:
		default:
		}
	}
	timer.Reset(normalizeReportDuration(interval))
}

func (p *reportPreparer) prepareForInterval(interval time.Duration) Report {
	intervalSec := intervalSeconds(interval)
	collect := p.collect
	if collect == nil {
		collect = collectReportWithInterval
	}
	report := collect(intervalSec)
	prepared := p.prepareReportForInterval(report, intervalSec)
	p.attachBasicInfoIfDue(&prepared, time.Now())
	return prepared
}

func prepareReportWithPing(preparer *reportPreparer, pingState *pingReportState, interval time.Duration) Report {
	report := preparer.prepareForInterval(interval)
	if pingState != nil {
		pingState.appendDueResults(&report, time.Now())
	}
	return report
}

func prepareReportsWithPing(preparer *reportPreparer, pingState *pingReportState, interval time.Duration) []Report {
	retry := pingState.takeRetryReports()
	first := prepareReportWithPing(preparer, pingState, interval)
	return append(retry, pingState.appendPendingReports(first)...)
}

func (p *reportPreparer) prepareReportForInterval(report Report, intervalSec int) Report {
	if intervalSec < 1 {
		intervalSec = 1
	}
	report.ReportInterval = intervalSec
	if clientName != "" {
		report.Name = clientName
	}

	var speedTotalUp, speedTotalDown int64
	if report.hasRawNetTotals {
		speedTotalUp, speedTotalDown = report.rawNetTotalUp, report.rawNetTotalDown
	} else if report.NetTotalUp != nil && report.NetTotalDown != nil {
		speedTotalUp, speedTotalDown = *report.NetTotalUp, *report.NetTotalDown
	} else {
		p.ready = false
		return report
	}
	// The first observation after a gap or a full interface replacement only
	// establishes a baseline. Equal counters on consecutive samples mean zero.
	comparable := p.ready && p.lastNetCountersRaw == report.hasRawNetTotals
	if comparable && report.netPerInterface != nil && p.lastNetPerInterface != nil {
		comparable = false
		for name := range report.netPerInterface {
			if _, ok := p.lastNetPerInterface[name]; ok {
				comparable = true
				break
			}
		}
	}
	if !comparable {
		p.ready = true
		p.lastNetUp = speedTotalUp
		p.lastNetDown = speedTotalDown
		p.lastNetCountersRaw = report.hasRawNetTotals
		p.lastNetPerInterface = report.netPerInterface
		p.lastTimestampMs = report.Timestamp
		return report
	}

	var upDelta, downDelta int64
	if report.netPerInterface != nil && p.lastNetPerInterface != nil {
		// 按接口独立基线：只累加两次采样都存在的接口的增量。
		// 新接口（隧道/VPN 起来）本轮只建基线，其历史累计流量不会被算成本周期增量。
		upDelta, downDelta = networkDelta(p.lastNetPerInterface, report.netPerInterface)
	} else {
		// 拿不到分接口数据时退回汇总差值，并保留原有的负值钳位。
		upDelta = speedTotalUp - p.lastNetUp
		downDelta = speedTotalDown - p.lastNetDown
		if upDelta < 0 {
			upDelta = 0
		}
		if downDelta < 0 {
			downDelta = 0
		}
	}

	effectiveIntervalSec := intervalSec
	if report.Timestamp > 0 && p.lastTimestampMs > 0 {
		elapsedMs := report.Timestamp - p.lastTimestampMs
		if elapsedMs > 0 {
			effectiveIntervalSec = int((elapsedMs + 500) / 1000)
		}
	}
	minIntervalSec := int(minReportInterval / time.Second)
	if effectiveIntervalSec < minIntervalSec {
		effectiveIntervalSec = minIntervalSec
	}
	report.ReportInterval = effectiveIntervalSec
	report.NetOut = new(upDelta / int64(effectiveIntervalSec))
	report.NetIn = new(downDelta / int64(effectiveIntervalSec))
	p.lastNetUp = speedTotalUp
	p.lastNetDown = speedTotalDown
	p.lastNetPerInterface = report.netPerInterface
	p.lastTimestampMs = report.Timestamp

	return report
}

func (p *reportPreparer) attachBasicInfoIfDue(report *Report, now time.Time) {
	if p == nil || report == nil {
		return
	}
	p.basicInfoMu.Lock()
	defer p.basicInfoMu.Unlock()
	if p.lastBasicInfoAt.IsZero() || now.Sub(p.lastBasicInfoAt) >= basicInfoRefreshInterval {
		info := getBasicInfo()
		p.pendingBasicInfo = &info
		p.basicInfoRevision++
		p.lastBasicInfoAt = now
	}
	if p.pendingBasicInfo != nil {
		report.BasicInfo = p.pendingBasicInfo
		report.basicInfoOwner, report.basicInfoRevision = p, p.basicInfoRevision
	}
}

func logReport(prefix string, report Report) {
	log.Printf("%s: CPU %s, RAM %s/%s, Net in=%s out=%s", prefix,
		reading(report.CPU, func(v float64) string { return fmt.Sprintf("%.1f%%", v) }),
		reading(report.RAM, formatMemoryBytes), reading(report.RAMTotal, formatMemoryBytes),
		reading(report.NetIn, formatRate), reading(report.NetOut, formatRate))
}

func reading[T any](value *T, format func(T) string) string {
	if value == nil {
		return "n/a"
	}
	return format(*value)
}

func formatRate(value int64) string { return fmt.Sprintf("%dB/s", value) }

func formatMemoryBytes(value int64) string {
	if value < 1024*1024*1024 {
		return fmt.Sprintf("%dMiB", value/1024/1024)
	}
	return fmt.Sprintf("%.1fGiB", float64(value)/1024/1024/1024)
}
