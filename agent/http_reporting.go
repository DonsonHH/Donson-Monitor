package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"time"
)

const maxHTTPErrorBodyBytes = 4096
const maxPolicyBytes = 4 << 20

// An authenticated upload or policy fetch must not be replayed at a new URL.
func refuseRedirect(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }

func runHTTPReporter() {
	log.Println("HTTP reporter started")
	preparer := &reportPreparer{}
	pingState := newPingReportState()
	defer pingState.close()
	currentSampleInterval := normalizeReportDuration(time.Duration(reportInterval) * time.Second)
	currentUploadInterval := currentSampleInterval
	nextUploadAt := time.Now()
	var pending []Report

	// Policy caching — only refetch when TTL expires.
	// On first cycle policyExpiresAt is zero so we fetch immediately.
	var policy agentPolicy
	var policyExpiresAt time.Time

	for {
		if time.Now().After(policyExpiresAt) {
			if newPolicy, err := fetchAgentPolicy(); err == nil {
				policy = newPolicy
				// Pick TTL: use service-provided value, otherwise default idle=120s active=30s.
				ttl := policy.IdlePolicyTTL
				if ttl < 1 {
					ttl = 120
				}
				if policy.Mode == "active" {
					ttl = policy.PolicyTTL
					if ttl < 1 {
						ttl = 30
					}
				}
				policyExpiresAt = time.Now().Add(time.Duration(ttl) * time.Second)
				pingState.applyPolicy(policy)
				applyTrafficResetDayPolicy(policy)
				nextSampleInterval, nextUploadInterval := policyDurations(policy, currentSampleInterval)
				if nextSampleInterval != currentSampleInterval || nextUploadInterval != currentUploadInterval {
					currentSampleInterval = nextSampleInterval
					currentUploadInterval = nextUploadInterval
					nextUploadAt = time.Now().Add(currentUploadInterval)
					log.Printf("HTTP policy: mode=%s sample=%s upload=%s viewers=%d ttl=%ds cache=%ds",
						policy.Mode,
						currentSampleInterval,
						currentUploadInterval,
						policy.ViewerCount,
						policy.ViewerTTLSec,
						ttl,
					)
				}
				if policy.ReportNow {
					pending = append(pending, prepareReportsWithPing(preparer, pingState, currentSampleInterval)...)
					_ = deliverHTTPReports(pingState, pending)
					pending = nil
					nextUploadAt = time.Now().Add(currentUploadInterval)
				}
			} else {
				log.Printf("HTTP policy fetch failed: %v", err)
				// Keep current policy but force a short retry.
				if policyExpiresAt.IsZero() {
					policyExpiresAt = time.Now().Add(30 * time.Second)
				} else {
					policyExpiresAt = time.Now().Add(60 * time.Second)
				}
			}
		}

		pending = append(pending, prepareReportsWithPing(preparer, pingState, currentSampleInterval)...)
		if currentUploadInterval <= currentSampleInterval || !time.Now().Before(nextUploadAt) {
			_ = deliverHTTPReports(pingState, pending)
			pending = nil
			nextUploadAt = time.Now().Add(currentUploadInterval)
		}
		time.Sleep(currentSampleInterval)
	}
}

func sendHTTPReports(reports []Report) error {
	if len(reports) == 0 {
		return nil
	}
	if len(reports) > maxReportsPerEnvelope {
		return fmt.Errorf("report envelope exceeds %d reports", maxReportsPerEnvelope)
	}
	endpoint := serverURL + "/api/clients/report"
	payload := any(reports[0])
	if len(reports) > 1 {
		payload = map[string]any{"reports": reports}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	resp, err := postJSONResponse(ctx, endpoint, payload, token)
	if err != nil {
		log.Printf("HTTP report failed: %v", err)
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return httpStatusError(resp)
	}
	var accepted struct{ Success bool }
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxHTTPErrorBodyBytes)).Decode(&accepted); err != nil {
		return fmt.Errorf("invalid report acknowledgement: %w", err)
	}
	if !accepted.Success {
		return errors.New("server did not accept the report")
	}
	if len(reports) == 1 {
		logReport("HTTP report accepted", reports[0])
	} else {
		log.Printf("HTTP report batch accepted: %d reports", len(reports))
	}
	return nil
}

func fetchAgentPolicy() (agentPolicy, error) {
	endpoint := serverURL + "/api/clients/policy"
	req, err := http.NewRequest("GET", endpoint, nil)
	if err != nil {
		return agentPolicy{}, err
	}
	req.Header.Set("Authorization", "Bearer "+token)

	client := &http.Client{Timeout: 15 * time.Second, CheckRedirect: refuseRedirect}
	resp, err := client.Do(req)
	if err != nil {
		return agentPolicy{}, err
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return agentPolicy{}, httpStatusError(resp)
	}

	var policy agentPolicy
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxPolicyBytes)).Decode(&policy); err != nil {
		return agentPolicy{}, err
	}
	if policy.Type != "policy" {
		return agentPolicy{}, errors.New("unexpected policy type")
	}
	if policy.ReportIntervalSec < 1 {
		return agentPolicy{}, fmt.Errorf("invalid policy interval %d", policy.ReportIntervalSec)
	}
	if policy.SampleIntervalSec < 1 {
		policy.SampleIntervalSec = policy.ReportIntervalSec
	}
	return policy, nil
}

func postJSONWithContext(ctx context.Context, endpoint string, data interface{}, bearerToken string) error {
	resp, err := postJSONResponse(ctx, endpoint, data, bearerToken)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return httpStatusError(resp)
	}
	return nil
}

func postJSONResponse(ctx context.Context, endpoint string, data interface{}, bearerToken string) (*http.Response, error) {
	body, err := json.Marshal(data)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", endpoint, bytes.NewBuffer(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
	}
	client := &http.Client{Timeout: 30 * time.Second, CheckRedirect: refuseRedirect}
	return client.Do(req)
}

func httpStatusError(resp *http.Response) error {
	// Error pages may echo submitted credentials and private node details.
	n, _ := io.Copy(io.Discard, io.LimitReader(resp.Body, maxHTTPErrorBodyBytes+1))
	if n > maxHTTPErrorBodyBytes {
		return fmt.Errorf("HTTP %d (response truncated)", resp.StatusCode)
	}
	return fmt.Errorf("HTTP %d", resp.StatusCode)
}
