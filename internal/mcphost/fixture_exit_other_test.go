//go:build !windows

package mcphost

import (
	"testing"

	"vista/internal/platform"
)

func fixtureExited(_ *testing.T, _ string, pid int) func() bool {
	return func() bool { return !platform.IsAlive(pid) }
}
