package main

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	gnet "github.com/shirou/gopsutil/v3/net"
	"github.com/shirou/gopsutil/v3/process"
)

func processCount() *int {
	if runtime.GOOS == "linux" {
		if count := processCountFromProc("/proc"); count != nil {
			return count
		}
	}
	if processes, err := process.Processes(); err == nil {
		return new(len(processes))
	}
	return nil
}

func processCountFromProc(root string) *int {
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil
	}
	count := 0
	for _, entry := range entries {
		if _, err := strconv.ParseInt(entry.Name(), 10, 64); err == nil {
			count++
		}
	}
	return &count
}

func connectionsCount() (*int, *int) {
	if runtime.GOOS == "linux" {
		if tcp, udp, err := procNetConnectionsCount("/proc"); err == nil {
			return &tcp, &udp
		}
	}
	tcpConns, tcpErr := gnet.Connections("tcp")
	udpConns, udpErr := gnet.Connections("udp")
	var tcp, udp *int
	if tcpErr == nil {
		tcp = new(len(tcpConns))
	}
	if udpErr == nil {
		udp = new(len(udpConns))
	}
	return tcp, udp
}

func procNetConnectionsCount(root string) (int, int, error) {
	tcp, err := countProcNetFiles(root, "tcp", "tcp6")
	if err != nil {
		return 0, 0, err
	}
	udp, err := countProcNetFiles(root, "udp", "udp6")
	if err != nil {
		return 0, 0, err
	}
	return tcp, udp, nil
}

func countProcNetFiles(root string, names ...string) (int, error) {
	total := 0
	readAny := false
	for _, name := range names {
		count, err := countProcNetFile(filepath.Join(root, "net", name))
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return 0, err
		}
		total += count
		readAny = true
	}
	if !readAny {
		return 0, fmt.Errorf("no proc net files found under %s", filepath.Join(root, "net"))
	}
	return total, nil
}

func countProcNetFile(path string) (int, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0, err
	}
	count := 0
	header := true
	for _, line := range strings.Split(string(data), "\n") {
		if header {
			header = false
			continue
		}
		if strings.TrimSpace(line) != "" {
			count++
		}
	}
	return count, nil
}
