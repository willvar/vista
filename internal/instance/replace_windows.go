package instance

import (
	"errors"
	"time"

	"golang.org/x/sys/windows"
)

func replaceRecord(rename func() error) error {
	// Start/desktop probes briefly open the old record while the new server
	// publishes its PID. Windows can deny replacement until that reader
	// closes. Keep the same fsynced temp file; never remove the old record
	// as a fallback, and return permanent access errors after a bounded wait.
	deadline := time.Now().Add(400 * time.Millisecond)
	for {
		err := rename()
		if !errors.Is(err, windows.ERROR_ACCESS_DENIED) && !errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
			return err
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return err
		}
		time.Sleep(min(10*time.Millisecond, remaining))
	}
}
