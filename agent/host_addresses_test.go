package main

import (
	"net"
	"testing"
)

func TestAddressPrivacy(t *testing.T) {
	for _, tc := range []struct {
		mode                   string
		want4, want6           string
		external, local, route int
	}{
		{"off", "", "", 0, 0, 0},
		{"local", "8.8.8.8", "", 0, 1, 0},
		{"public", "1.1.1.1", "", 1, 0, 0},
		{"legacy", "1.1.1.1", "fd00::1", 1, 1, 1},
		{"unsupported", "", "", 0, 0, 0},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			var external, local, route int
			src := addressSource{
				external: func() (string, string) { external++; return "1.1.1.1", "" },
				interfaces: func(publicOnly bool) (string, string) {
					local++
					if publicOnly {
						return "8.8.8.8", ""
					}
					return "10.0.0.1", "fd00::1"
				},
				outbound: func(_, _ string) string { route++; return "" },
			}
			ipv4, ipv6 := src.read(tc.mode)
			if ipv4 != tc.want4 || ipv6 != tc.want6 || external != tc.external || local != tc.local || route != tc.route {
				t.Fatalf("addresses = %q/%q, lookups = external %d local %d route %d", ipv4, ipv6, external, local, route)
			}
		})
	}
	for _, address := range []string{"192.168.0.8", "10.4.1.1", "100.64.1.2", "fe80::3", "fd00::1", "::1"} {
		if reportableInterfaceIP(net.ParseIP(address), true) {
			t.Errorf("private value %q reportable by default", address)
		}
	}
	for _, address := range []string{"8.8.8.8", "2606:4700:4700::1111"} {
		if !reportableInterfaceIP(net.ParseIP(address), true) {
			t.Errorf("public value %q unavailable", address)
		}
	}
}
