package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strconv"
	"strings"
)

// The unprefixed product name is canonical. An explicitly empty setting can
// clear an obsolete value left behind by a previous installation.
func agentEnv(key string) string {
	if value, ok := os.LookupEnv("MONITOR_" + key); ok {
		return value
	}
	return os.Getenv("CF_MONITOR_" + key)
}

const maxCredentialBytes = 256

// Keep offline validation in sync with the server's Bearer token grammar.
var agentToken = regexp.MustCompile(`^[A-Za-z0-9._:-]{32,256}$`)
var storedDigest = regexp.MustCompile(`(?i)^sha256:[a-f0-9]{64}$`)

func validAgentToken(value string) bool {
	return agentToken.MatchString(value) && !storedDigest.MatchString(value)
}

func configuredToken() (string, error) {
	// Choose a credential source as a unit. A failed secret mount must never
	// silently enroll this process under a stale identity.
	for _, prefix := range []string{"MONITOR_", "CF_MONITOR_"} {
		value, fromEnv := os.LookupEnv(prefix + "TOKEN")
		filename, fromFile := os.LookupEnv(prefix + "TOKEN_FILE")
		if !fromFile && !fromEnv {
			continue
		}
		if fromEnv && value != "" && fromFile && filename != "" {
			return "", errors.New("specify either a token or its credential file")
		}
		if filename == "" {
			return value, nil
		}
		stat, err := os.Stat(filename)
		if err != nil || !stat.Mode().IsRegular() {
			return "", errors.New("agent credential must be a readable regular file")
		}
		file, err := os.Open(filename)
		if err != nil {
			return "", errors.New("cannot open agent credential")
		}
		defer file.Close()
		// Accommodate one optional LF/CRLF after the single credential.
		data, err := io.ReadAll(io.LimitReader(file, maxCredentialBytes+3))
		if err != nil {
			return "", errors.New("cannot read agent credential")
		}
		return strings.TrimSuffix(strings.TrimSuffix(string(data), "\n"), "\r"), nil
	}
	return "", nil
}

func applyEnvDefaults() error {
	if !flagWasSet("token") && token == "" {
		value, err := configuredToken()
		if err != nil {
			return err
		}
		token = value
	}
	for _, input := range []struct {
		flag, key string
		dest      *string
	}{
		{"server", "SERVER", &serverURL}, {"name", "NAME", &clientName},
		{"mount-include", "MOUNT_INCLUDE", &mountInclude}, {"mount-exclude", "MOUNT_EXCLUDE", &mountExclude},
		{"nic-include", "NIC_INCLUDE", &nicInclude}, {"nic-exclude", "NIC_EXCLUDE", &nicExclude},
		{"disk-usage-file", "DISK_USAGE_FILE", &diskUsageFile},
	} {
		if !flagWasSet(input.flag) && *input.dest == "" {
			*input.dest = agentEnv(input.key)
		}
	}
	if mode := agentEnv("IP_MODE"); !flagWasSet("ip-mode") && mode != "" {
		ipMode = mode
	}
	if mode := agentEnv("MODE"); !flagWasSet("mode") && mode != "" {
		reportMode = mode
	}
	if !flagWasSet("container-disk-total-bytes") {
		if value := strings.TrimSpace(agentEnv("CONTAINER_DISK_TOTAL_BYTES")); value != "" {
			if err := containerDiskTotalBytes.Set(value); err != nil {
				return fmt.Errorf("invalid container disk total: %w", err)
			}
		}
	}
	if !flagWasSet("traffic-reset-day") {
		if value := strings.TrimSpace(agentEnv("TRAFFIC_RESET_DAY")); value != "" {
			parsed, err := strconv.Atoi(value)
			if err != nil {
				return errors.New("invalid traffic reset day")
			}
			trafficResetDay = parsed
		}
	}
	return nil
}
