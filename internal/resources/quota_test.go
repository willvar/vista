package resources_test

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/willvar/dofs"
	"vista/internal/resources"
)

func assertQuota(t *testing.T, lib resources.Library, backend string, capacity, used, reserved int64) {
	t.Helper()
	c, u, r, err := lib.Quota(t.Context(), backend)
	if err != nil || c != capacity || u != used || r != reserved {
		t.Fatalf("quota (capacity/used/reserved) = %d/%d/%d, want %d/%d/%d: %v", c, u, r, capacity, used, reserved, err)
	}
}

func TestQuotaConcurrentProcesses(t *testing.T) {
	const workerDir = "VISTA_TEST_QUOTA_STATE"
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	stamp := resources.Stamp{BackendID: resources.LocalBackend, Epoch: 1}
	if dir := os.Getenv(workerDir); dir != "" {
		lib := resources.Library{StateDir: dir}
		id := fmt.Sprint(os.Getpid())
		err := lib.Reserve(ctx, stamp, id, 7)
		if err != nil && !errors.Is(err, resources.ErrQuotaExceeded) {
			t.Fatal(err)
		}
		if err == nil {
			if err := lib.Reserve(ctx, stamp, id, 7); err != nil {
				t.Fatal(err)
			}
		}
		return
	}
	lib := resources.Library{StateDir: t.TempDir()}
	if err := lib.SetQuota(ctx, stamp.BackendID, 15); err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 4)
	for range cap(done) {
		go func() {
			cmd := exec.CommandContext(ctx, exe, "-test.run=^TestQuotaConcurrentProcesses$")
			cmd.Env = append(os.Environ(), workerDir+"="+lib.StateDir)
			out, err := cmd.CombinedOutput()
			if err != nil {
				err = fmt.Errorf("%w: %s", err, out)
			}
			done <- err
		}()
	}
	for range cap(done) {
		if err := <-done; err != nil {
			t.Error(err)
		}
	}
	assertQuota(t, lib, stamp.BackendID, 15, 0, 14)
	if _, err := os.Stat(filepath.Join(lib.StateDir, "vista.db")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("worker created main store: %v", err)
	}
}

