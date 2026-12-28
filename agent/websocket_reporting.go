package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type safeWebSocketConn struct {
	conn         *websocket.Conn
	mu           sync.Mutex
	readTimeout  time.Duration
	writeTimeout time.Duration
}

func runWebSocketReporter() {
	endpoint, err := webSocketEndpoint(serverURL, token)
	if err != nil {
		log.Fatalf("invalid WebSocket endpoint: %v", err)
	}

	log.Printf("WebSocket reporter started: %s", endpoint)
	preparer := &reportPreparer{lastSampleInterval: time.Duration(reportInterval) * time.Second}
	pingState := newPingReportState()
	defer pingState.close()

	for {
		conn, err := connectWebSocket(endpoint, token)
		if err != nil {
			delay := webSocketReconnectDelay(err)
			log.Printf("WebSocket connect failed: %v; reconnecting in %s", err, delay)
			time.Sleep(delay)
			continue
		}

		log.Println("WebSocket connected")
		err = runWebSocketSession(
			conn,
			preparer,
			pingState,
			preparer.lastSampleInterval,
			30*time.Second,
		)
		if err != nil {
			log.Printf("WebSocket session ended: %v", err)
		}
		log.Printf("reconnecting in %ds", reconnectInterval)
		time.Sleep(time.Duration(reconnectInterval) * time.Second)
	}
}

func webSocketReconnectDelay(err error) time.Duration {
	if err != nil && (strings.HasPrefix(err.Error(), "401 ") || strings.HasPrefix(err.Error(), "403 ")) {
		return 10 * time.Minute
	}
	return time.Duration(reconnectInterval) * time.Second
}

func runWebSocketSession(
	conn *safeWebSocketConn,
	preparer *reportPreparer,
	pingState *pingReportState,
	dataInterval time.Duration,
	heartbeatInterval time.Duration,
) error {
	defer conn.Close()
	if heartbeatInterval <= 0 {
		heartbeatInterval = 30 * time.Second
	}
	if err := conn.configureLiveness(heartbeatInterval); err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 2) // Reader and heartbeat each send at most one failure.
	policies := make(chan serverMessage, 8)
	acks := make(chan struct{}, 1)
	var socketWorkers sync.WaitGroup
	socketWorkers.Add(2)
	go func() {
		defer socketWorkers.Done()
		defer conn.Close()
		readWebSocketMessages(conn, done, policies, acks)
	}()
	go func() {
		defer socketWorkers.Done()
		if err := runWebSocketHeartbeat(ctx, conn, heartbeatInterval); err != nil {
			done <- err
			conn.Close()
		}
	}()
	defer func() {
		cancel()
		conn.Close()
		socketWorkers.Wait()
	}()

	ackTimer := time.NewTimer(conn.readTimeout)
	ackTimer.Stop()
	defer ackTimer.Stop()
	var ackDeadline <-chan time.Time
	stopAckTimer := func() {
		if !ackTimer.Stop() {
			select {
			case <-ackTimer.C:
			default:
			}
		}
		ackDeadline = nil
	}

	currentInterval := normalizeReportDuration(dataInterval)
	currentUploadInterval := currentInterval
	pending := prepareReportsWithPing(preparer, pingState, currentInterval)
	var inFlight []Report
	uploadReady := true
	defer func() {
		// A reconnect retries the original probe sample and timestamp, without executing it again.
		pingState.retryReports(inFlight)
		pingState.retryReports(pending)
	}()
	flush := func() error {
		if !uploadReady || len(inFlight) > 0 || len(pending) == 0 {
			return nil
		}
		for len(acks) > 0 {
			<-acks
		}
		count := min(len(pending), maxReportsPerEnvelope)
		inFlight = pingState.currentReportResults(pending[:count])
		pending = pending[count:]
		uploadReady = len(pending) > 0
		if err := sendWebSocketReports(conn, inFlight); err != nil {
			return err
		}
		// Pong proves socket liveness; only ACK accepts this report batch.
		ackTimer.Reset(conn.readTimeout)
		ackDeadline = ackTimer.C
		return nil
	}
	if err := flush(); err != nil {
		return err
	}
	sampleTimer := time.NewTimer(currentInterval)
	defer sampleTimer.Stop()
	uploadTimer := time.NewTimer(currentUploadInterval)
	defer uploadTimer.Stop()

	for {
		select {
		case <-sampleTimer.C:
			pending = append(pending, prepareReportsWithPing(preparer, pingState, currentInterval)...)
			if currentUploadInterval <= currentInterval {
				uploadReady = true
				if err := flush(); err != nil {
					return err
				}
				resetTimer(uploadTimer, currentUploadInterval)
			}
			resetTimer(sampleTimer, currentInterval)
		case <-uploadTimer.C:
			uploadReady = len(pending) > 0
			if err := flush(); err != nil {
				return err
			}
			resetTimer(uploadTimer, currentUploadInterval)
		case <-acks:
			if len(inFlight) > 0 {
				stopAckTimer()
				pingState.acknowledgeReports(inFlight)
				inFlight = nil
				if err := flush(); err != nil {
					return err
				}
			}
		case policy := <-policies:
			if policy.Type != "policy" {
				continue
			}
			pingState.applyPolicy(policy)
			applyTrafficResetDayPolicy(policy)
			nextInterval, nextUploadInterval := policyDurations(policy, currentInterval)
			preparer.lastSampleInterval = nextInterval
			if nextInterval != currentInterval {
				currentInterval = nextInterval
				resetTimer(sampleTimer, currentInterval)
			}
			if nextUploadInterval != currentUploadInterval {
				currentUploadInterval = nextUploadInterval
				resetTimer(uploadTimer, currentUploadInterval)
			}
			if policy.ReportNow {
				pending = append(pending, prepareReportsWithPing(preparer, pingState, currentInterval)...)
				uploadReady = true
				if err := flush(); err != nil {
					return err
				}
			}
		case <-ackDeadline:
			return errors.New("WebSocket report acknowledgement timed out")
		case err := <-done:
			return err
		}
	}
}

