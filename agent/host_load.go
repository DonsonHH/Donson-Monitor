package main

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

// A container without virtualized /proc/loadavg can see host-wide tasks.
// Compare the reported number of tasks to visible threads, not processes,
// to avoid rejecting a local workload with many worker threads.
const loadAverageTaskRatioLimit = 4
const loadAverageTaskAbsoluteGap = 100
const loadAverageTrustCacheTTL = 5 * time.Minute

var (
	loadAverageTrustMu     sync.Mutex
	loadAverageTrustValue  = true
	loadAverageTrustStamp  time.Time
	loadAverageTrustLogged bool
)

// containerRuntimeName 检测容器环境，返回运行时名称，空字符串表示不是容器。
// 只用世界可读的信号：agent 以非 root 用户运行，/proc/1/environ 读不到。
func containerRuntimeName(root string) string {
	if data, err := os.ReadFile(filepath.Join(root, "run", "systemd", "container")); err == nil {
		if name := strings.TrimSpace(string(data)); name != "" {
			return name
		}
	}
	if _, err := os.Stat(filepath.Join(root, ".dockerenv")); err == nil {
		return "docker"
	}
	if _, err := os.Stat(filepath.Join(root, "run", ".containerenv")); err == nil {
		return "podman"
	}
	if data, err := os.ReadFile(filepath.Join(root, "proc", "mounts")); err == nil {
		if strings.Contains(string(data), "lxcfs") {
			return "lxc"
		}
	}
	if data, err := os.ReadFile(filepath.Join(root, "proc", "1", "cgroup")); err == nil {
		content := string(data)
		for _, marker := range []string{"/docker/", "/lxc/", "/kubepods", "/podman"} {
			if strings.Contains(content, marker) {
				return strings.Trim(marker, "/")
			}
		}
	}
	return ""
}

// parseLoadAverageTaskTotal 取 /proc/loadavg 第四字段 running/total 里的 total。
func parseLoadAverageTaskTotal(line string) int {
	fields := strings.Fields(line)
	if len(fields) < 4 {
		return 0
	}
	parts := strings.SplitN(fields[3], "/", 2)
	if len(parts) != 2 {
		return 0
	}
	total, err := strconv.Atoi(strings.TrimSpace(parts[1]))
	if err != nil || total < 0 {
		return 0
	}
	return total
}

// countVisibleThreads 统计本 PID 命名空间里可见的线程数（/proc/<pid>/task 的条目数）。
func countVisibleThreads(root string) int {
	entries, err := os.ReadDir(root)
	if err != nil {
		return 0
	}
	total := 0
	for _, entry := range entries {
		if _, err := strconv.ParseInt(entry.Name(), 10, 64); err != nil {
			continue
		}
		tasks, err := os.ReadDir(filepath.Join(root, entry.Name(), "task"))
		if err != nil {
			// 进程可能在扫描过程中退出；至少按一个线程计。
			total++
			continue
		}
		total += len(tasks)
	}
	return total
}

// loadAverageTrustworthy 判断 /proc/loadavg 是否反映本机（而非宿主机）。
func loadAverageTrustworthy(taskTotal int, visibleThreads int, inContainer bool) bool {
	if !inContainer {
		return true
	}
	// 数据不足时按可信处理：宁可保留一个可能不准的值，也不要凭猜测把好节点的负载抹掉。
	if taskTotal <= 0 || visibleThreads <= 0 {
		return true
	}
	if taskTotal <= visibleThreads*loadAverageTaskRatioLimit {
		return true
	}
	return taskTotal-visibleThreads <= loadAverageTaskAbsoluteGap
}

func evaluateLoadAverageTrust(root string) (bool, string) {
	runtimeName := containerRuntimeName(root)
	if runtimeName == "" {
		return true, ""
	}
	data, err := os.ReadFile(filepath.Join(root, "proc", "loadavg"))
	if err != nil {
		return true, runtimeName
	}
	taskTotal := parseLoadAverageTaskTotal(string(data))
	visibleThreads := countVisibleThreads(filepath.Join(root, "proc"))
	if loadAverageTrustworthy(taskTotal, visibleThreads, true) {
		return true, runtimeName
	}
	return false, fmt.Sprintf("%s container, loadavg reports %d tasks but only %d threads are visible here",
		runtimeName, taskTotal, visibleThreads)
}

// loadAverageReportable 决定本轮是否上报负载。判定结果缓存，避免每个采样周期都扫 /proc。
func loadAverageReportable() bool {
	if runtime.GOOS != "linux" {
		return true
	}

	loadAverageTrustMu.Lock()
	defer loadAverageTrustMu.Unlock()

	if !loadAverageTrustStamp.IsZero() && time.Since(loadAverageTrustStamp) < loadAverageTrustCacheTTL {
		return loadAverageTrustValue
	}

	trusted, detail := evaluateLoadAverageTrust("/")
	loadAverageTrustValue = trusted
	loadAverageTrustStamp = time.Now()
	if !trusted && !loadAverageTrustLogged {
		loadAverageTrustLogged = true
		log.Printf("load average is not container-local (%s); reporting load as unavailable", detail)
	}
	if trusted {
		loadAverageTrustLogged = false
	}
	return trusted
}
