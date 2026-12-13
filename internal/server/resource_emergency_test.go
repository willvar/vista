package server

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"vista/internal/configstore"
	"vista/internal/resources"
	"vista/internal/sqliteconn"
	"vista/internal/store"
)

func resizePhysicalPool(t *testing.T, a *App, capacity, emergency int64) {
	t.Helper()
	lib := a.store.ResourceControl().Library
	unlock, err := lib.Lock(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	if err := lib.ResizePool(t.Context(), capacity, emergency); err != nil {
		t.Fatal(err)
	}
}

func reopenStorageProfile(t *testing.T, a *App) *App {
	t.Helper()
	if err := a.store.Close(); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(filepath.Join(a.dir, "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	return &App{ctx: t.Context(), dir: a.dir, configDir: a.configDir, store: st, memoryConfig: a.memorySettings()}
}

func TestStorageEmergencyRestartAndMissingPool(t *testing.T) {
	a := storageAppFixture(t)
	a.memoryConfig = defaultMemoryConfig
	a.memoryConfig.ConcurrentRuns = 1
	ctx := t.Context()
	lib := a.store.ResourceControl().Library
	stamp, err := lib.Stamp(ctx)
	if err != nil {
		t.Fatal(err)
	}
	unlock, err := lib.Lock(ctx)
	if err != nil {
		t.Fatal(err)
	}
	hash, _, err := lib.Put(ctx, strings.NewReader("kept"))
	unlock()
	if err != nil {
		t.Fatal(err)
	}
	if err := a.reconcileCapacity(ctx); err != nil || a.admitStorageWrite(ctx) != nil {
		t.Fatal("legacy admission", err)
	}
	for _, name := range []string{"resource-pool", "resource-quota.sqlite"} {
		if _, err := os.Stat(filepath.Join(a.dir, name)); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("startup changed legacy storage", name, err)
		}
	}
	if err := lib.Reserve(ctx, stamp, "pending", 5); err != nil {
		t.Fatal(err)
	}
	// Crash after conversion, before the first quota commit. The old
	// account and outstanding reservation must survive, including on ABA.
	for _, limit := range []int64{10, 20, 10} {
		_, old, _ := storageRequest(t, a, nil)
		resizePhysicalPool(t, a, limit, 24<<20)
		a = reopenStorageProfile(t, a)
		if err := a.reconcileCapacity(ctx); err != nil {
			t.Fatal(err)
		}
		_, now, _ := storageRequest(t, a, nil)
		if c := now.Capacity; c == nil || c.LimitBytes != limit || c.UsedBytes != 4 || c.ReservedBytes != 5 || c.EmergencyBytes != 24<<20 || c.AvailableBytes != limit-9 {
			t.Fatalf("recovery: %+v", c)
		}
		if err := a.changeStorageCapacity(ctx, old.Config.Revision, 15, lib); !errors.Is(err, configstore.ErrConflict) {
			t.Fatal("stale revision after reconciliation", err)
		}
		if got, err := lib.Stamp(ctx); err != nil || got != stamp {
			t.Fatal("changed backend identity", err)
		}
		if err := a.reconcileCapacity(ctx); err != nil || a.resourceStorageSnapshot().Config.Revision != now.Config.Revision {
			t.Fatal("non-idempotent recovery", err)
		}
	}
	if data, err := lib.ReadContext(ctx, resources.Ref{Hash: hash, Bytes: 4}); err != nil || string(data) != "kept" {
		t.Fatalf("original changed: %q %v", data, err)
	}
	if err := lib.ReleaseEmergency(ctx); err != nil {
		t.Fatal(err)
	}
	a = reopenStorageProfile(t, a)
	if err := a.reconcileCapacity(ctx); err != nil || !lib.PoolFilesReady(10, 24<<20) {
		t.Fatal("startup did not restore the reserve", err)
	}
	unlock, err = lib.Lock(ctx)
	if err != nil {
		t.Fatal(err)
	}
	err = lib.InvalidateQuotaLocked(ctx, resources.LocalBackend)
	unlock()
	if err != nil {
		t.Fatal(err)
	}
	pool := filepath.Join(a.dir, "resource-pool")
	if err := os.Rename(pool, pool+".detached"); err != nil {
		t.Fatal(err)
	}
	if err := a.admitStorageWrite(ctx); err == nil {
		t.Fatal("admitted after loss of pool")
	}
	a = reopenStorageProfile(t, a)
	if err := a.reconcileCapacity(ctx); !errors.Is(err, errStoragePoolUnavailable) {
		t.Fatal("missing configured pool treated as legacy", err)
	}
	_, missing, _ := storageRequest(t, a, nil)
	if missing.Capacity != nil || missing.Error == "" || a.admitStorageWrite(ctx) == nil {
		t.Fatal("missing pool reported as available")
	}
	if err := a.changeStorageCapacity(ctx, missing.Config.Revision, 15, lib); !errors.Is(err, errStoragePoolUnavailable) {
		t.Fatal("capacity edit accepted without data", err)
	}
	if err := os.Rename(pool+".detached", pool); err != nil {
		t.Fatal("missing pool replaced", err)
	}
	if err := a.reconcileCapacity(ctx); err != nil || a.admitStorageWrite(ctx) != nil {
		t.Fatal("restored pool", err)
	}
	if c := a.resourceStorageSnapshot().Capacity; c == nil || c.UsedBytes != 4 || c.ReservedBytes != 5 {
		t.Fatalf("missing pool settled ledger as empty: %+v", c)
	}
}

func TestStorageEmergencyQuotaCommitFailure(t *testing.T) {
	a := storageAppFixture(t)
	ctx := t.Context()
	lib := a.store.ResourceControl().Library
	_, initial, _ := storageRequest(t, a, nil)
	// Fail the actual SQLite capacity update (including its bounded repair),
	// not validation or the physical commit preceding it.
	db, err := sqliteconn.Open(filepath.Join(a.dir, "resource-quota.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.ExecContext(ctx, `CREATE TRIGGER reject_capacity BEFORE UPDATE OF capacity ON quota_accounts WHEN NEW.capacity != OLD.capacity BEGIN SELECT RAISE(ABORT, 'reject resize'); END`); err != nil {
		t.Fatal(err)
	}
	if err := a.changeStorageCapacity(ctx, initial.Config.Revision, 10, lib); !errors.Is(err, errStoragePoolUnavailable) {
		t.Fatal("ledger failure ignored", err)
	}
	if !lib.PoolFilesReady(10, 48<<20) || a.admitStorageWrite(ctx) == nil {
		t.Fatal("unreconciled physical commit did not block writes")
	}
	if _, err := db.ExecContext(ctx, `DROP TRIGGER reject_capacity`); err != nil {
		t.Fatal(err)
	}
	if err := a.reconcileCapacity(ctx); err != nil || a.admitStorageWrite(ctx) != nil {
		t.Fatal("repair failed", err)
	}
	if c := a.resourceStorageSnapshot().Capacity; c == nil || c.LimitBytes != 10 {
		t.Fatalf("ledger not repaired: %+v", c)
	}
}

func TestStorageEmergencyDepletionAndReplenishment(t *testing.T) {
	a := storageAppFixture(t)
	a.memoryConfig = defaultMemoryConfig
	a.memoryConfig.ConcurrentRuns = 1
	ctx := t.Context()
	lib := a.store.ResourceControl().Library
	resizePhysicalPool(t, a, 10, 24<<20)
	if err := a.reconcileCapacity(ctx); err != nil {
		t.Fatal(err)
	}
	stamp, err := lib.Stamp(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := lib.Reserve(ctx, stamp, "pending", 11); !errors.Is(err, resources.ErrQuotaExceeded) || !lib.PoolFilesReady(10, 24<<20) {
		t.Fatal("quota error spent emergency reserve", err)
	}
	_, before, _ := storageRequest(t, a, nil)
	// A failing publisher may still own Library.Lock. Safe close cannot
	// depend on this lock, ledger access or rewriting the pool index.
	unlock, err := lib.Lock(ctx)
	if err != nil {
		t.Fatal(err)
	}
	bounded, cancel := context.WithTimeout(ctx, 5*time.Second)
	err = a.releaseStorageEmergency(bounded)
	cancel()
	unlock()
	if err != nil {
		t.Fatal(err)
	}
	_, after, _ := storageRequest(t, a, nil)
	if c := after.Capacity; c == nil || c.EmergencyBytes != 0 || c.EmergencyTargetBytes != 24<<20 || c.AvailableBytes != 10 || after.Config.Revision != before.Config.Revision {
		t.Fatalf("depleted status: %+v", c)
	}
	g := a.storageGate()
	probes := 0
	g.freeBytes = func(string) (uint64, error) { probes++; return (40 << 20) - 1, nil }
	if err := a.admitStorageWrite(ctx); !errors.Is(err, errStorageEmergency) || probes != 0 {
		t.Fatal("debounce bypassed", err)
	}
	// Advance just the retry deadline, not wall-clock time.
	g.retryAt = time.Time{}
	var group sync.WaitGroup
	for range 12 {
		group.Go(func() {
			if err := a.admitStorageWrite(ctx); !errors.Is(err, errStorageEmergency) {
				t.Error("allowed writing the last bytes", err)
			}
		})
	}
	group.Wait()
	if _, held, err := lib.PoolSize(); probes != 1 || err != nil || held != 0 {
		t.Fatalf("repeated or unsafe replenishment: %d probes, %d held: %v", probes, held, err)
	}
	g.freeBytes = storageFreeBytes
	g.retryAt = time.Time{}
	if err := a.admitStorageWrite(ctx); err != nil || !lib.PoolFilesReady(10, 24<<20) {
		t.Fatal("admission did not replenish", err)
	}
	if err := a.releaseStorageEmergency(ctx); err != nil {
		t.Fatal(err)
	}
	if code, _, _ := storageRequest(t, a, resourceStorageRequest{Action: "clean"}); code != http.StatusAccepted {
		t.Fatal(code)
	}
	a.background.Wait()
	if err := a.admitStorageWrite(ctx); err != nil || !lib.PoolFilesReady(10, 24<<20) || g != a.storageGate() {
		t.Fatal("cleanup did not restore the gate", err)
	}
}

func TestStorageEmergencyDeviceLimitsReachNamedProfiles(t *testing.T) {
	device, named, legacy := storageAppFixture(t), storageAppFixture(t), storageAppFixture(t)
	device.memoryConfig = defaultMemoryConfig
	device.memoryConfig.ConcurrentRuns = 1
	device.workspaces = &workspaces{device: device, apps: map[string]*workspaceRuntime{
		"named": {appHandler: &appHandler{app: named}}, "legacy": {appHandler: &appHandler{app: legacy}},
	}}
	for _, app := range []*App{named, legacy} {
		app.namedWorkspace, app.workspaces = true, device.workspaces
	}
	for _, app := range []*App{device, named} {
		resizePhysicalPool(t, app, 10, 24<<20)
		if err := app.reconcileCapacity(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	put := func(runs string) {
		w := httptest.NewRecorder()
		named.memorySettingsHTTP(w, httptest.NewRequest(http.MethodPut, "/api/memory-config", strings.NewReader(`{"budgetMiB":1024,"workerMiB":768,"concurrentRuns":`+runs+`}`)))
		if w.Code != http.StatusOK {
			t.Fatal(w.Body.String())
		}
	}
	put("2")
	for _, app := range []*App{device, named} {
		if c := app.resourceStorageSnapshot().Capacity; c == nil || c.EmergencyTargetBytes != 32<<20 || c.EmergencyBytes != 32<<20 || c.AvailableBytes != 10 || app.updates.snapshot().Revisions["storage"] == 0 {
			t.Fatalf("profile not updated: %+v", c)
		}
	}
	if n, held, err := legacy.store.ResourceControl().Library.PoolSize(); err != nil || n != 0 || held != 0 {
		t.Fatal("implicit legacy allocation", n, held, err)
	}
	put("1")
	for _, app := range []*App{device, named} {
		if !app.store.ResourceControl().Library.PoolFilesReady(10, 24<<20) {
			t.Fatal("reserve not reduced")
		}
	}
	if _, exists, err := configstore.Read(named.configDir, configstore.Capacity); err != nil || exists {
		t.Fatal("device-wide setting copied to named profile", err)
	}
}
