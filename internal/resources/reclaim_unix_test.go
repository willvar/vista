//go:build unix

package resources_test

import (
	"os"
	"path/filepath"
	"testing"
)

func TestReclaimDoesNotFollowResourceDirectoryLink(t *testing.T) {
	f := newStorageFixture(t)
	dir := t.TempDir()
	file := filepath.Join(dir, ".upload-private")
	if err := os.WriteFile(file, []byte("not owned"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(dir, filepath.Join(f.Library.StateDir, "resources")); err != nil {
		t.Fatal(err)
	}
	if n, _ := f.Store.ResourceControl().ReclaimStorage(t.Context()); n != 0 {
		t.Fatal("followed external root")
	}
	if _, err := os.Stat(file); err != nil {
		t.Fatal(err)
	}
}
