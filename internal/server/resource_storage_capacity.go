package server

import (
	"context"
	"errors"
	"math"
	"net/http"

	"vista/internal/configstore"
	"vista/internal/resources"
)

type poolController interface {
	ResizePool(ctx context.Context, capacityBytes, emergencyBytes int64) error
	PoolSize() (capacityBytes, emergencyBytes int64, err error)
}

type resourceStorageCapacity struct {
	LimitBytes           int64 `json:"limitBytes"`
	UsedBytes            int64 `json:"usedBytes"`
	ReservedBytes        int64 `json:"reservedBytes"`
	AvailableBytes       int64 `json:"availableBytes"`
	EmergencyBytes       int64 `json:"emergencyBytes"`
	EmergencyTargetBytes int64 `json:"emergencyTargetBytes"`
	Configured           bool  `json:"configured"`
}

// Allow for the shared database journal plus each concurrent run's final
// events. This is separate safe-close space, never usable upload capacity.
func resourceEmergencyTarget(concurrentRuns int) int64 {
	return (16 + 8*int64(concurrentRuns)) << 20
}

func (a *App) storageCapacity(backendID string, q resources.QuotaSnapshot, pool poolController) *resourceStorageCapacity {
	c := &resourceStorageCapacity{
		LimitBytes: q.Capacity, UsedBytes: q.Used, ReservedBytes: q.Reserved,
		Configured:           backendID != resources.LocalBackend || q.Capacity > 0,
		EmergencyTargetBytes: resourceEmergencyTarget(a.memorySettings().ConcurrentRuns),
	}
	if q.Capacity > q.Used {
		c.AvailableBytes = max(0, q.Capacity-q.Used-q.Reserved)
	}
	if pool != nil {
		_, emergency, err := pool.PoolSize()
		if err != nil {
			return nil
		}
		c.EmergencyBytes = emergency
	}
	return c
}

var errStoragePoolUnavailable = errors.New("local storage pool is unavailable")
var errStoragePoolRestore = errors.New("could not restore the previous storage pool size")

func (a *App) configureStorageCapacity(w http.ResponseWriter, r *http.Request, input resourceStorageRequest, pool poolController) {
	if input.Revision == "" || input.CapacityBytes == nil || *input.CapacityBytes < 0 || input.Config != nil || input.PresetID != nil || input.MigrationID != "" {
		settingsHTTPError(w, errors.New("invalid storage capacity request"), http.StatusBadRequest)
		return
	}
	a.storageConfigMu.Lock()
	defer a.storageConfigMu.Unlock()
	err := a.changeStorageCapacity(r.Context(), input.Revision, *input.CapacityBytes, pool)
	switch {
	case err == nil:
		a.invalidateResourceStorage()
		a.updates.notify("storage")
		jsonOut(w, a.resourceStorageSnapshot())
	case errors.Is(err, resources.ErrInvalidQuota):
		settingsHTTPError(w, resources.ErrInvalidQuota, http.StatusBadRequest)
	case errors.Is(err, resources.ErrQuotaExceeded):
		settingsHTTPError(w, errors.New("storage capacity cannot be less than the used and reserved space"), http.StatusConflict)
	case errors.Is(err, configstore.ErrConflict), errors.Is(err, resources.ErrMigrationBusy):
		settingsHTTPError(w, err, http.StatusConflict)
	case errors.Is(err, errStoragePoolUnavailable):
		settingsHTTPError(w, errStoragePoolUnavailable, http.StatusServiceUnavailable)
	case errors.Is(err, errStoragePoolRestore):
		a.invalidateResourceStorage()
		a.updates.notify("storage")
		settingsHTTPError(w, errStoragePoolRestore, http.StatusInternalServerError)
	default:
		// Never expose filesystem paths or object service diagnostics.
		settingsHTTPError(w, errors.New("could not change storage capacity"), http.StatusInternalServerError)
	}
}

// Start and cutover take this same lock. Re-read the editor revision inside
// it; the request never chooses a backend or rewrites credentials.
func (a *App) changeStorageCapacity(ctx context.Context, revision string, capacity int64, pool poolController) error {
	lib := a.store.ResourceControl().Library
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
	target := resourceEmergencyTarget(a.memorySettings().ConcurrentRuns)
	if capacity <= 0 || capacity > math.MaxInt64-target {
		return resources.ErrInvalidQuota
	}
	if pool == nil {
		return errStoragePoolUnavailable
	}
	old, emergency, err := pool.PoolSize()
	if err != nil {
		return errStoragePoolUnavailable
	}
	attempted := false
	err = lib.SetQuotaLocked(ctx, resources.LocalBackend, capacity, func() error {
		attempted = true
		return pool.ResizePool(ctx, capacity, target)
	})
	if err != nil && attempted {
		// A resize may have changed the files even when the request was
		// cancelled or SQLite failed to commit. Compensate before unlocking.
		if actual, held, e := pool.PoolSize(); e != nil || actual != old || held != emergency {
			if e = pool.ResizePool(context.WithoutCancel(ctx), old, emergency); e != nil {
				return errStoragePoolRestore
			}
		}
	}
	return err
}
