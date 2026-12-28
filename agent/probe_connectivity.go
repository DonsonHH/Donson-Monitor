package main

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"runtime"
	"strings"
	"time"
)

func executeICMPPingWithContext(parent context.Context, target string) float64 {
	return runICMPPing(parent, runtime.GOOS, target)
}

func runICMPPing(parent context.Context, platform, target string) float64 {
	ctx, cancel := context.WithTimeout(parent, 2*time.Second)
	defer cancel()
	ips, err := resolvePublicIPsForPing(ctx, target)
	if err != nil {
		log.Printf("ICMP target resolution failed for %q: %v", target, err)
		return -1
	}
	program, args, err := icmpPingCommand(platform, ips[0])
	if err != nil {
		log.Printf("ICMP command unavailable for %q: %v", target, err)
		return -1
	}
	started := time.Now()
	output, err := runBoundedCommand(ctx, 2*time.Second, program, args...)
	if err != nil {
		log.Printf("ICMP ping failed for %q: %v: %s", target, err, strings.TrimSpace(string(output)))
		return -1
	}
	return float64(time.Since(started).Milliseconds())
}

func executeTCPPing(target string) float64 {
	value, err := executeTCPProbeWithContext(context.Background(), target, 3*time.Second)
	if err != nil {
		log.Printf("TCP ping failed for %q: %v", target, err)
	}
	return value
}

func executeTCPProbeWithContext(parent context.Context, target string, timeout time.Duration) (float64, error) {
	address, host, port, err := normalizeTCPTargetAddress(target)
	if err != nil {
		return -1, err
	}
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	ips, err := resolvePublicIPsForPing(ctx, host)
	if err != nil {
		return -1, fmt.Errorf("%s: %w", address, err)
	}
	// The budget includes DNS, but TCP latency still measures only the connect phase.
	started := time.Now()
	conn, err := dialResolvedTCP(ctx, "tcp", ips, port, timeout)
	elapsed := time.Since(started).Milliseconds()
	if err != nil {
		return -1, err
	}
	_ = conn.Close()
	return float64(elapsed), nil
}

func executeHTTPPingWithContext(parent context.Context, target string) float64 {
	if !strings.HasPrefix(target, "http://") && !strings.HasPrefix(target, "https://") {
		target = "https://" + target
	}
	parsed, err := url.Parse(target)
	if err != nil || parsed.Hostname() == "" {
		return -1
	}
	ctx, cancel := context.WithTimeout(parent, 5*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, parsed.String(), nil)
	if err != nil {
		return -1
	}
	started := time.Now()
	client := &http.Client{Timeout: 5 * time.Second, Transport: publicHTTPTransport(5 * time.Second)}
	defer client.CloseIdleConnections()
	response, err := client.Do(request)
	if err != nil {
		return -1
	}
	defer response.Body.Close()
	if response.StatusCode >= 400 {
		return -1
	}
	return float64(time.Since(started).Milliseconds())
}
