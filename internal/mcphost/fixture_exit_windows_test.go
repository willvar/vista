package mcphost

import (
	"testing"

	"golang.org/x/sys/windows"
)

// Observe this fixture instance before the host is interrupted. Reopening a PID
// later can observe a different process. SYNCHRONIZE does not permit termination.
func fixtureExited(t *testing.T, name string, pid int) func() bool {
	t.Helper()
	h, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		t.Fatalf("observe %s: %v", name, err)
	}
	t.Cleanup(func() { _ = windows.CloseHandle(h) })
	return func() bool {
		t.Helper()
		state, err := windows.WaitForSingleObject(h, 0)
		if err != nil || (state != windows.WAIT_OBJECT_0 && state != uint32(windows.WAIT_TIMEOUT)) {
			t.Fatalf("wait for %s: state=%d, error=%v", name, state, err)
		}
		return state == windows.WAIT_OBJECT_0
	}
}
