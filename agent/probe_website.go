package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

func intPtr(value int) *int {
	return &value
}

func stringPtr(value string) *string {
	return &value
}

func normalizeWebsiteProbeHTTPResult(task WebsiteProbeTask, status int, latency int64) WebsiteProbeResult {
	minStatus := task.ExpectedStatusMin
	if minStatus < 100 {
		minStatus = 200
	}
	maxStatus := task.ExpectedStatusMax
	if maxStatus < minStatus || maxStatus > 599 {
		maxStatus = 399
	}
	inRange := status >= minStatus && status <= maxStatus
	challengeReachable := minStatus == 200 && maxStatus == 399 && (status == http.StatusUnauthorized || status == http.StatusForbidden || status == http.StatusMethodNotAllowed || status == http.StatusPreconditionFailed || status == http.StatusTooManyRequests)
	ok := inRange || challengeReachable
	reason := "http_status_mismatch"
	if inRange {
		reason = "status_in_expected_range"
	} else if challengeReachable {
		reason = "reachable_challenge"
	}
	result := WebsiteProbeResult{
		MonitorID:       task.ID,
		ConfigRevision:  task.ConfigRevision,
		OK:              ok,
		EffectiveStatus: "down",
		EffectiveReason: reason,
		StatusCode:      intPtr(status),
		RawStatusCode:   intPtr(status),
		LatencyMS:       latency,
	}
	if ok {
		result.EffectiveStatus = "up"
		return result
	}
	result.Error = stringPtr(fmt.Sprintf("http_%d", status))
	return result
}

func websiteProbeError(task WebsiteProbeTask, latency int64, reason string) WebsiteProbeResult {
	return WebsiteProbeResult{
		MonitorID:       task.ID,
		ConfigRevision:  task.ConfigRevision,
		OK:              false,
		EffectiveStatus: "down",
		EffectiveReason: reason,
		LatencyMS:       latency,
		Error:           stringPtr(reason),
	}
}

func websiteProbeTimeout(task WebsiteProbeTask) time.Duration {
	seconds := task.TimeoutSec
	if seconds <= 0 {
		seconds = 5
	}
	if seconds > 30 {
		seconds = 30
	}
	return time.Duration(seconds) * time.Second
}

func probeFailureReason(err error) string {
	var networkError net.Error
	if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &networkError) && networkError.Timeout()) || strings.Contains(strings.ToLower(err.Error()), "timeout") {
		return "timeout"
	}
	return "network_error"
}

func executeWebsiteHTTPProbeWithContext(ctx context.Context, task WebsiteProbeTask) WebsiteProbeResult {
	timeout := websiteProbeTimeout(task)
	client := &http.Client{Timeout: timeout, Transport: publicHTTPTransport(timeout)}
	defer client.CloseIdleConnections()
	return executeWebsiteHTTPProbeWithClientContext(ctx, task, client)
}

func executeWebsiteHTTPProbeWithClient(task WebsiteProbeTask, client *http.Client) WebsiteProbeResult {
	return executeWebsiteHTTPProbeWithClientContext(context.Background(), task, client)
}

