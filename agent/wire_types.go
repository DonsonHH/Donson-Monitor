package main

import (
	"strconv"
	"strings"
)

type BasicInfo struct {
	CPUName        string `json:"cpu_name"`
	Virtualization string `json:"virtualization"`
	Arch           string `json:"arch"`
	CPUCores       int    `json:"cpu_cores"`
	OS             string `json:"os"`
	KernelVersion  string `json:"kernel_version"`
	GPUName        string `json:"gpu_name"`
	IPv4           string `json:"ipv4,omitempty"`
	IPv6           string `json:"ipv6,omitempty"`
	Region         string `json:"region,omitempty"`
	Version        string `json:"version"`
	Name           string `json:"name,omitempty"`
	MemTotal       int64  `json:"mem_total"`
	SwapTotal      *int64 `json:"swap_total"`
	DiskTotal      int64  `json:"disk_total"`
	Uptime         int64  `json:"uptime"`
}

type Report struct {
	CPU       *float64 `json:"cpu"`
	GPU       *float64 `json:"gpu"`
	RAM       *int64   `json:"ram"`
	RAMTotal  *int64   `json:"ram_total"`
	Swap      *int64   `json:"swap"`
	SwapTotal *int64   `json:"swap_total"`
	// Load 为空指针表示「本机负载不可取信」（例如 lxcfs 未虚拟化 loadavg 的 LXC
	// 容器，/proc/loadavg 直接透传宿主机数值）。序列化成 null，服务端据此跳过负载告警。
	// 不能报 0——0 会被读成「空闲」，比报错值更误导。
	Load *float64 `json:"load"`
	Temp *float64 `json:"temp"`
	// A nil disk or uptime value is unavailable, including host data that
	// cannot be attributed to the current container. Keep JSON null explicit.
	Disk                *int64               `json:"disk"`
	DiskTotal           *int64               `json:"disk_total"`
	DiskSource          string               `json:"disk_source,omitempty"`
	DiskSampledAt       int64                `json:"disk_sampled_at,omitempty"`
	NetIn               *int64               `json:"net_in"`
	NetOut              *int64               `json:"net_out"`
	NetTotalUp          *int64               `json:"net_total_up"`
	NetTotalDown        *int64               `json:"net_total_down"`
	ProcessCount        *int                 `json:"process_count"`
	Connections         *int                 `json:"connections"`
	ConnectionsUdp      *int                 `json:"connections_udp"`
	Uptime              *int64               `json:"uptime"`
	Version             string               `json:"version"`
	Name                string               `json:"name,omitempty"`
	ReportInterval      int                  `json:"report_interval,omitempty"`
	Timestamp           int64                `json:"timestamp,omitempty"`
	IPv4                string               `json:"ipv4,omitempty"`
	IPv6                string               `json:"ipv6,omitempty"`
	GPUs                []GPUInfo            `json:"gpus,omitempty"`
	BasicInfo           *BasicInfo           `json:"basic_info,omitempty"`
	PingResults         []PingResult         `json:"ping_results,omitempty"`
	WebsiteProbeResults []WebsiteProbeResult `json:"website_probe_results,omitempty"`

	hasRawNetTotals bool
	rawNetTotalUp   int64
	rawNetTotalDown int64
	// 按接口名分列的累计计数，用于计算速率。
	// 不能只靠上面的汇总标量做差：一旦参与统计的接口集合发生变化
	//（隧道/VPN 接口起来、容器网卡出现），汇总值会跳增该接口的历史累计流量，
	// 被当成一个采样周期内的增量，算出几百 MB/s 的荒谬速率。
	netPerInterface     map[string]interfaceCounters
	pingResultLeases    map[int]uint64
	websiteResultLeases map[int]uint64
	basicInfoOwner      *reportPreparer
	basicInfoRevision   uint64
}

