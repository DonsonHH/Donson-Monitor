package main

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/shirou/gopsutil/v3/host"
)

type trafficInterfaceState struct {
	Sent uint64 `json:"sent"`
	Recv uint64 `json:"recv"`
}

type trafficResetState struct {
	ResetDay          int                              `json:"reset_day"`
	Period            string                           `json:"period"`
	Scope             string                           `json:"scope"`
	LastRawUp         int64                            `json:"last_raw_up"`
	LastRawDown       int64                            `json:"last_raw_down"`
	PeriodUp          int64                            `json:"period_up"`
	PeriodDown        int64                            `json:"period_down"`
	BaselineUp        int64                            `json:"baseline_up,omitempty"`
	BaselineDown      int64                            `json:"baseline_down,omitempty"`
	LastBootUnix      int64                            `json:"last_boot_unix,omitempty"`
	CounterVersion    int                              `json:"counter_version,omitempty"`
	Interfaces        map[string]trafficInterfaceState `json:"interfaces,omitempty"`
	ResetDaySource    string                           `json:"reset_day_source,omitempty"`
	PolicyResetDay    *int                             `json:"policy_reset_day,omitempty"`
	Revision          uint64                           `json:"revision,omitempty"`
	HistoryIncomplete bool                             `json:"history_incomplete,omitempty"`
}

type trafficResetTracker struct {
	mu             sync.Mutex
	resetDay       int
	scope          string
	statePath      string
	state          trafficResetState
	loaded         bool
	resetDaySource string
	policyResetDay *int
}

func normalizeTrafficResetDay(day int) int {
	if day < 1 {
		return 1
	}
	if day > 31 {
		return 31
	}
	return day
}

func newTrafficResetTracker(resetDay int, token string, scope string) *trafficResetTracker {
	tracker := &trafficResetTracker{
		resetDay:       normalizeTrafficResetDay(resetDay),
		scope:          scope,
		statePath:      trafficResetStatePath(token),
		resetDaySource: "local",
	}
	tracker.load()
	tracker.loaded = true
	if day := tracker.state.PolicyResetDay; day != nil && *day >= 1 && *day <= 31 {
		tracker.resetDay, tracker.policyResetDay, tracker.resetDaySource = *day, intPtr(*day), "server"
	} else if tracker.state.ResetDay >= 1 && tracker.state.ResetDay <= 31 && tracker.state.Period != "" && tracker.state.ResetDaySource != "local" {
		// Legacy state did not record policy origin. Preserve its valid effective cycle until a fresh policy arrives.
		tracker.resetDay, tracker.resetDaySource = tracker.state.ResetDay, "restored"
	}
	return tracker
}

// setResetDay 更新重置日。改动会让下一次 adjust 因 period key 变化而走重建分支，
// 当期累计从此刻重新起算——这是设计意图（周期定义变了，旧累计无法换算），
// 所以后台表单上必须提示用户。
func (t *trafficResetTracker) setResetDay(day int) bool {
	if t == nil {
		return false
	}
	day = normalizeTrafficResetDay(day)
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.resetDay == day {
		return false
	}
	t.resetDay = day
	t.resetDaySource = "local"
	t.policyResetDay = nil
	return true
}

func (t *trafficResetTracker) setPolicyResetDay(day int) bool {
	if t == nil {
		return false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	changed := t.resetDay != day
	known := t.policyResetDay != nil && *t.policyResetDay == day
	t.resetDay = day
	t.resetDaySource = "server"
	t.policyResetDay = intPtr(day)
	if !known {
		// Keep period counters intact until adjust applies an intentional cycle change.
		t.state.PolicyResetDay = intPtr(day)
		t.state.ResetDaySource = "server"
		t.save()
	}
	return changed
}

// applyTrafficResetDayPolicy 应用后台下发的流量重置日。
// 优先级：policy > --traffic-reset-day > 环境变量 > 默认 1。
// 非法值一律忽略而不是钳到边界：服务端已校验 1~31，能到这里的越界值只可能是异常，
// 钳成 1 会把用户的配置悄悄改掉。
func applyTrafficResetDayPolicy(policy agentPolicy) {
	if policy.TrafficResetDay == nil {
		return
	}
	day := *policy.TrafficResetDay
	if day < 1 || day > 31 {
		return
	}
	previous := trafficResetDay
	trafficResetDay = day
	if trafficTracker.setPolicyResetDay(day) {
		log.Printf("traffic reset day updated by server policy: %d -> %d (current period restarts)", previous, day)
	}
}

func trafficCounterScope() string {
	// 统计口径的版本号。scope 一变，adjust 会走「重建」分支重新起基线；
	// 不变则旧的 traffic-state.json 基线继续有效。
	//
	// 因此**只要参与统计的网卡集合的算法变了，这里就必须跟着变**——
	// 不只是用户传的 --nic-include/--nic-exclude。v2 收敛到默认路由网卡、
	// 并把 wg/tun/ipip/warp 等隧道前缀加进内置排除表，raw 计数因此骤降；
	// 若沿用 v1 的 scope，旧基线会被当成有效值，负 delta 被当作计数器回绕处理，
	// 把整个物理网卡计数器再加一遍到当期累计上（一次性虚增）。
	const counterBasisVersion = "v2-default-route"
	return shortHash(counterBasisVersion + "\n" + strings.TrimSpace(nicInclude) + "\n" + strings.TrimSpace(nicExclude))
}

func trafficResetStatePath(_ string) string {
	if override := strings.TrimSpace(agentEnv("TRAFFIC_STATE_FILE")); override != "" {
		return override
	}
	if exePath, err := os.Executable(); err == nil {
		if dir := filepath.Dir(exePath); strings.TrimSpace(dir) != "" && dir != "." {
			return filepath.Join(dir, "traffic-state.json")
		}
	}
	baseDir, err := os.UserConfigDir()
	if err != nil || strings.TrimSpace(baseDir) == "" {
		baseDir = os.TempDir()
	}
	return filepath.Join(baseDir, "cf-vps-monitor-agent", "traffic-state.json")
}

func shortHash(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])[:16]
}

