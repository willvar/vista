package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding"
	"errors"
	"hash"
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
	errTransferDigest   = errors.New("upload content does not match")
	errTransferConflict = errors.New("upload offset or content does not match")
	errTransferBusy     = errors.New("upload unavailable; try again later")
	errTransferInput    = errors.New("invalid upload")
)

type resourceTransfers struct {
	active  sync.Map // Only while handling a request; the filesystem owns idle uploads.
	writers atomic.Int64
}

type transferStatus struct {
	ID         string `json:"id"`
	Offset     int64  `json:"offset"`
	Bytes      int64  `json:"bytes"`
	ChunkBytes int64  `json:"chunkBytes"`
}

type transfer struct {
	transferStatus
	verified resources.VerifiedPoolUpload // request-local; never trust an on-disk proof
	Draft    bool
	Key      string
	Revision int64
	Name     string
	SHA256   string
	Stamp    resources.Stamp
	Prepared *resources.Ref `json:",omitempty"`
	Pooled   bool           `json:",omitempty"`
	Digest   []byte         `json:",omitempty"`
	Done     bool           `json:",omitempty"`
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
	if err != nil {
		a.storagePressure(r.Context(), err)
	}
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
	case errors.Is(err, resources.ErrReservationConflict), errors.Is(err, store.ErrDraftConflict), errors.Is(err, resources.ErrStorageChanged), errors.Is(err, store.ErrClosed), errors.Is(err, errTransferConflict), errors.Is(err, errTransferDigest):
		http.Error(w, err.Error(), http.StatusConflict)
	case errors.Is(err, errTransferInput), errors.Is(err, store.ErrDraftImage), errors.Is(err, io.ErrUnexpectedEOF):
		http.Error(w, "invalid attachment upload", http.StatusBadRequest)
	case errors.As(err, &tooLarge):
		http.Error(w, "upload chunk is too large", http.StatusRequestEntityTooLarge)
	case errors.Is(err, errTransferBusy):
		http.Error(w, err.Error(), http.StatusServiceUnavailable)
	case capacityError(err):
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
		if err := a.admitStorageWrite(ctx); err != nil {
			return nil, err
		}
		return a.startTransfer(w, r, key, draft)
	}
	unlock, err := a.transfers.lock(ctx, id, r.Method != http.MethodPatch)
	if err != nil {
		return nil, err
	}
	defer unlock()
	// Admission above is per-token, not a storage lock. Never hold a file,
	// writer or publication lock while receiving a network frame. Check the
	// authoritative offset under the cross-process lock *after* that read.
	var offset int64
	var chunk []byte
	if r.Method == http.MethodPatch || complete {
		done, err := a.acquireStorageWriter()
		if err != nil {
			return nil, err
		}
		defer done()
	}
	if r.Method == http.MethodPatch {
		if err := a.admitStorageWrite(ctx); err != nil {
			return nil, err
		}
		if a.admitHeavy() != nil {
			return nil, errTransferBusy
		}
		offset, chunk, err = readTransferChunk(w, r)
		if err != nil {
			return nil, err
		}
	}
	release, err := a.store.ResourceControl().Library.LockUpload(ctx, id)
	if err != nil {
		return nil, err
	}
	defer release()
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
	if t.Done {
		return a.replayTransfer(ctx, t, r.Method)
	}
	if t.Prepared != nil && draft {
		if d, ok, err := a.recoverDraftTransfer(ctx, dir, t); err != nil {
			return nil, err
		} else if ok {
			if complete {
				return d, nil
			}
			return a.replayTransfer(ctx, t, r.Method)
		}
	}
	if !t.Pooled {
		if info, err := os.Lstat(filepath.Join(dir, "data")); err != nil || !info.Mode().IsRegular() || info.Size() < t.Offset {
			return nil, errTransferConflict
		}
	}
	var result any
	if err = a.checkTransferTarget(ctx, t); err == nil {
		switch r.Method {
		case http.MethodGet:
			return t.transferStatus, nil
		case http.MethodPatch:
			err = a.writeTransferChunk(ctx, dir, t, offset, chunk)
			result = t.transferStatus
		case http.MethodPost:
			result, err = a.completeTransfer(ctx, dir, t)
		default:
			return nil, store.ErrNotFound
		}
	}
	// A failed revision/stamp CAS cannot become valid again. Transient
	// errors, closed sessions and offset races retain the acknowledged data.
	if terminalTransferError(err) {
		_ = a.removeTransfer(ctx, dir, id)
	}
	return result, err
}