type GPUInfo struct {
	DeviceIndex int      `json:"device_index"`
	DeviceName  string   `json:"device_name"`
	MemTotal    *int64   `json:"mem_total"`
	MemUsed     *int64   `json:"mem_used"`
	Utilization *float64 `json:"utilization"`
	Temperature *int     `json:"temperature"`
}

type PingTask struct {
	ID          int      `json:"id"`
	Name        string   `json:"name"`
	Type        string   `json:"type"`
	Target      string   `json:"target"`
	IntervalSec int      `json:"interval_sec"`
	Clients     []string `json:"clients"`
	AllClients  jsonBool `json:"all_clients"`
}

type PingResult struct {
	TaskID     int     `json:"task_id"`
	Value      float64 `json:"value"`
	MeasuredAt int64   `json:"measured_at,omitempty"`
}

type WebsiteProbeTask struct {
	ID                int    `json:"id"`
	ConfigRevision    string `json:"config_revision"`
	Name              string `json:"name"`
	URL               string `json:"url"`
	Method            string `json:"method"`
	ExpectedStatusMin int    `json:"expected_status_min"`
	ExpectedStatusMax int    `json:"expected_status_max"`
	TimeoutSec        int    `json:"timeout_sec"`
	IntervalSec       int    `json:"interval_sec"`
}

type WebsiteProbeResult struct {
	MonitorID       int     `json:"monitor_id"`
	MeasuredAt      int64   `json:"measured_at,omitempty"`
	ConfigRevision  string  `json:"config_revision"`
	OK              bool    `json:"ok"`
	EffectiveStatus string  `json:"effective_status"`
	EffectiveReason string  `json:"effective_reason"`
	StatusCode      *int    `json:"status_code"`
	RawStatusCode   *int    `json:"raw_status_code"`
	LatencyMS       int64   `json:"latency_ms"`
	Error           *string `json:"error"`
}

type jsonBool bool

func (b *jsonBool) UnmarshalJSON(data []byte) error {
	text := strings.Trim(strings.ToLower(string(data)), `"`)
	switch text {
	case "true", "1":
		*b = true
		return nil
	case "false", "0", "", "null":
		*b = false
		return nil
	default:
		parsed, err := strconv.ParseBool(text)
		if err != nil {
			return err
		}
		*b = jsonBool(parsed)
		return nil
	}
}

type reportEnvelope struct {
	Type string `json:"type"`
	Data Report `json:"data"`
}

type reportsEnvelope struct {
	Type    string   `json:"type"`
	Reports []Report `json:"reports"`
}

type serverMessage struct {
	Type              string             `json:"type"`
	Timestamp         int64              `json:"timestamp,omitempty"`
	Mode              string             `json:"mode,omitempty"`
	SampleIntervalSec int                `json:"sample_interval_sec,omitempty"`
	ReportIntervalSec int                `json:"report_interval_sec,omitempty"`
	PingIntervalSec   int                `json:"ping_interval_sec,omitempty"`
	PingPolicyVersion string             `json:"ping_policy_version,omitempty"`
	PingTasks         []PingTask         `json:"ping_tasks,omitempty"`
	WebsiteProbeTasks []WebsiteProbeTask `json:"website_probe_tasks,omitempty"`
	ReportNow         bool               `json:"report_now,omitempty"`
	ViewerCount       int                `json:"viewer_count,omitempty"`
	ViewerTTLSec      int                `json:"viewer_ttl_sec,omitempty"`
	PolicyTTL         int                `json:"policy_ttl_sec,omitempty"`
	IdlePolicyTTL     int                `json:"idle_policy_ttl_sec,omitempty"`
	// 指针：字段缺席表示「后台没有这个节点的重置日」，此时保留本地取值，
	// 不能被一个默认 1 悄悄改掉安装时指定的 --traffic-reset-day。
	TrafficResetDay *int `json:"traffic_reset_day,omitempty"`
}

type agentPolicy = serverMessage