func trafficResetPeriodKey(now time.Time, resetDay int) string {
	resetDay = normalizeTrafficResetDay(resetDay)
	return lastTrafficResetDate(resetDay, now).Format(time.DateOnly)
}

func lastTrafficResetDate(resetDay int, currentDate time.Time) time.Time {
	resetDay = normalizeTrafficResetDay(resetDay)
	thisMonth := actualTrafficResetDate(currentDate.Year(), currentDate.Month(), resetDay, currentDate.Location())
	if !currentDate.Before(thisMonth) {
		return thisMonth
	}
	previousMonth := time.Date(currentDate.Year(), currentDate.Month(), 1, 0, 0, 0, 0, currentDate.Location()).AddDate(0, -1, 0)
	return actualTrafficResetDate(previousMonth.Year(), previousMonth.Month(), resetDay, currentDate.Location())
}

func actualTrafficResetDate(year int, month time.Month, resetDay int, location *time.Location) time.Time {
	firstDayOfNextMonth := time.Date(year, month+1, 1, 0, 0, 0, 0, location)
	lastDayOfMonth := firstDayOfNextMonth.AddDate(0, 0, -1).Day()
	if resetDay <= lastDayOfMonth {
		return time.Date(year, month, resetDay, 0, 0, 0, 0, location)
	}
	return firstDayOfNextMonth
}

func trafficBootTime(now time.Time) time.Time {
	info, err := host.Info()
	if err != nil || info.BootTime == 0 {
		return time.Time{}
	}
	return time.Unix(int64(info.BootTime), 0).In(now.Location())
}

func rawTrafficCoversPeriod(periodStart time.Time, now time.Time, bootedAt time.Time) bool {
	return !bootedAt.IsZero() && !bootedAt.Before(periodStart) && !bootedAt.After(now)
}

func trafficBootUnix(bootedAt time.Time) int64 {
	if bootedAt.IsZero() {
		return 0
	}
	return bootedAt.Unix()
}

