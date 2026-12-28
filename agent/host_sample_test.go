package main

import (
	"encoding/json"
	"testing"
	"time"

	gnet "github.com/shirou/gopsutil/v3/net"
)

func TestMissingMeasurementsAndNetworkBaseline(t *testing.T) {
	check := func(report Report, want string, fields ...string) {
		t.Helper()
		data, err := json.Marshal(report)
		if err != nil {
			t.Fatal(err)
		}
		var wire map[string]json.RawMessage
		if err := json.Unmarshal(data, &wire); err != nil {
			t.Fatal(err)
		}
		for _, name := range fields {
			if string(wire[name]) != want {
				t.Errorf("wire %s = %s, want %s", name, wire[name], want)
			}
		}
	}
	p := reportPreparer{}
	sample := func(second int64, nic string) Report {
		now := time.Unix(second, 0)
		r := Report{Timestamp: now.UnixMilli()}
		if nic != "" {
			r.recordNetwork([]gnet.IOCountersStat{{Name: nic}}, map[string]bool{nic: true}, nil, now)
		}
		return p.prepareReportForInterval(r, 3)
	}
	check(sample(1, ""), "null", "cpu", "gpu", "ram", "ram_total", "swap", "swap_total", "process_count", "connections", "connections_udp", "net_total_up", "net_total_down", "net_in", "net_out")
	first := sample(4, "eth0")
	check(first, "0", "net_total_up", "net_total_down")
	check(first, "null", "net_in", "net_out")
	check(sample(7, "eth0"), "0", "net_in", "net_out")
	check(sample(10, ""), "null", "net_in", "net_out", "net_total_up", "net_total_down")
	check(sample(13, "eth0"), "null", "net_in", "net_out")
	check(sample(16, "eth1"), "null", "net_in", "net_out")
}

func TestPartialGPUReadingPreservesMeasuredZero(t *testing.T) {
	_, devices := parseAMDGPUOutput("GPU[0] : Card series: Fixture\nGPU[0] : GPU use (%): 0%\nGPU[0] : Temperature (C): N/A")
	if len(devices) != 1 {
		t.Fatal("expected one reported GPU")
	}
	data, err := json.Marshal(devices[0])
	if err != nil {
		t.Fatal(err)
	}
	var wire map[string]any
	if err := json.Unmarshal(data, &wire); err != nil {
		t.Fatal(err)
	}
	if wire["utilization"] != float64(0) || wire["temperature"] != nil || wire["mem_total"] != nil || wire["mem_used"] != nil {
		t.Fatal("GPU details conflated missing readings and zero")
	}
	if _, devices := parseAMDGPUOutput(""); len(devices) != 0 {
		t.Fatal("empty GPU output invented a device")
	}
	_, devices = parseNvidiaGPUOutput("0, Fixture, 1024, 0, N/A, 45\n1, Fixture, N/A, N/A, 10, N/A")
	if len(devices) != 2 {
		t.Fatal("lost partial NVIDIA measurements")
	}
	data, err = json.Marshal(devices)
	if err != nil {
		t.Fatal(err)
	}
	var rows []map[string]any
	if err := json.Unmarshal(data, &rows); err != nil {
		t.Fatal(err)
	}
	if rows[0]["utilization"] != nil || rows[0]["mem_used"] != float64(0) || rows[0]["mem_total"] != float64(1073741824) || rows[1]["temperature"] != nil || rows[1]["utilization"] != float64(10) {
		t.Fatal("lost valid NVIDIA readings next to missing fields")
	}
}
