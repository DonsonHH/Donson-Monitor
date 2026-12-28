package main

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
)

type firstHopTransport func(*http.Request) (*http.Response, error)

func (f firstHopTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestWebsiteMeasuresFirstHopWithoutFollowingRedirects(t *testing.T) {
	old := resolvePublicIPsForPing
	t.Cleanup(func() { resolvePublicIPsForPing = old })
	resolvePublicIPsForPing = func(_ context.Context, host string) ([]net.IP, error) {
		if host == "safe.example.org" {
			return []net.IP{net.ParseIP("8.8.4.4")}, nil
		}
		return nil, errors.New("not a public address")
	}
	for _, tc := range []struct {
		location string
		valid    bool
	}{
		{"/start#page", true},
		{"https://safe.example.org/redirect#fragment", true},
		{"http://127.0.0.1/blocked", false},
		{"https://user:pass@first.example.org/", false},
		{"https://private.example.org/", false},
		{"file:///invalid", false},
		{"https://first.example.org:0/", false},
	} {
		calls := 0
		client := &http.Client{Transport: firstHopTransport(func(r *http.Request) (*http.Response, error) {
			calls++
			return &http.Response{StatusCode: 302, Header: http.Header{"Location": {tc.location}}, Body: io.NopCloser(strings.NewReader("")), Request: r}, nil
		})}
		task := WebsiteProbeTask{ID: 1, Method: "GET", URL: "https://first.example.org/", ExpectedStatusMin: 302, ExpectedStatusMax: 302}
		result := executeWebsiteHTTPProbeWithClient(task, client)
		if calls != 1 || result.OK != tc.valid || client.CheckRedirect != nil {
			t.Fatalf("first hop %q: requests=%d, ok=%v", tc.location, calls, result.OK)
		}
		if tc.valid && (result.StatusCode == nil || *result.StatusCode != 302) {
			t.Fatal("did not return the original status")
		}
		if !tc.valid && (result.EffectiveReason != "unsafe_redirect" || result.StatusCode != nil) {
			t.Fatal("unsafe redirect was not classified as blocked")
		}
	}
}
