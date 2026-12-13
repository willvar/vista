package server

import (
	"context"
	"errors"
	"math"
	"net/http"
	"time"

	"vista/internal/configstore"
	"vista/internal/resources"
)

// Limit is usable original storage. Reserved is upload precharges against
// that limit. The safe-close file is additional, never an upload precharge.
type resourceStorageCapacity struct {
	LimitBytes           int64 `json:"limitBytes"`
	UsedBytes            int64 `json:"usedBytes"`
	ReservedBytes        int64 `json:"reservedBytes"`
	AvailableBytes       int64 `json:"availableBytes"`
	EmergencyBytes       int64 `json:"emergencyBytes"`
	EmergencyTargetBytes int64 `json:"emergencyTargetBytes"`
	Configured           bool  `json:"configured"`
}

func (a *App) storageCapacity(backendID string, q resources.QuotaSnapshot, physical, held int64) *resourceStorageCapacity {
	if backendID == resources.LocalBackend && physical != q.Capacity {
		return nil
	}
	c := &resourceStorageCapacity{
		LimitBytes: q.Capacity, UsedBytes: q.Used, ReservedBytes: q.Reserved,
		Configured:           backendID != resources.LocalBackend || q.Capacity > 0,
		EmergencyBytes:       held,
		EmergencyTargetBytes: resourceEmergencyTarget(a.memorySettings().ConcurrentRuns),
	}
	if q.Capacity > q.Used {
		c.AvailableBytes = max(0, q.Capacity-q.Used-q.Reserved)
	}
	return c
}

var errStoragePoolUnavailable = errors.New("local storage pool is unavailable")

func (a *App) configureStorageCapacity(w http.ResponseWriter, r *http.Request, input resourceStorageRequest, lib resources.Library) {
	if input.Revision == "" || input.CapacityBytes == nil || *input.CapacityBytes < 0 || input.Config != nil || input.PresetID != nil || input.MigrationID != "" {
		settingsHTTPError(w, errors.New("invalid storage capacity request"), http.StatusBadRequest)
		return
	}
	a.storageConfigMu.Lock()
	err := a.changeStorageCapacity(r.Context(), input.Revision, *input.CapacityBytes, lib)
	a.storageConfigMu.Unlock()
	switch {
	case err == nil:
		a.invalidateResourceStorage()
		a.updates.notify("storage")
		jsonOut(w, a.resourceStorageSnapshot())
	case errors.Is(err, resources.ErrInvalidQuota):
		settingsHTTPError(w, resources.ErrInvalidQuota, http.StatusBadRequest)
	case errors.Is(err, errStoragePoolUnavailable):
		settingsHTTPError(w, errStoragePoolUnavailable, http.StatusServiceUnavailable)
	case errors.Is(err, errStorageEmergency):
		settingsHTTPError(w, errStorageEmergency, http.StatusInsufficientStorage)
	case errors.Is(err, resources.ErrQuotaExceeded), errors.Is(err, resources.ErrPoolFull):
		settingsHTTPError(w, errors.New("storage capacity cannot be less than the used and reserved space"), http.StatusConflict)
	case errors.Is(err, configstore.ErrConflict), errors.Is(err, resources.ErrMigrationBusy):
		settingsHTTPError(w, err, http.StatusConflict)
	default:
		// Never expose filesystem paths or object service diagnostics.
		settingsHTTPError(w, errors.New("could not change storage capacity"), http.StatusInternalServerError)
	}
}

// Start and cutover take this same lock. Re-read the editor revision inside
// it; the request never chooses a backend or rewrites credentials.
func (a *App) changeStorageCapacity(ctx context.Context, revision string, capacity int64, lib resources.Library) error {
	unlock, err := lib.Lock(ctx)
	if err != nil {
		return err
	}
	defer unlock()
	s, err := a.readStorageStateLocked(ctx)
	if err != nil {
		return err
	}
	if a.storageEditorRevision(s) != revision {
		return configstore.ErrConflict
	}
	if s.migration != nil && s.migration.Protected() {
		return resources.ErrMigrationBusy
	}
	if s.quotaErr != nil {
		return s.quotaErr
	}
	if s.current.BackendID != resources.LocalBackend {
		return lib.SetQuotaLocked(ctx, s.current.BackendID, capacity, nil)
	}
	if s.capacity == nil {
		return errStoragePoolUnavailable
	}
	target := s.capacity.EmergencyTargetBytes
	if capacity <= 0 || capacity >= math.MaxInt64-target {
		return resources.ErrInvalidQuota
	}
	g := a.storageGate()
	attempted := false
	err = lib.SetQuotaLocked(ctx, resources.LocalBackend, capacity, func() error {
		// Validate retained originals and reservations before touching files.
		// ReleaseEmergency is independent of publication; sample it again here.
		g.mu.Lock()
		defer g.mu.Unlock()
		old, held, err := lib.PoolSize()
		if err != nil || old != s.quota.Capacity {
			return errStoragePoolUnavailable
		}
		growth := max(0, capacity-old) + max(0, target-held)
		if growth > 0 && !g.canGrow(lib.StateDir, growth) {
			if capacity >= old {
				return errStorageEmergency
			}
			// Let the user shrink to recover space. Admission will replenish
			// once that shrink has physically freed enough blocks.
			target = held
		}
		attempted = true
		g.ready = false
		return lib.ResizePool(ctx, capacity, target)
	})
	if err == nil {
		// Only publish readiness once both commits have succeeded. A safe
		// close between them may already have spent the new reserve.
		g.mu.Lock()
		if lib.PoolFilesReady(capacity, s.capacity.EmergencyTargetBytes) {
			g.ready, g.capacity, g.retryAt = true, capacity, time.Time{}
		}
		g.mu.Unlock()
	} else if attempted {
		// The index rename may have committed even on cancellation or a
		// failed ledger write. Never try to undo a committed conversion or
		// grow a shrunk pool back. Repair once; startup uses the same rule.
		repair, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		actual, _, repairErr := lib.ReconcilePoolQuotaLocked(repair)
		if repairErr != nil || actual != s.quota.Capacity {
			a.invalidateResourceStorage()
			a.updates.notify("storage")
		}
		if repairErr != nil {
			return errors.Join(errStoragePoolUnavailable, err, repairErr)
		}
	}
	return err
}
