package main

import (
	"flag"
	"fmt"
	"log"
	"os"
	"strings"
	"time"
)

var Version = "dev"

var checkConfig = flag.Bool("check-config", false, "Validate local configuration without collecting or reporting data")
var showVersion = flag.Bool("version", false, "Print the agent version and exit without collecting data")

const basicInfoRefreshInterval = 30 * time.Minute
const defaultPingIntervalSec = 120
const minReportInterval = 3 * time.Second

var (
	token                   string
	serverURL               string
	reportInterval          int
	clientName              string
	reportMode              string
	ipMode                  string
	reconnectInterval       int
	pingInterval            int
	trafficResetDay         int
	mountInclude            string
	mountExclude            string
	containerDiskTotalBytes containerDiskTotalValue
	nicInclude              string
	nicExclude              string
	trafficTracker          *trafficResetTracker
)

func init() {
	flag.StringVar(&token, "token", "", "Legacy argument. Prefer MONITOR_TOKEN_FILE or MONITOR_TOKEN")
	flag.StringVar(&serverURL, "server", "", "Monitor URL, for example https://monitor.example.org")
	flag.IntVar(&reportInterval, "interval", 120, "Report interval in seconds")
	flag.StringVar(&clientName, "name", "", "Optional node name override")
	flag.StringVar(&ipMode, "ip-mode", "local", "Address reporting: local (public interfaces), off, public (external services) or legacy")
	flag.StringVar(&reportMode, "mode", "websocket", "Report mode: websocket or http")
	flag.IntVar(&reconnectInterval, "reconnect-interval", 5, "WebSocket reconnect interval in seconds")
	flag.IntVar(&pingInterval, "ping-interval", defaultPingIntervalSec, "Ping task poll interval in seconds")
	flag.IntVar(&trafficResetDay, "traffic-reset-day", 1, "Monthly traffic reset day for network totals, from 1 to 31")
	flag.StringVar(&mountInclude, "mount-include", "", "Comma-separated mountpoint/device patterns to include in disk totals, for example /,/data,/dev/sd*")
	flag.StringVar(&mountExclude, "mount-exclude", "", "Comma-separated mountpoint/device patterns to exclude from disk totals, for example /boot,tmpfs,/run")
	flag.Var(&containerDiskTotalBytes, "container-disk-total-bytes", "Verified container root disk allocation in decimal bytes, used only when automatic capacity is unavailable (0 = automatic)")
	flag.StringVar(&diskUsageFile, "disk-usage-file", "", "Read a root-owned container file allocation cache (empty = disabled)")
	flag.String("disk-usage-collector", "", "Local-only root disk collector for SERVICE_NAME; does not start the Agent")
	flag.Bool("disk-usage-once", false, "With --disk-usage-collector, collect one sample and exit")
	flag.Bool("disk-usage-check", false, "Check whether root directory collection is required (exit 0 required, 3 not required)")
	flag.StringVar(&nicInclude, "nic-include", "", "Comma-separated network interface patterns to include in traffic totals, for example eth*,ens*")
	flag.StringVar(&nicExclude, "nic-exclude", "", "Comma-separated network interface patterns to exclude from traffic totals, for example lo,docker*,veth*")
}

func main() {
	if handled, code := handleDirectoryCollectorCLI(os.Args[1:], os.Stderr); handled {
		os.Exit(code)
	}
	flag.Parse()
	if *showVersion {
		fmt.Println("Donson Monitor Agent", Version)
		return
	}
	if flag.NArg() != 0 {
		log.Fatal("unexpected argument, use --help for options")
	}
	if err := applyEnvDefaults(); err != nil {
		log.Fatal(err)
	}

	if reportInterval < int(minReportInterval/time.Second) {
		reportInterval = int(minReportInterval / time.Second)
	}
	if reconnectInterval < 1 {
		reconnectInterval = 1
	}
	if pingInterval < 1 {
		pingInterval = defaultPingIntervalSec
	}
	trafficResetDay = normalizeTrafficResetDay(trafficResetDay)

	normalizedServer, err := normalizeServerURL(serverURL)
	if err != nil {
		log.Fatalf("invalid server URL: %v", err)
	}
	serverURL = normalizedServer
	reportMode = strings.ToLower(strings.TrimSpace(reportMode))

	if reportMode != "websocket" && reportMode != "ws" && reportMode != "http" {
		log.Fatalf("unsupported mode %q, expected websocket or http", reportMode)
	}
	ipMode = strings.ToLower(strings.TrimSpace(ipMode))
	switch ipMode {
	case "local", "off", "public", "legacy":
	default:
		log.Fatal("invalid IP disclosure mode, expected local, off, public or legacy")
	}
	if !validAgentToken(token) {
		log.Fatal("missing or invalid token, set MONITOR_TOKEN_FILE or MONITOR_TOKEN")
	}
	if *checkConfig {
		fmt.Println("Configuration OK")
		return
	}
	// Child processes (ping, GPU tools) do not need our credential.
	for _, key := range []string{"MONITOR_TOKEN", "MONITOR_TOKEN_FILE", "CF_MONITOR_TOKEN", "CF_MONITOR_TOKEN_FILE"} {
		if err := os.Unsetenv(key); err != nil {
			log.Fatal("cannot remove monitor credential from child process environment")
		}
	}
	trafficTracker = newTrafficResetTracker(trafficResetDay, token, trafficCounterScope())
	trafficResetDay = trafficTracker.resetDay

	log.Printf("Donson Monitor Agent %s", Version)
	log.Printf("server: %s", serverURL)
	log.Printf("interval: %ds", reportInterval)
	log.Printf("mode: %s", reportMode)
	log.Printf("ping interval: every %ds", pingInterval)
	log.Printf("traffic reset day: %d", trafficResetDay)
	logFilter("disk include", mountInclude)
	logFilter("disk exclude", mountExclude)
	if containerDiskTotalBytes > 0 {
		log.Printf("configured container root disk allocation: %d bytes; this does not measure used space", containerDiskTotalBytes)
	}
	logFilter("network include", nicInclude)
	logFilter("network exclude", nicExclude)

	if reportMode == "http" {
		runHTTPReporter()
		return
	}
	runWebSocketReporter()
}

func flagWasSet(name string) bool {
	found := false
	flag.Visit(func(f *flag.Flag) {
		if f.Name == name {
			found = true
		}
	})
	return found
}

func logFilter(label string, value string) {
	value = strings.TrimSpace(value)
	if value != "" {
		log.Printf("%s: %s", label, value)
	}
}