func executeWebsiteHTTPProbeWithClientContext(parent context.Context, task WebsiteProbeTask, client *http.Client) WebsiteProbeResult {
	target := task.URL
	if !strings.HasPrefix(target, "http://") && !strings.HasPrefix(target, "https://") {
		target = "https://" + target
	}
	parsed, err := url.Parse(target)
	if err != nil || parsed.User != nil || strings.ContainsAny(target, "#\\") || parsed.Hostname() == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return websiteProbeError(task, 0, "invalid_url")
	}
	method := strings.ToUpper(task.Method)
	if method != http.MethodHead {
		method = http.MethodGet
	}
	ctx, cancel := context.WithTimeout(parent, websiteProbeTimeout(task))
	defer cancel()
	started := time.Now()
	request, err := http.NewRequestWithContext(ctx, method, parsed.String(), nil)
	if err != nil {
		return websiteProbeError(task, 0, "invalid_url")
	}
	request.Header.Set("User-Agent", "donson-monitor-agent/"+Version)
	// Measure the configured endpoint. Do not follow a redirect or change
	// redirect handling on a client shared with another probe.
	first := &http.Client{Transport: client.Transport, Timeout: client.Timeout, CheckRedirect: refuseRedirect}
	response, err := first.Do(request)
	if err != nil {
		return websiteProbeError(task, time.Since(started).Milliseconds(), probeFailureReason(err))
	}
	defer response.Body.Close()
	if response.StatusCode >= 300 && response.StatusCode < 400 {
		if loc := response.Header.Get("Location"); loc != "" && !safeWebsiteRedirect(ctx, parsed, loc) {
			reason := "unsafe_redirect"
			if ctx.Err() != nil {
				reason = probeFailureReason(ctx.Err())
			}
			return websiteProbeError(task, time.Since(started).Milliseconds(), reason)
		}
	}
	if _, err := io.Copy(io.Discard, io.LimitReader(response.Body, 512)); err != nil {
		return websiteProbeError(task, time.Since(started).Milliseconds(), probeFailureReason(err))
	}
	return normalizeWebsiteProbeHTTPResult(task, response.StatusCode, time.Since(started).Milliseconds())
}

func safeWebsiteRedirect(ctx context.Context, base *url.URL, location string) bool {
	next, err := base.Parse(location)
	if err != nil || next.User != nil || next.Hostname() == "" || (next.Scheme != "http" && next.Scheme != "https") {
		return false
	}
	next.Fragment, next.RawFragment = "", ""
	if len(next.String()) > 2048 || strings.Contains(strings.SplitN(location, "#", 2)[0], "\\") {
		return false
	}
	if port := next.Port(); port != "" {
		if n, err := strconv.ParseUint(port, 10, 16); err != nil || n == 0 {
			return false
		}
	}
	host := strings.ToLower(strings.TrimSuffix(next.Hostname(), "."))
	if strings.EqualFold(host, strings.TrimSuffix(base.Hostname(), ".")) {
		return true // Already checked when opening the original connection.
	}
	if net.ParseIP(host) == nil {
		if !strings.Contains(host, ".") {
			return false
		}
		switch host[strings.LastIndexByte(host, '.')+1:] {
		case "local", "localhost", "internal", "lan", "home", "arpa":
			return false
		}
	}
	ips, err := resolvePublicIPsForPing(ctx, host)
	if err != nil || len(ips) == 0 {
		return false
	}
	for _, ip := range ips {
		if isBlockedTargetIP(ip) {
			return false
		}
	}
	return true
}

func publicHTTPTransport(timeout time.Duration) *http.Transport {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		return dialPublicTCP(ctx, network, host, port, timeout)
	}
	return transport
}

func executeWebsiteTCPProbe(task WebsiteProbeTask) WebsiteProbeResult {
	return executeWebsiteTCPProbeWithContext(context.Background(), task)
}

func executeWebsiteTCPProbeWithContext(ctx context.Context, task WebsiteProbeTask) WebsiteProbeResult {
	target := task.URL
	if strings.HasPrefix(strings.ToLower(target), "tcp://") {
		parsed, err := url.Parse(target)
		if err != nil || parsed.Hostname() == "" || parsed.Port() == "" {
			return websiteProbeError(task, 0, "invalid_url")
		}
		target = net.JoinHostPort(parsed.Hostname(), parsed.Port())
	}
	started := time.Now()
	value, err := executeTCPProbeWithContext(ctx, target, websiteProbeTimeout(task))
	if err != nil {
		return websiteProbeError(task, time.Since(started).Milliseconds(), probeFailureReason(err))
	}
	return WebsiteProbeResult{MonitorID: task.ID, ConfigRevision: task.ConfigRevision, OK: true, EffectiveStatus: "up", EffectiveReason: "tcp_connect", LatencyMS: int64(value)}
}