func terminalTransferError(err error) bool {
	return errors.Is(err, store.ErrDraftConflict) || errors.Is(err, store.ErrNotFound) ||
		errors.Is(err, resources.ErrStorageChanged) || errors.Is(err, errTransferDigest)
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
		input.Bytes == nil || *input.Bytes < 0 || *input.Bytes > resources.MaxAttachmentBytes ||
		draft && input.Revision == nil || input.Revision != nil && *input.Revision < 0 ||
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
	if err := a.createTransfer(ctx, t); err != nil {
		return nil, err
	}
	a.updates.notify("storage")
	return t.transferStatus, nil
}

func readTransferChunk(w http.ResponseWriter, r *http.Request) (int64, []byte, error) {
	values := r.URL.Query()["offset"]
	if len(values) != 1 {
		return 0, nil, errTransferInput
	}
	offset, err := strconv.ParseInt(values[0], 10, 64)
	if err != nil || offset < 0 || offset > resources.MaxAttachmentBytes {
		return 0, nil, errTransferInput
	}
	if r.ContentLength > transferChunkBytes {
		return 0, nil, &http.MaxBytesError{Limit: transferChunkBytes}
	}
	controller := http.NewResponseController(w)
	if controller.SetReadDeadline(time.Now().Add(2*time.Minute)) == nil {
		defer controller.SetReadDeadline(time.Time{})
	}
	var buf bytes.Buffer
	if r.ContentLength > 0 {
		buf.Grow(int(r.ContentLength) + bytes.MinRead)
	}
	_, err = buf.ReadFrom(http.MaxBytesReader(w, r.Body, transferChunkBytes))
	chunk := buf.Bytes()
	if err == nil && (len(chunk) == 0 || r.ContentLength > 0 && int64(len(chunk)) != r.ContentLength) {
		err = errTransferInput
	}
	return offset, chunk, err
}

// Go's SHA-256 digest supports saving and resuming a partial block. Bind it to
// the same manifest commit as the offset, never to data beyond the last ACK.
func (t *transfer) poolDigest() (hash.Hash, error) {
	sum := sha256.New()
	if t.Offset != 0 {
		if err := sum.(encoding.BinaryUnmarshaler).UnmarshalBinary(t.Digest); err != nil {
			return nil, errTransferConflict
		}
	}
	return sum, nil
}

func (a *App) writeTransferChunk(ctx context.Context, dir string, t *transfer, offset int64, chunk []byte) error {
	if offset != t.Offset || offset == t.Bytes {
		return errTransferConflict
	}
	if int64(len(chunk)) > t.Bytes-offset {
		return &http.MaxBytesError{Limit: t.Bytes - offset}
	}
	if t.Pooled {
		sum, err := t.poolDigest()
		if err != nil {
			return err
		}
		sum.Write(chunk)
		t.Digest, err = sum.(encoding.BinaryMarshaler).MarshalBinary()
		if err != nil {
			return err
		}
		if err = a.store.ResourceControl().Library.WritePoolChunk(ctx, t.ID, t.Bytes, offset, chunk); err != nil {
			return err
		}
	} else {
		f, err := os.OpenFile(filepath.Join(dir, "data"), os.O_WRONLY, 0)
		if err != nil {
			return err
		}
		// A crash before manifest replacement can leave an unacknowledged tail.
		if err = f.Truncate(offset); err == nil {
			_, err = f.WriteAt(chunk, offset)
		}
		if err == nil {
			err = f.Sync()
		}
		if err = errors.Join(err, f.Close()); err != nil {
			return err
		}
	}
	t.Offset += int64(len(chunk))
	// Only retry the bounded checkpoint after the data itself is durable.
	if err := t.save(dir); a.storagePressure(ctx, err) {
		return t.save(dir)
	} else {
		return err
	}
}
