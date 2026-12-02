package instance

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func TestReplaceRecordWaitsForWindowsReader(t *testing.T) {
	dir := t.TempDir()
	old := filepath.Join(dir, "instance.json")
	tmp := filepath.Join(dir, "instance-new")
	for p, contents := range map[string]string{old: "old record", tmp: "new record"} {
		if err := os.WriteFile(p, []byte(contents), 0600); err != nil {
			t.Fatal(err)
		}
	}
	reader, err := os.Open(old)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	attempts := 0
	if err := replaceRecord(func() error {
		attempts++
		err := os.Rename(tmp, old)
		if attempts == 1 {
			if !errors.Is(err, windows.ERROR_ACCESS_DENIED) && !errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
				t.Fatalf("the held reader did not reproduce the sharing failure: %v", err)
			}
			if closeErr := reader.Close(); closeErr != nil {
				t.Fatal(closeErr)
			}
		}
		return err
	}); err != nil || attempts != 2 {
		t.Fatalf("atomic replacement did not recover after the reader closed: attempts=%d, error=%v", attempts, err)
	}
	if got, err := os.ReadFile(old); err != nil || string(got) != "new record" {
		t.Fatalf("replacement record: %q, %v", got, err)
	}
	attempts = 0
	if err := replaceRecord(func() error { attempts++; return windows.ERROR_PATH_NOT_FOUND }); !errors.Is(err, windows.ERROR_PATH_NOT_FOUND) || attempts != 1 {
		t.Fatalf("a non-sharing failure should not be retried: attempts=%d, error=%v", attempts, err)
	}
}
