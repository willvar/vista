package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"vista/internal/resources"
	"vista/internal/store"
)

const transferChunkBytes = 1 << 20

var (
	errTransferConflict = errors.New("upload offset or content does not match")
	errTransferBusy     = errors.New("upload unavailable; try again later")
	errTransferInput    = errors.New("invalid upload")
)

type resourceTransfers struct {
	active   sync.Map // Only while handling a request; the filesystem owns idle uploads.
	writers  atomic.Int64
	capacity transferReservations
}

type transferStatus struct {
	ID         string `json:"id"`
	Offset     int64  `json:"offset"`
	Bytes      int64  `json:"bytes"`
	ChunkBytes int64  `json:"chunkBytes"`
}

type transfer struct {
	transferStatus
	Draft    bool
	Key      string
	Revision int64
	Name     string
	SHA256   string
	Stamp    resources.Stamp
	Prepared *resources.Ref  `json:",omitempty"`
	Result   json.RawMessage `json:",omitempty"`
}

func transferUUID(value string) bool {
	id, err := uuid.Parse(value)
	return err == nil && id.String() == value
}

// Completion retries wait for the first receipt. Competing writers never queue
// stale bytes, and maintenance skips active tokens.
func (t *resourceTransfers) lock(ctx context.Context, id string, wait bool) (func(), error) {
	done := make(chan struct{})
	for {
		other, busy := t.active.LoadOrStore(id, done)
		if !busy {
			return func() { t.active.Delete(id); close(done) }, nil
		}
		if !wait {
			return nil, errTransferConflict
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-other.(chan struct{}):
		}
	}
}

func (a *App) resourceTransfer(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	out, err := a.handleTransfer(w, r)
	var tooLarge *http.MaxBytesError
	switch {
	case err == nil:
		if out == nil {
			w.WriteHeader(http.StatusNoContent)
		} else {
			jsonOut(w, out)
		}
	case errors.Is(err, store.ErrNotFound):
		http.NotFound(w, r)
	case errors.Is(err, store.ErrDraftConflict), errors.Is(err, resources.ErrStorageChanged), errors.Is(err, store.ErrClosed), errors.Is(err, errTransferConflict):
		http.Error(w, err.Error(), http.StatusConflict)
	case errors.Is(err, errTransferInput), errors.Is(err, store.ErrDraftImage), errors.Is(err, io.ErrUnexpectedEOF):
		http.Error(w, "invalid attachment upload", http.StatusBadRequest)
	case errors.As(err, &tooLarge):
		http.Error(w, "upload chunk is too large", http.StatusRequestEntityTooLarge)
	case errors.Is(err, errTransferBusy):
		http.Error(w, err.Error(), http.StatusServiceUnavailable)
	case transferNoSpace(err):
		http.Error(w, "insufficient storage for attachment", http.StatusInsufficientStorage)
	default:
		http.Error(w, "could not transfer attachment", http.StatusInternalServerError)
	}
}

func (a *App) handleTransfer(w http.ResponseWriter, r *http.Request) (any, error) {
	ctx := r.Context()
	key := r.PathValue("draft")
	draft := key != ""
	if !draft {
		key = r.PathValue("session")
	}
	id := r.PathValue("upload")
	if !(draft && key == store.HomeDraft) && !transferUUID(key) || id != "" && !transferUUID(id) {
		return nil, store.ErrNotFound
	}
	complete := strings.HasSuffix(r.URL.Path, "/complete")
	if (id == "" || complete) != (r.Method == http.MethodPost) {
		return nil, store.ErrNotFound
	}
	if id == "" {
		return a.startTransfer(w, r, key, draft)
	}
	unlock, err := a.transfers.lock(ctx, id, r.Method != http.MethodPatch)
	if err != nil {
		return nil, err
	}
	defer unlock()
	dir := a.transferDir(id)
	t, err := a.loadTransfer(ctx, dir, id)
	if err != nil {
		return nil, err
	}
	if t.Key != key || t.Draft != draft {
		return nil, store.ErrNotFound
	}
	if r.Method == http.MethodDelete {
		return nil, a.removeTransfer(ctx, dir, id)
	}
	if len(t.Result) != 0 {
		// A lost completion response must not append a second reference or
		// advance the draft again. Never replay a deleted session's data.
		if key != store.HomeDraft {
			if _, err := a.store.Get(ctx, key); err != nil {
				return nil, err
			}
		}
		if complete {
			return t.Result, nil
		}
		if r.Method != http.MethodGet {
			return nil, errTransferConflict
		}
		return t.transferStatus, nil
	}
	if t.Prepared != nil && draft {
		d, err := a.store.Draft(ctx, key)
		if err != nil {
			return nil, err
		}
		// SQL committed but the process stopped before saving the receipt.
		if d.Revision == t.Revision+1 && len(d.Images) > 0 && d.Images[len(d.Images)-1] == *t.Prepared {
			if r.Method == http.MethodGet {
				return t.transferStatus, nil
			}
			if !complete {
				return nil, errTransferConflict
			}
			return a.finishTransfer(ctx, dir, t, d)
		}
	}
	if info, err := os.Lstat(filepath.Join(dir, "data")); err != nil || !info.Mode().IsRegular() || info.Size() < t.Offset {
		return nil, errTransferConflict
	}
	if err := a.checkTransferTarget(ctx, t); err != nil {
		return nil, err
	}
	switch r.Method {
	case http.MethodGet:
		return t.transferStatus, nil
	case http.MethodPatch:
		err := a.writeTransferChunk(w, r, dir, t)
		return t.transferStatus, err
	case http.MethodPost:
		return a.completeTransfer(ctx, dir, t)
	default:
		return nil, store.ErrNotFound
	}
}

