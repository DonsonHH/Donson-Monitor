package main

import (
	"context"
	"log"
	"math"
	"os/exec"
	"sort"
	"strconv"
	"strings"
	"sync"
)

var (
	globalGPUDetails []GPUInfo
	gpuDetailsMu     sync.Mutex
)

func detectGPU() (string, []GPUInfo) {
	var names []string
	var details []GPUInfo

	// Try NVIDIA
	if nvidiaNames, nvidiaDetails := detectNvidiaGPU(); len(nvidiaDetails) > 0 {
		names = append(names, nvidiaNames...)
		details = append(details, nvidiaDetails...)
	}

	// Try AMD
	if amdNames, amdDetails := detectAMDGPU(); len(amdDetails) > 0 {
		names = append(names, amdNames...)
		details = append(details, amdDetails...)
	}

	return strings.Join(names, "; "), details
}

func parseNvidiaGPUOutput(output string) ([]string, []GPUInfo) {
	var names []string
	var details []GPUInfo

	lines := strings.Split(strings.TrimSpace(output), "\n")
	for _, line := range lines {
		parts := strings.SplitN(line, ",", 6)
		if len(parts) < 6 {
			continue
		}
		for i := range parts {
			parts[i] = strings.TrimSpace(parts[i])
		}

		index, err := strconv.Atoi(parts[0])
		if err != nil {
			continue
		}
		name := parts[1]
		names = append(names, name)
		details = append(details, GPUInfo{
			DeviceIndex: index,
			DeviceName:  name,
			MemTotal:    gpuBytes(parts[2], 1024*1024),
			MemUsed:     gpuBytes(parts[3], 1024*1024),
			Utilization: gpuUtilization(parts[4]),
			Temperature: gpuTemperature(parts[5]),
		})
	}

	return names, details
}

func detectNvidiaGPU() ([]string, []GPUInfo) {
	nvidiaSmi, err := exec.LookPath("nvidia-smi")
	if err != nil {
		return nil, nil
	}

	output, err := runBoundedCommand(context.Background(), auxiliaryCommandTimeout, nvidiaSmi,
		"--query-gpu=index,name,memory.total,memory.used,utilization.gpu,temperature.gpu",
		"--format=csv,noheader,nounits",
	)
	if err != nil {
		log.Printf("nvidia-smi query failed: %v", err)
		return nil, nil
	}

	return parseNvidiaGPUOutput(string(output))
}

func gpuNumber(value string) string {
	first, _, _ := strings.Cut(strings.TrimSpace(value), " ")
	return strings.TrimSuffix(first, "%")
}

func gpuBytes(value string, unit int64) *int64 {
	n, err := strconv.ParseInt(gpuNumber(value), 10, 64)
	if err != nil || n < 0 || n > math.MaxInt64/unit {
		return nil
	}
	return new(n * unit)
}

func gpuUtilization(value string) *float64 {
	n, err := strconv.ParseFloat(gpuNumber(value), 64)
	if err == nil && n >= 0 && n <= 100 {
		return &n
	}
	return nil
}

func gpuTemperature(value string) *int {
	n, err := strconv.ParseFloat(gpuNumber(value), 64)
	if err == nil && n >= -100 && n <= 150 {
		return new(int(n))
	}
	return nil
}

func parseAMDGPUOutput(output string) ([]string, []GPUInfo) {
	gpus := map[int]*GPUInfo{}
	lines := strings.Split(strings.TrimSpace(output), "\n")
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "GPU[") {
			continue
		}
		closeIdx := strings.Index(line, "]")
		colonIdx := strings.Index(line, ":")
		if closeIdx < 4 || colonIdx < 0 || colonIdx <= closeIdx {
			continue
		}
		index, err := strconv.Atoi(strings.TrimSpace(line[4:closeIdx]))
		if err != nil {
			continue
		}
		gpu := gpus[index]
		if gpu == nil {
			gpu = &GPUInfo{DeviceIndex: index, DeviceName: "AMD GPU"}
			gpus[index] = gpu
		}
		field := strings.TrimSpace(line[colonIdx+1:])
		fieldName, fieldValue, ok := strings.Cut(field, ":")
		if !ok {
			continue
		}
		fieldName = strings.TrimSpace(fieldName)
		fieldValue = strings.TrimSpace(fieldValue)
		switch {
		case strings.EqualFold(fieldName, "Card series"):
			if fieldValue != "" {
				gpu.DeviceName = fieldValue
			}
		case strings.EqualFold(fieldName, "GPU use (%)"):
			gpu.Utilization = gpuUtilization(fieldValue)
		case strings.EqualFold(fieldName, "VRAM Total Used Memory (B)"):
			gpu.MemUsed = gpuBytes(fieldValue, 1)
		case strings.EqualFold(fieldName, "VRAM Total Memory (B)"):
			gpu.MemTotal = gpuBytes(fieldValue, 1)
		case strings.HasPrefix(fieldName, "Temperature") && strings.Contains(fieldName, "(C)"):
			if temperature := gpuTemperature(fieldValue); temperature != nil {
				gpu.Temperature = temperature
			}
		}
	}

	indexes := make([]int, 0, len(gpus))
	for index := range gpus {
		indexes = append(indexes, index)
	}
	sort.Ints(indexes)

	names := make([]string, 0, len(indexes))
	details := make([]GPUInfo, 0, len(indexes))
	for _, index := range indexes {
		detail := *gpus[index]
		names = append(names, detail.DeviceName)
		details = append(details, detail)
	}
	return names, details
}

func detectAMDGPU() ([]string, []GPUInfo) {
	rocmSmi, err := exec.LookPath("rocm-smi")
	if err != nil {
		return nil, nil
	}

	output, err := runBoundedCommand(context.Background(), auxiliaryCommandTimeout, rocmSmi, "--showproductname", "--showmeminfo", "vram", "--showuse", "--showtemp")
	if err != nil {
		log.Printf("rocm-smi query failed: %v", err)
		return nil, nil
	}

	return parseAMDGPUOutput(string(output))
}
