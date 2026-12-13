package server

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/google/uuid"
	"vista/internal/resources"
)

// The same limit covers legacy requests and the resumable protocol across
// workspaces. Idle reservations never tie up live writers or execution slots.
func (a *App) acquireStorageWriter() (func(), error) {
	device := a
	if a.namedWorkspace {
		device = a.workspaces.device
	}
	writers := &device.transfers.writers
	active := writers.Add(1)
	if active > int64(a.memorySettings().ConcurrentRuns) {
		writers.Add(-1)
		return nil, errTransferBusy
	}
	return func() { writers.Add(-1) }, nil
}

// A raw upload has no resumable receipt. Keep its precharge only for the
// lifetime of the request and clear interrupted raw holds during startup.
func (a *App) reserveRawUpload(w http.ResponseWriter, r *http.Request, attachment bool) (string, func(), bool) {
	maxBytes := int64(resources.MaxImageBytes)
	if attachment {
		maxBytes = resources.MaxAttachmentBytes
	}
	size := r.ContentLength
	if size > maxBytes {
		http.Error(w, "upload exceeds its input limit", http.StatusRequestEntityTooLarge)
		return "", nil, false
	}
	if err := a.admitStorageWrite(r.Context()); err != nil {
		writeStorageError(w, err)
		return "", nil, false
	}
	done, err := a.acquireStorageWriter()
	if err != nil {
		http.Error(w, err.Error(), http.StatusServiceUnavailable)
		return "", nil, false
	}
	l := a.store.ResourceControl().Library
	stamp, err := l.Stamp(r.Context())
	if err == nil && size < 0 {
		// The direct-image API also accepts chunked bodies. With finite capacity
		// the caller must supply the actual size or use the resumable endpoint.
		var capacity int64
		capacity, _, _, err = l.Quota(r.Context(), stamp.BackendID)
		if err == nil && capacity > 0 {
			done()
			http.Error(w, "set Content-Length or use resumable uploads", http.StatusLengthRequired)
			return "", nil, false
		}
	}
	id := ""
	if err == nil && size >= 0 {
		id = "raw-" + uuid.NewString()
		err = l.Reserve(r.Context(), stamp, id, size)
	}
	if err != nil {
		done()
		a.storagePressure(r.Context(), err)
		writeStorageError(w, err)
		return "", nil, false
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
	if id != "" {
		a.updates.notify("storage")
	}
	return id, func() {
		defer done()
		if id != "" {
			ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 10*time.Second)
			defer cancel()
			if e := l.Release(ctx, id); a.storagePressure(ctx, e) {
				_ = l.Release(ctx, id)
			}
		}
		a.invalidateResourceStorage()
		a.updates.notify("storage")
	}, true
}

func capacityError(err error) bool {
	return errors.Is(err, errStorageEmergency) || errors.Is(err, resources.ErrQuotaExceeded) || errors.Is(err, resources.ErrPoolFull) || transferNoSpace(err)
}

// Reclaim the extra safe-close reserve only after a physical failure. Logical
// quota refusals do not consume the reserve. Never replay the request body.
func (a *App) storagePressure(ctx context.Context, err error) bool {
	if !transferNoSpace(err) {
		return false
	}
	closeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	return a.releaseStorageEmergency(closeCtx) == nil
}

func writeStorageError(w http.ResponseWriter, err error) {
	switch {
	case capacityError(err):
		http.Error(w, "insufficient storage for attachment", http.StatusInsufficientStorage)
	case errors.Is(err, resources.ErrStorageChanged), errors.Is(err, resources.ErrReservationConflict):
		http.Error(w, "storage changed; start the upload again", http.StatusConflict)
	default:
		http.Error(w, "storage is temporarily unavailable", http.StatusServiceUnavailable)
	}
}