func (a *App) checkTransferTarget(ctx context.Context, t *transfer) error {
	if t.Draft {
		if err := a.store.CheckDraftUpload(ctx, t.Key, t.Revision); err != nil {
			return err
		}
	} else {
		item, err := a.store.Get(ctx, t.Key)
		if err != nil {
			return err
		}
		if !item.Open {
			return store.ErrClosed
		}
		a.mu.Lock()
		ready := workerCanReceive(a.workers[t.Key])
		a.mu.Unlock()
		if !ready {
			return errTransferBusy
		}
	}
	stamp, err := a.store.ResourceControl().Current(ctx)
	if err != nil {
		return err
	}
	if t.Stamp != (resources.Stamp{}) && t.Stamp != stamp {
		return resources.ErrStorageChanged
	}
	t.Stamp = stamp
	return nil
}

func (a *App) startTransfer(w http.ResponseWriter, r *http.Request, key string, draft bool) (any, error) {
	var input struct {
		Name     string  `json:"name"`
		Bytes    *int64  `json:"bytes"`
		Revision *int64  `json:"revision"`
		SHA256   *string `json:"sha256"`
	}
	if decodeSettingsRequest(http.MaxBytesReader(w, r.Body, 8<<10), &input) != nil ||
		strings.TrimSpace(input.Name) == "" || len(input.Name) > 1024 || strings.ContainsAny(input.Name, "\r\n\x00") ||
		input.Bytes == nil || *input.Bytes < 0 || draft && input.Revision == nil || input.Revision != nil && *input.Revision < 0 ||
		input.SHA256 != nil && !resources.ValidHash(*input.SHA256) {
		return nil, errTransferInput
	}
	t := &transfer{Draft: draft, Key: key, Name: input.Name, transferStatus: transferStatus{ID: uuid.NewString(), Bytes: *input.Bytes, ChunkBytes: transferChunkBytes}}
	if draft {
		t.Revision = *input.Revision
	}
	if input.SHA256 != nil {
		t.SHA256 = *input.SHA256
	}
	ctx := r.Context()
	if err := a.checkTransferTarget(ctx, t); err != nil {
		return nil, err
	}
	if a.admitHeavy() != nil {
		return nil, errTransferBusy
	}
	unlock, err := a.transfers.lock(ctx, t.ID, false)
	if err != nil {
		return nil, err
	}
	defer unlock()
	return t.transferStatus, a.createTransfer(ctx, t)
}

func (a *App) writeTransferChunk(w http.ResponseWriter, r *http.Request, dir string, t *transfer) error {
	values := r.URL.Query()["offset"]
	if len(values) != 1 {
		return errTransferInput
	}
	offset, err := strconv.ParseInt(values[0], 10, 64)
	if err != nil || offset < 0 {
		return errTransferInput
	}
	if offset != t.Offset || offset == t.Bytes {
		return errTransferConflict
	}
	limit := min(t.Bytes-offset, int64(transferChunkBytes))
	if r.ContentLength > limit {
		return &http.MaxBytesError{Limit: limit}
	}
	// Only receiving and persisting a chunk consumes a device-wide writer.
	device := a
	if a.namedWorkspace {
		device = a.workspaces.device
	}
	writers := &device.transfers.writers
	active := writers.Add(1)
	defer writers.Add(-1)
	if active > int64(a.memorySettings().ConcurrentRuns) || a.admitHeavy() != nil {
		return errTransferBusy
	}
	controller := http.NewResponseController(w)
	if controller.SetReadDeadline(time.Now().Add(2*time.Minute)) == nil {
		defer controller.SetReadDeadline(time.Time{})
	}
	f, err := os.OpenFile(filepath.Join(dir, "data"), os.O_WRONLY, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	// A crash before the manifest rename can leave an unacknowledged tail.
	if err := f.Truncate(offset); err != nil {
		return err
	}
	n, err := io.Copy(io.NewOffsetWriter(f, offset), http.MaxBytesReader(w, r.Body, limit))
	if err == nil && (n == 0 || r.ContentLength > 0 && n != r.ContentLength) {
		err = errTransferInput
	}
	if err == nil {
		err = f.Sync()
	}
	if err != nil {
		_ = f.Truncate(offset)
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	t.Offset += n
	return t.save(dir)
}
