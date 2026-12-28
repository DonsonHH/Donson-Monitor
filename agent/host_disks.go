package main

import (
	"path/filepath"
	"strings"

	"github.com/shirou/gopsutil/v3/disk"
)

func parseFilterList(value string) []string {
	parts := strings.Split(value, ",")
	filters := make([]string, 0, len(parts))
	for _, part := range parts {
		part = strings.TrimSpace(part)
		if part != "" {
			filters = append(filters, part)
		}
	}
	return filters
}

func matchFilter(value string, filters []string) bool {
	for _, filter := range filters {
		if filter == value {
			return true
		}
		if matched, err := filepath.Match(filter, value); err == nil && matched {
			return true
		}
	}
	return false
}

func partitionMatchesFilter(partition disk.PartitionStat, filters []string) bool {
	if len(filters) == 0 {
		return false
	}
	return matchFilter(partition.Mountpoint, filters) ||
		matchFilter(partition.Device, filters) ||
		matchFilter(partition.Fstype, filters)
}

func selectDiskPartitions(partitions []disk.PartitionStat, include string, exclude string) []disk.PartitionStat {
	includeFilters := parseFilterList(include)
	excludeFilters := parseFilterList(exclude)
	selected := make([]disk.PartitionStat, 0, len(partitions))
	for _, partition := range partitions {
		if len(includeFilters) > 0 && !partitionMatchesFilter(partition, includeFilters) {
			continue
		}
		if len(includeFilters) == 0 && !isPhysicalDisk(partition) {
			continue
		}
		if partitionMatchesFilter(partition, excludeFilters) {
			continue
		}
		selected = append(selected, partition)
	}
	return selected
}

func isPhysicalDisk(partition disk.PartitionStat) bool {
	if partition.Mountpoint == "/" {
		return true
	}
	mountpoint := strings.ToLower(partition.Mountpoint)
	for _, prefix := range []string{
		"/tmp", "/var/tmp", "/dev", "/run", "/var/lib/containers", "/var/lib/docker",
		"/proc", "/sys", "/sys/fs/cgroup", "/etc/resolv.conf", "/etc/host", "/nix/store",
	} {
		if mountpoint == prefix || strings.HasPrefix(mountpoint, prefix) {
			return false
		}
	}

	fstype := strings.ToLower(partition.Fstype)
	if fstype == "autofs" && !strings.HasPrefix(partition.Device, "/dev/") {
		return false
	}
	if fstype == "fuseblk" {
		return true
	}
	for _, fs := range []string{
		"tmpfs", "devtmpfs", "udev", "nfs", "cifs", "smb", "vboxsf", "9p", "fuse",
		"overlay", "proc", "devpts", "sysfs", "cgroup", "mqueue", "hugetlbfs",
		"debugfs", "binfmt_misc", "securityfs",
	} {
		if fstype == fs || strings.HasPrefix(fstype, fs) {
			return false
		}
	}

	opts := strings.ToLower(strings.Join(partition.Opts, ","))
	if strings.Contains(opts, "remote") || strings.Contains(opts, "network") {
		return false
	}
	return !strings.HasPrefix(partition.Device, "/dev/loop")
}

func diskDeviceID(partition disk.PartitionStat) string {
	if strings.ToLower(partition.Fstype) == "zfs" {
		if idx := strings.Index(partition.Device, "/"); idx != -1 {
			return partition.Device[:idx]
		}
	}
	return partition.Device
}