func maxInt64(a int64, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

func (t *trafficResetTracker) adjust(rawUp int64, rawDown int64, now time.Time) (int64, int64) {
	return t.adjustSinceBoot(rawUp, rawDown, now, trafficBootTime(now))
}

func (t *trafficResetTracker) adjustSinceBoot(rawUp int64, rawDown int64, now time.Time, bootedAt time.Time) (int64, int64) {
	// An empty interface name represents the original single-counter API.
	return t.adjustInterfacesSinceBoot(map[string]interfaceCounters{
		"": {sent: uint64(maxInt64(0, rawUp)), recv: uint64(maxInt64(0, rawDown))},
	}, now, bootedAt)
}

func (t *trafficResetTracker) adjustInterfaces(current map[string]interfaceCounters, now time.Time) (int64, int64) {
	return t.adjustInterfacesSinceBoot(current, now, trafficBootTime(now))
}

func trafficCounterDelta(previous, current uint64) int64 {
	if current < previous {
		return int64(current)
	}
	return int64(current - previous)
}

func (t *trafficResetTracker) adjustInterfacesSinceBoot(current map[string]interfaceCounters, now time.Time, bootedAt time.Time) (int64, int64) {
	var rawUp, rawDown int64
	snapshot := make(map[string]trafficInterfaceState, len(current))
	for name, counter := range current {
		rawUp += int64(counter.sent)
		rawDown += int64(counter.recv)
		snapshot[name] = trafficInterfaceState{Sent: counter.sent, Recv: counter.recv}
	}
	if t == nil {
		return rawUp, rawDown
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if !t.loaded {
		t.load()
		t.loaded = true
	}

	periodStart := lastTrafficResetDate(t.resetDay, now)
	period := periodStart.Format(time.DateOnly)
	rawCoversPeriod := rawTrafficCoversPeriod(periodStart, now, bootedAt)
	bootUnix := trafficBootUnix(bootedAt)
	bootChanged := bootUnix != 0 && t.state.LastBootUnix != 0 && t.state.LastBootUnix != bootUnix
	if t.state.ResetDay != t.resetDay || t.state.Period == "" || t.state.Scope != t.scope {
		t.state = trafficResetState{ResetDay: t.resetDay, Period: period, Scope: t.scope, Revision: t.state.Revision, HistoryIncomplete: t.state.HistoryIncomplete}
		if rawCoversPeriod {
			t.state.PeriodUp, t.state.PeriodDown = rawUp, rawDown
		}
		log.Printf("traffic tracker initialized for period %s", period)
	} else {
		previous := t.state.Interfaces
		migratedTotals := false
		if t.state.CounterVersion == 0 {
			switch {
			case t.state.Period == period && t.state.LastRawUp == 0 && t.state.LastRawDown == 0 &&
				(t.state.BaselineUp != 0 || t.state.BaselineDown != 0):
				t.state.PeriodUp = maxInt64(0, rawUp-t.state.BaselineUp)
				t.state.PeriodDown = maxInt64(0, rawDown-t.state.BaselineDown)
				migratedTotals = true
			case t.state.Period == period && rawCoversPeriod && t.state.PeriodUp == 0 && t.state.PeriodDown == 0:
				// Repair the historical zero-install baseline only during old-format migration.
				t.state.PeriodUp, t.state.PeriodDown = rawUp, rawDown
				migratedTotals = true
			default:
				if _, singleCounter := current[""]; singleCounter {
					previous = map[string]trafficInterfaceState{"": {
						Sent: uint64(maxInt64(0, t.state.LastRawUp)), Recv: uint64(maxInt64(0, t.state.LastRawDown)),
					}}
				}
			}
			log.Printf("traffic state migrated to per-interface counters; prior period totals retained")
		}
		var deltaUp, deltaDown int64
		if !migratedTotals {
			for name, counter := range snapshot {
				if prior, exists := previous[name]; exists {
					deltaUp += trafficCounterDelta(prior.Sent, counter.Sent)
					deltaDown += trafficCounterDelta(prior.Recv, counter.Recv)
				}
			}
		}
		if bootChanged && rawCoversPeriod {
			deltaUp, deltaDown = rawUp, rawDown
		}
		if t.state.Period != period {
			if rawCoversPeriod {
				deltaUp, deltaDown = rawUp, rawDown
			}
			t.state.Period = period
			t.state.HistoryIncomplete = false
			t.state.PeriodUp, t.state.PeriodDown = deltaUp, deltaDown
			log.Printf("traffic period rotated to %s", period)
		} else {
			t.state.PeriodUp += deltaUp
			t.state.PeriodDown += deltaDown
		}
	}
	t.state.ResetDay = t.resetDay
	t.state.Scope = t.scope
	t.state.LastRawUp, t.state.LastRawDown = rawUp, rawDown
	t.state.BaselineUp, t.state.BaselineDown = 0, 0
	if bootUnix != 0 {
		t.state.LastBootUnix = bootUnix
	}
	t.state.CounterVersion = 1
	t.state.Interfaces = snapshot
	t.state.ResetDaySource = t.resetDaySource
	t.state.PolicyResetDay = t.policyResetDay
	t.save()
	return t.state.PeriodUp, t.state.PeriodDown
}

func (t *trafficResetTracker) load() {
	if t.statePath == "" {
		return
	}
	state, _, recoveredFrom, err := readTrafficResetState(t.statePath)
	if err != nil {
		var corruption *trafficStateCorruption
		if errors.As(err, &corruption) {
			t.state.HistoryIncomplete = true
			log.Printf("traffic history is incomplete; corrupt generations will be retained while new accumulation resumes")
		}
		if !errors.Is(err, os.ErrNotExist) {
			log.Printf("traffic reset state recovery failed; existing files retained: %v", err)
		}
		return
	}
	if recoveredFrom != t.statePath {
		log.Printf("traffic reset state recovered from %s", filepath.Base(recoveredFrom))
	}
	t.state = state
}

func (t *trafficResetTracker) save() {
	if t.statePath == "" {
		return
	}
	t.state.Revision++
	if err := writeTrafficResetState(t.statePath, t.state, replaceTrafficStateFile); err != nil {
		log.Printf("traffic reset state save failed; recovery generations retained: %v", err)
	}
}