func TestQuotaReservationRecoveryAdmissionAndCleanup(t *testing.T) {
	ctx := t.Context()
	lib := resources.Library{StateDir: t.TempDir()}
	stamp, err := lib.Stamp(ctx)
	if err != nil {
		t.Fatal(err)
	}
	const local = resources.LocalBackend
	old := publish(t, lib, []byte("kept"))
	assertQuota(t, lib, local, 0, 4, 0)
	if err := lib.SetQuota(ctx, local, 10); err != nil {
		t.Fatal(err)
	}
	if err := lib.Reserve(ctx, stamp, "upload", 6); err != nil {
		t.Fatal(err)
	}
	lib = resources.Library{StateDir: lib.StateDir}
	if err := lib.Reserve(ctx, stamp, "upload", 6); err != nil {
		t.Fatal(err)
	}
	if err := lib.Reserve(ctx, stamp, "upload", 5); !errors.Is(err, resources.ErrReservationConflict) {
		t.Fatal(err)
	}
	if err := lib.Reserve(ctx, stamp, "extra", 1); !errors.Is(err, resources.ErrQuotaExceeded) {
		t.Fatal(err)
	}
	if err := lib.SetQuota(ctx, local, 9); !errors.Is(err, resources.ErrQuotaExceeded) {
		t.Fatal(err)
	}
	data := []byte("orphan")
	hash := fmt.Sprintf("%x", sha256.Sum256(data))
	own := resources.WithReservation(ctx, "upload")
	check := func(ctx context.Context, hash string, n int64, want error) {
		t.Helper()
		unlock, err := lib.Lock(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer unlock()
		if err = lib.CheckWrite(ctx, local, hash, n); !errors.Is(err, want) {
			t.Fatalf("check: %v, want %v", err, want)
		}
	}
	check(ctx, old.Hash, 4, nil) // dedup at capacity
	check(ctx, hash, 6, resources.ErrQuotaExceeded)
	check(resources.WithReservation(ctx, "other"), hash, 6, resources.ErrReservationConflict)
	check(own, hash, 7, resources.ErrReservationConflict)
	check(own, hash, 6, nil) // failure before publishing
	assertQuota(t, lib, local, 10, 4, 6)
	// Simulate a crash after the backend rename but before committing a
	// reference or releasing the upload. The next worker must settle it.
	unlock, err := lib.Lock(ctx)
	if err != nil {
		t.Fatal(err)
	}
	path, _ := lib.Path(hash)
	err = lib.CheckWrite(own, local, hash, 6)
	if err == nil {
		err = os.MkdirAll(filepath.Dir(path), 0700)
	}
	if err == nil {
		err = os.WriteFile(path, data, 0600)
	}
	unlock()
	if err != nil {
		t.Fatal(err)
	}
	check(own, hash, 6, nil)
	check(own, old.Hash, 6, resources.ErrReservationConflict)
	assertQuota(t, lib, local, 10, 10, 0)
	for range 2 {
		if err := lib.Release(ctx, "upload"); err != nil {
			t.Fatal(err)
		}
	}
	check(own, hash, 6, resources.ErrReservationConflict)
	if err := lib.Reserve(ctx, stamp, "again", 1); !errors.Is(err, resources.ErrQuotaExceeded) {
		t.Fatal(err)
	}
	for _, remove := range []bool{false, true} {
		unlock, err := lib.Lock(ctx)
		if err != nil {
			t.Fatal(err)
		}
		err = lib.InvalidateQuotaLocked(ctx, local)
		if err == nil && remove {
			err = os.Remove(path)
		}
		unlock()
		if err != nil {
			t.Fatal(err)
		}
		err = lib.Reserve(ctx, stamp, "again", 6)
		if remove && err != nil || !remove && !errors.Is(err, resources.ErrQuotaExceeded) {
			t.Fatalf("remove=%t: %v", remove, err)
		}
	}
	assertQuota(t, lib, local, 10, 4, 6)
}

func TestQuotaInvalidAndOverflow(t *testing.T) {
	ctx := t.Context()
	lib := resources.Library{StateDir: t.TempDir()}
	stamp, _ := lib.Stamp(ctx)
	for _, n := range []int64{-1, 0} {
		if err := lib.SetQuota(ctx, resources.LocalBackend, n); !errors.Is(err, resources.ErrInvalidQuota) {
			t.Fatal(err)
		}
	}
	if err := lib.Reserve(ctx, stamp, "", 1); !errors.Is(err, resources.ErrReservationConflict) {
		t.Fatal(err)
	}
	if err := lib.Reserve(ctx, stamp, "invalid", -1); !errors.Is(err, resources.ErrReservationConflict) {
		t.Fatal(err)
	}
	if err := lib.Reserve(ctx, resources.Stamp{}, "stale", 1); !errors.Is(err, resources.ErrStorageChanged) {
		t.Fatal(err)
	}
	if err := lib.Reserve(ctx, stamp, "large", math.MaxInt64); err != nil {
		t.Fatal(err)
	}
	if err := lib.Reserve(ctx, stamp, "overflow", 1); !errors.Is(err, resources.ErrQuotaExceeded) {
		t.Fatal(err)
	}
	stopped, cancel := context.WithCancel(ctx)
	cancel()
	if err := lib.Release(stopped, "large"); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	assertQuota(t, lib, resources.LocalBackend, 0, 0, math.MaxInt64)
}

func TestQuotaDOFSIndependentLimitsAndInventory(t *testing.T) {
	f := newStorageFixture(t)
	ctx := t.Context()
	lib := f.Library
	old, _ := lib.Stamp(ctx)
	if err := lib.SetQuota(ctx, resources.LocalBackend, 20); err != nil {
		t.Fatal(err)
	}
	if err := lib.Reserve(ctx, old, "old", 5); err != nil {
		t.Fatal(err)
	}
	job := startMigration(t, f, f.Config.ID)
	if done, err := f.Store.ResourceControl().Cutover(ctx, job); err != nil || !done {
		t.Fatal(done, err)
	}
	stamp, err := lib.Stamp(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := lib.Reserve(ctx, old, "late", 1); !errors.Is(err, resources.ErrStorageChanged) {
		t.Fatal(err)
	}
	if err := lib.Reserve(ctx, stamp, "old", 5); !errors.Is(err, resources.ErrReservationConflict) {
		t.Fatal(err)
	}
	root, _ := dofs.ObjectRoot(stamp.BackendID)
	f.S3.PutUntracked(f.Config.Prefix+"/"+root+"checks/late", []byte("late"))
	assertQuota(t, lib, stamp.BackendID, 0, 4, 0)
	if err := lib.SetQuota(ctx, stamp.BackendID, 9); err != nil {
		t.Fatal(err)
	}
	requests := f.S3.Requests.Load()
	if err := lib.Reserve(ctx, stamp, "new", 5); err != nil {
		t.Fatal(err)
	}
	if err := lib.Reserve(ctx, stamp, "over", 1); !errors.Is(err, resources.ErrQuotaExceeded) {
		t.Fatal(err)
	}
	if requests != f.S3.Requests.Load() {
		t.Fatal("reservation repeated remote inventory")
	}
	if err := lib.SetQuota(ctx, stamp.BackendID, 8); !errors.Is(err, resources.ErrQuotaExceeded) {
		t.Fatal(err)
	}
	if err := lib.SetQuota(ctx, stamp.BackendID, 0); err != nil {
		t.Fatal(err)
	}
	if err := lib.Reserve(ctx, stamp, "over", 1); err != nil {
		t.Fatal(err)
	}
	assertQuota(t, lib, stamp.BackendID, 0, 4, 6)
	assertQuota(t, lib, resources.LocalBackend, 20, 0, 5)

	// The ready DOFS node settles the existing precharge, without a second
	// object-store enumeration. The unreferenced original remains charged.
	if err := lib.SetQuota(ctx, stamp.BackendID, 10); err != nil {
		t.Fatal(err)
	}
	own := resources.WithReservation(ctx, "new")
	hash := fmt.Sprintf("%x", sha256.Sum256([]byte("ready")))
	unlock, err := lib.Lock(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	if err := lib.CheckWrite(own, stamp.BackendID, hash, 5); err != nil {
		t.Fatal(err)
	}
	if _, _, err := lib.Put(own, strings.NewReader("ready")); err != nil {
		t.Fatal(err)
	}
	requests = f.S3.Requests.Load()
	q, err := lib.QuotaLocked(ctx, stamp.BackendID, false)
	if err != nil || q.Used != 9 || q.Reserved != 1 || requests != f.S3.Requests.Load() {
		t.Fatalf("published DOFS charge: %+v %v", q, err)
	}
	if err := lib.CheckWrite(ctx, stamp.BackendID, hash, 5); err != nil {
		t.Fatalf("dedup at capacity: %v", err)
	}
}
