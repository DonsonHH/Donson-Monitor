package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestReporterConfinesCredentialsToConfiguredEndpoint(t *testing.T) {
	var followed atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/refused":
			http.Error(w, "rejected "+r.Header.Get("Authorization"), http.StatusForbidden)
		case "/moved":
			followed.Add(1)
			io.WriteString(w, `{"success":true}`)
		default:
			http.Redirect(w, r, "/moved", http.StatusTemporaryRedirect)
		}
	}))
	defer server.Close()
	originalServer, originalToken := serverURL, token
	t.Cleanup(func() { serverURL, token = originalServer, originalToken })
	serverURL, token = server.URL, "fictional-credential"
	if err := sendHTTPReports([]Report{{CPU: new(float64(2))}}); err == nil {
		t.Error("replayed a report at a redirected URL")
	}
	if _, err := fetchAgentPolicy(); err == nil {
		t.Error("followed a policy redirect")
	}
	if followed.Load() != 0 {
		t.Errorf("sent %d extra authenticated requests", followed.Load())
	}
	err := postJSONWithContext(context.Background(), server.URL+"/refused", Report{}, token)
	if err == nil || !strings.Contains(err.Error(), "403") || strings.Contains(err.Error(), token) {
		t.Fatal("HTTP errors must retain status and suppress raw response text")
	}
}
