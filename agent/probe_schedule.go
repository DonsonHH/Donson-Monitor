package main

import (
	"context"
	"log"
	"sync"
	"time"
)

type pingTaskScheduler struct {
	lastRunByTaskID map[int]time.Time
}

type websiteProbeScheduler struct {
	lastRunByTaskID map[int]time.Time
}

func newPingTaskScheduler() *pingTaskScheduler {
	return &pingTaskScheduler{lastRunByTaskID: make(map[int]time.Time)}
}

func pingTaskInterval(task PingTask) time.Duration {
	interval := task.IntervalSec
	if interval < 1 {
		interval = pingInterval
	}
	if interval < 1 {
		interval = defaultPingIntervalSec
	}
	return time.Duration(interval) * time.Second
}

func websiteProbeInterval(task WebsiteProbeTask) time.Duration {
	interval := task.IntervalSec
	if interval < 1 {
		interval = defaultPingIntervalSec
	}
	return time.Duration(interval) * time.Second
}

func (s *pingTaskScheduler) dueTasks(tasks []PingTask, now time.Time, blocked ...map[int]bool) []PingTask {
	if s.lastRunByTaskID == nil {
		s.lastRunByTaskID = make(map[int]time.Time)
	}

	seen := make(map[int]struct{}, len(tasks))
	due := make([]PingTask, 0, len(tasks))
	for _, task := range tasks {
		if task.ID <= 0 {
			continue
		}
		seen[task.ID] = struct{}{}
		if len(blocked) > 0 && blocked[0][task.ID] {
			continue
		}
		lastRun, ok := s.lastRunByTaskID[task.ID]
		if ok && now.Sub(lastRun) < pingTaskInterval(task) {
			continue
		}

		s.lastRunByTaskID[task.ID] = now
		due = append(due, task)
	}

	for taskID := range s.lastRunByTaskID {
		if _, ok := seen[taskID]; !ok {
			delete(s.lastRunByTaskID, taskID)
		}
	}

	return due
}

func (s *websiteProbeScheduler) dueTasks(tasks []WebsiteProbeTask, now time.Time, blocked ...map[int]bool) []WebsiteProbeTask {
	if s.lastRunByTaskID == nil {
		s.lastRunByTaskID = make(map[int]time.Time)
	}
	seen := make(map[int]struct{}, len(tasks))
	due := make([]WebsiteProbeTask, 0, len(tasks))
	for _, task := range tasks {
		if task.ID <= 0 {
			continue
		}
		seen[task.ID] = struct{}{}
		if len(blocked) > 0 && blocked[0][task.ID] {
			continue
		}
		lastRun, ok := s.lastRunByTaskID[task.ID]
		if ok && now.Sub(lastRun) < websiteProbeInterval(task) {
			continue
		}
		s.lastRunByTaskID[task.ID] = now
		due = append(due, task)
	}
	for taskID := range s.lastRunByTaskID {
		if _, ok := seen[taskID]; !ok {
			delete(s.lastRunByTaskID, taskID)
		}
	}
	return due
}

type pingReportState struct {
	mu               sync.Mutex
	scheduler        *pingTaskScheduler
	websiteScheduler *websiteProbeScheduler
	tasks            []PingTask
	websiteTasks     []WebsiteProbeTask
	policyVersion    string
	intervalSec      int
	pendingPing      map[int]*queuedPingResult
	pendingWebsites  map[int]*queuedWebsiteResult
	pingOrder        []int
	websiteOrder     []int
	nextResultID     uint64
	retryQueue       []Report
	ctx              context.Context
	cancel           context.CancelFunc
	probeWake        chan struct{}
	probeDone        chan struct{}
	probeWorkers     sync.WaitGroup
	runningPing      map[int]*probeRun
	runningWebsites  map[int]*probeRun
	activeProbes     int
	preferWebsite    bool
}

func newPingReportState() *pingReportState {
	ctx, cancel := context.WithCancel(context.Background())
	state := &pingReportState{
		scheduler:        newPingTaskScheduler(),
		websiteScheduler: &websiteProbeScheduler{lastRunByTaskID: make(map[int]time.Time)},
		intervalSec:      defaultPingIntervalSec,
		pendingPing:      make(map[int]*queuedPingResult),
		pendingWebsites:  make(map[int]*queuedWebsiteResult),
		ctx:              ctx, cancel: cancel, probeWake: make(chan struct{}, 1), probeDone: make(chan struct{}),
		runningPing: make(map[int]*probeRun), runningWebsites: make(map[int]*probeRun), preferWebsite: true,
	}
	go state.runProbeScheduler()
	return state
}

func (s *pingReportState) applyPolicy(policy agentPolicy) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if policy.PingIntervalSec > 0 {
		s.intervalSec = policy.PingIntervalSec
	}
	if s.intervalSec < 1 {
		s.intervalSec = defaultPingIntervalSec
	}
	tasks := make([]PingTask, 0, len(policy.PingTasks))
	for _, task := range policy.PingTasks {
		if task.IntervalSec < 1 {
			task.IntervalSec = s.intervalSec
		}
		tasks = append(tasks, task)
	}
	websiteTasks := make([]WebsiteProbeTask, 0, len(policy.WebsiteProbeTasks))
	for _, task := range policy.WebsiteProbeTasks {
		if task.IntervalSec < 1 {
			task.IntervalSec = s.intervalSec
		}
		websiteTasks = append(websiteTasks, task)
	}
	s.invalidateResultsForPolicyLocked(tasks, websiteTasks)
	s.tasks, s.websiteTasks = tasks, websiteTasks
	s.policyVersion = policy.PingPolicyVersion
	s.signalProbeScheduler()
	if len(tasks) > 0 || len(websiteTasks) > 0 {
		log.Printf("policy updated: %d ping task(s), %d website probe(s), interval=%ds, version=%s", len(tasks), len(websiteTasks), s.intervalSec, s.policyVersion)
	}
}

func (s *pingReportState) appendDueResults(report *Report, now time.Time) {
	if s == nil || report == nil {
		return
	}
	s.mu.Lock()
	s.appendPendingResultsLocked(report)
	s.mu.Unlock()
	s.signalProbeScheduler()
}
