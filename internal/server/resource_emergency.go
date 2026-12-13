package server

import (
	"context"
	"errors"
	"sync"
	"time"
)

// Safe close, not more upload capacity. Allow 16 MiB for the shared WAL,
// checkpoint and metadata (~4 typical 1000-page WALs at 4 KiB/page), plus
// 8 MiB per admitted run for final events, indexes and journal amplification.
// This is headroom for stopping work, not a bound on model output.
const storageHeadroom = 16 << 20

func resourceEmergencyTarget(concurrentRuns int) int64 {
	return storageHeadroom + int64(concurrentRuns)*(8<<20)
}

var errStorageEmergency = errors.New("free disk space to restore the storage safety reserve before writing")

// Publication lock (if needed) before mu. Never wait for publication, SQL
// or inventory under mu: releasing the reserve must work on a full disk.
type storageWriteGate struct {
	mu        sync.Mutex
	ready     bool
	capacity  int64
	retryAt   time.Time
	freeBytes func(string) (uint64, error)
}

func (a *App) storageGate() *storageWriteGate {
	a.storageMu.Lock()
	defer a.storageMu.Unlock()
	if a.storageStatus.gate == nil {
		a.storageStatus.gate = &storageWriteGate{freeBytes: storageFreeBytes}
	}
	return a.storageStatus.gate
}

func (g *storageWriteGate) canGrow(dir string, growth int64) bool {
	free, err := g.freeBytes(dir)
	// Leave working space even when the entire reserve has just been freed.
	return err == nil && free >= uint64(growth)+storageHeadroom
}

func (g *storageWriteGate) pause() {
	g.ready = false
	g.retryAt = time.Now().Add(2 * time.Second)
}

// Only for physical ENOSPC/SQLite FULL, never ErrQuotaExceeded or ErrPoolFull.
// The caller may retry a bounded close operation, not the rejected write.
func (a *App) releaseStorageEmergency(ctx context.Context) error {
	g := a.storageGate()
	g.mu.Lock()
	defer g.mu.Unlock()
	err := a.store.ResourceControl().Library.ReleaseEmergency(ctx)
	g.pause()
	a.updates.notify("storage")
	return err
}

// Call before taking Library.Lock or starting a transaction. Healthy writes
// don't open SQLite, scan originals or deserialize the pool index. On failure
// at most one caller attempts recovery per debounce window. No timer polls.
func (a *App) admitStorageWrite(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	g := a.storageGate()
	lib := a.store.ResourceControl().Library
	target := resourceEmergencyTarget(a.memorySettings().ConcurrentRuns)
	g.mu.Lock()
	if g.ready && lib.PoolFilesReady(g.capacity, target) {
		g.mu.Unlock()
		return nil
	}
	if time.Now().Before(g.retryAt) {
		g.mu.Unlock()
		return errStorageEmergency
	}
	g.pause()
	g.mu.Unlock()
	if err := a.reconcileCapacity(ctx); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		// A failed top-up isn't a write to retry from the reserve. Do
		// not expose a path or pass ENOSPC back to a safe-close handler.
		if errors.Is(err, errStoragePoolUnavailable) {
			return errStoragePoolUnavailable
		}
		return errStorageEmergency
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.ready {
		return errStorageEmergency
	}
	a.updates.notify("storage")
	return nil
}

// Startup, successful cleanup and concurrency changes bypass the debounce.
// Reconcile the local pool even while a remote backend is active. Lack of
// replenishment space keeps admissions closed, not reads or cleanup.
func (a *App) reconcileCapacity(ctx context.Context) error {
	lib := a.store.ResourceControl().Library
	unlock, err := lib.Lock(ctx)
	if err != nil {
		return err
	}
	defer unlock()
	g := a.storageGate()
	g.mu.Lock()
	before := g.retryAt
	g.mu.Unlock()
	capacity, held, err := lib.ReconcilePoolQuotaLocked(ctx)
	g.mu.Lock()
	defer g.mu.Unlock()
	if err != nil {
		g.pause()
		return errors.Join(errStoragePoolUnavailable, err)
	}
	if before != g.retryAt { // A concurrent safe close takes precedence.
		return nil
	}
	target := resourceEmergencyTarget(a.memorySettings().ConcurrentRuns)
	if capacity == 0 && !before.IsZero() && !g.canGrow(lib.StateDir, 0) {
		// Legacy profiles get no automatic allocation. After a physical
		// failure require working space before admitting new writes.
		g.pause()
		return nil
	}
	if capacity > 0 && held != target {
		if held < target && !g.canGrow(lib.StateDir, target-held) {
			g.pause()
			return nil
		}
		if err := lib.ResizePool(ctx, capacity, target); err != nil {
			g.pause()
			return err
		}
	}
	g.ready, g.capacity, g.retryAt = true, capacity, time.Time{}
	return nil
}