func sendWebSocketReports(conn *safeWebSocketConn, reports []Report) error {
	if len(reports) == 0 {
		return nil
	}
	if len(reports) == 1 {
		if err := conn.WriteJSON(reportEnvelope{Type: "report", Data: reports[0]}); err != nil {
			return err
		}
		logReport("WebSocket report sent", reports[0])
		return nil
	}
	if err := conn.WriteJSON(reportsEnvelope{Type: "reports", Reports: reports}); err != nil {
		return err
	}
	log.Printf("WebSocket report batch sent: %d reports", len(reports))
	return nil
}

func connectWebSocket(endpoint string, agentToken string) (*safeWebSocketConn, error) {
	dialer := websocket.Dialer{
		HandshakeTimeout: 15 * time.Second,
		Proxy:            http.ProxyFromEnvironment,
	}
	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+agentToken)
	conn, resp, err := dialer.Dial(endpoint, headers)
	if err != nil {
		if resp != nil {
			return nil, fmt.Errorf("%d %s", resp.StatusCode, http.StatusText(resp.StatusCode))
		}
		return nil, err
	}
	conn.SetReadLimit(maxPolicyBytes)
	return &safeWebSocketConn{conn: conn}, nil
}

func readWebSocketMessages(conn *safeWebSocketConn, done chan<- error, policies chan<- serverMessage, acknowledgements ...chan<- struct{}) {
	for {
		_, raw, err := conn.ReadMessage()
		if err != nil {
			done <- err
			return
		}

		var message serverMessage
		if err := json.Unmarshal(raw, &message); err != nil {
			log.Printf("ignored malformed WebSocket frame (%d bytes)", len(raw))
			continue
		}
		if message.Type == "ack" || message.Type == "policy" {
			if err := conn.renewReadDeadline(); err != nil {
				done <- err
				return
			}
		}
		if message.Type == "ack" {
			log.Printf("WebSocket ack received: %d", message.Timestamp)
			if len(acknowledgements) > 0 {
				select {
				case acknowledgements[0] <- struct{}{}:
				default:
				}
			}
			continue
		}
		if message.Type == "policy" {
			select {
			case policies <- message:
			default:
				log.Printf("WebSocket policy dropped: queue full")
			}
			continue
		}
		log.Print("ignored unknown WebSocket frame")
	}
}
