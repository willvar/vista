//go:build darwin && !ios

package platform

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

// These system utilities work without cgo, on both Intel and Apple Silicon.
func systemOutput(path string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, args...)
	cmd.Env = append(os.Environ(), "LC_ALL=C")
	return cmd.Output()
}
func RSS() uint64 {
	data, err := systemOutput("/bin/ps", "-o", "rss=", "-p", strconv.Itoa(os.Getpid()))
	if err != nil {
		return 0
	}
	kb, _ := strconv.ParseUint(strings.TrimSpace(string(data)), 10, 64)
	current := kb * 1024
	recordPeakRSS(current)
	return current
}
func PeakRSS() uint64 {
	var usage unix.Rusage
	if err := unix.Getrusage(unix.RUSAGE_SELF, &usage); err == nil && usage.Maxrss >= 0 {
		// Darwin reports ru_maxrss in bytes.
		recordPeakRSS(uint64(usage.Maxrss))
	}
	RSS()
	return observedPeakRSS.Load()
}
func AvailableMemory() (uint64, error) {
	data, err := systemOutput("/usr/bin/vm_stat")
	if err != nil {
		return 0, err
	}
	return parseVMStat(string(data))
}
func parseVMStat(data string) (uint64, error) {
	header, lines, ok := strings.Cut(data, "\n")
	if !ok {
		return 0, errors.New("invalid vm_stat output")
	}
	_, size, ok := strings.Cut(header, "page size of ")
	if !ok {
		return 0, errors.New("vm_stat page size unavailable")
	}
	value, _, _ := strings.Cut(size, " ")
	pageSize, err := strconv.ParseUint(value, 10, 64)
	if err != nil || pageSize == 0 {
		return 0, errors.New("invalid vm_stat page size")
	}
	var pages uint64
	var freeFound bool
	for _, line := range strings.Split(lines, "\n") {
		name, value, ok := strings.Cut(line, ":")
		if !ok || (name != "Pages free" && name != "Pages inactive" && name != "Pages speculative") {
			continue
		}
		count, err := strconv.ParseUint(strings.TrimSuffix(strings.TrimSpace(value), "."), 10, 64)
		if err != nil {
			return 0, fmt.Errorf("invalid vm_stat %s: %w", name, err)
		}
		freeFound = freeFound || name == "Pages free"
		pages += count
	}
	if !freeFound {
		return 0, errors.New("vm_stat free pages unavailable")
	}
	return pages * pageSize, nil
}
