package main

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Exercise the real entry point in a child so accidental reports, hangs and
// writes can be distinguished from a successful offline configuration check.
func TestOfflineCommand(t *testing.T) {
	if os.Getenv("GO_WANT_OFFLINE_COMMAND") == "1" {
		for i, arg := range os.Args {
			if arg == "--" {
				os.Args = append([]string{"monitor-agent"}, os.Args[i+1:]...)
				main()
				return
			}
		}
		os.Exit(2)
	}
	run := func(env []string, args ...string) (string, error) {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, os.Args[0], append([]string{"-test.run=^TestOfflineCommand$", "--"}, args...)...)
		for _, item := range os.Environ() {
			name := strings.ToUpper(item)
			if !strings.HasPrefix(name, "MONITOR_") && !strings.HasPrefix(name, "CF_MONITOR_") {
				cmd.Env = append(cmd.Env, item)
			}
		}
		state := filepath.Join(t.TempDir(), "state.json")
		cmd.Env = append(cmd.Env, "GO_WANT_OFFLINE_COMMAND=1", "CF_MONITOR_TRAFFIC_STATE_FILE="+state)
		cmd.Env = append(cmd.Env, env...)
		output, err := cmd.CombinedOutput()
		if ctx.Err() != nil {
			t.Fatal("offline command did not return")
		}
		if _, statErr := os.Stat(state); !os.IsNotExist(statErr) {
			t.Fatal("offline command touched traffic state")
		}
		if strings.Contains(string(output), "fixture-secret") {
			t.Fatal("command disclosed a credential")
		}
		return string(output), err
	}
	output, err := run([]string{"MONITOR_TOKEN_FILE=missing-file"}, "--version")
	if err != nil || !strings.Contains(output, "Donson Monitor Agent "+Version) {
		t.Fatalf("--version must work without credentials: %v %s", err, output)
	}
	const fixtureToken = "fixture-secret.legacy:0123456789_abcdef"
	secret := filepath.Join(t.TempDir(), "credential")
	if err := os.WriteFile(secret, []byte(fixtureToken+"\r\n"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		env    []string
		args   []string
		accept bool
	}{
		{"too short", []string{"MONITOR_SERVER=example.org", "MONITOR_TOKEN=" + strings.Repeat("a", 31)}, nil, false},
		{"minimum length", []string{"MONITOR_SERVER=example.org", "MONITOR_TOKEN=" + strings.Repeat("a", 32)}, nil, true},
		{"maximum length", []string{"MONITOR_SERVER=example.org", "MONITOR_TOKEN=" + strings.Repeat("a", 256)}, nil, true},
		{"too long", []string{"MONITOR_SERVER=example.org", "MONITOR_TOKEN=" + strings.Repeat("a", 257)}, nil, false},
		{"invalid alphabet", []string{"MONITOR_SERVER=example.org", "MONITOR_TOKEN=" + fixtureToken + "/"}, nil, false},
		{"stored digest", []string{"MONITOR_SERVER=example.org", "MONITOR_TOKEN=SHA256:" + strings.Repeat("a", 64)}, nil, false},
		{"credential file", []string{"MONITOR_TOKEN_FILE=" + secret, "MONITOR_SERVER=https://monitor.example.org"}, nil, true},
		{"legacy environment", []string{"CF_MONITOR_SERVER=http://[::1]:9462", "CF_MONITOR_TOKEN=" + fixtureToken, "CF_MONITOR_MODE=http"}, nil, true},
		{"new environment wins", []string{"MONITOR_SERVER=monitor.example.org", "MONITOR_TOKEN=" + fixtureToken, "CF_MONITOR_SERVER=http://example.org", "CF_MONITOR_MODE=bad", "MONITOR_MODE=websocket"}, nil, true},
		{"CLI wins", []string{"MONITOR_SERVER=http://example.org", "MONITOR_TOKEN=" + fixtureToken, "MONITOR_MODE=bad"}, []string{"--mode=http", "--server=https://example.org"}, true},
		{"no implicit old token fallback", []string{"MONITOR_TOKEN_FILE=" + secret + ".missing", "CF_MONITOR_TOKEN=" + fixtureToken, "MONITOR_SERVER=example.org"}, nil, false},
		{"ambiguous credential", []string{"MONITOR_TOKEN_FILE=" + secret, "MONITOR_TOKEN=" + fixtureToken, "MONITOR_SERVER=example.org"}, nil, false},
		{"invalid credential", []string{"MONITOR_TOKEN=fixture-secret\nsecond", "MONITOR_SERVER=example.org"}, nil, false},
		{"unknown IP mode", []string{"MONITOR_SERVER=example.org", "MONITOR_TOKEN=" + fixtureToken, "MONITOR_IP_MODE=???"}, nil, false},
		{"IP off", []string{"MONITOR_SERVER=example.org", "MONITOR_TOKEN=" + fixtureToken, "MONITOR_IP_MODE=???"}, []string{"--ip-mode=off"}, true},
		{"insecure transport", []string{"MONITOR_SERVER=http://example.org", "MONITOR_TOKEN=" + fixtureToken}, nil, false},
		{"embedded credential", []string{"MONITOR_SERVER=https://user:fixture-secret@example.org", "MONITOR_TOKEN=" + fixtureToken}, nil, false},
		{"malformed URL", []string{"MONITOR_SERVER=https://user:fixture-secret%1@example.org", "MONITOR_TOKEN=" + fixtureToken}, nil, false},
		{"missing server", []string{"MONITOR_TOKEN=" + fixtureToken}, nil, false},
		{"missing token", []string{"MONITOR_SERVER=https://monitor.example.org"}, nil, false},
		{"extra argument", []string{"MONITOR_SERVER=example.org", "MONITOR_TOKEN=" + fixtureToken}, []string{"fixture-secret"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			output, err := run(tc.env, append([]string{"--check-config"}, tc.args...)...)
			if (err == nil) != tc.accept || (tc.accept && !strings.Contains(output, "Configuration OK")) {
				t.Fatalf("check-config accept=%v err=%v output=%.240s", tc.accept, err, output)
			}
		})
	}
}
