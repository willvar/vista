package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"

	"vista/internal/resources"
	"vista/internal/store"
)

// Compute identity from the durable bytes, not a browser MIME type or hash.
// Do the full-file pass before taking the shared library or session lock.
func (t *transfer) verify(ctx context.Context, f *os.File) (resources.Ref, error) {
	sum := sha256.New()
	var size int64
	buf := make([]byte, 64<<10)
	var prefix []byte
	for {
		if err := ctx.Err(); err != nil {
			return resources.Ref{}, err
		}
		n, err := f.Read(buf)
		if len(prefix) < 512 {
			prefix = append(prefix, buf[:min(n, 512-len(prefix))]...)
		}
		sum.Write(buf[:n])
		size += int64(n)
		if err == io.EOF {
			break
		}
		if err != nil {
			return resources.Ref{}, err
		}
	}
	hash := hex.EncodeToString(sum.Sum(nil))
	if size != t.Bytes || t.SHA256 != "" && hash != t.SHA256 || t.Prepared != nil && hash != t.Prepared.Hash {
		return resources.Ref{}, errTransferDigest
	}
	_, err := f.Seek(0, io.SeekStart)
	return resources.Ref{Hash: hash, Name: t.Name, Bytes: size, MediaType: resources.DetectMediaType(prefix), ReferenceOnly: true}, err
}

func (t *transfer) verifyPool(ctx context.Context, lib resources.Library) (resources.Ref, error) {
	sum, err := t.poolDigest()
	if err != nil {
		return resources.Ref{}, err
	}
	hash := hex.EncodeToString(sum.Sum(nil))
	if t.SHA256 != "" && hash != t.SHA256 || t.Prepared != nil && t.Prepared.Hash != hash {
		return resources.Ref{}, errTransferDigest
	}
	t.verified, err = lib.VerifyPoolUpload(ctx, t.ID, t.Bytes, hash)
	if errors.Is(err, os.ErrNotExist) && t.Prepared != nil {
		// A completed swap removed our hold. PublishPoolUpload will verify
		// the immutable original again before attaching it.
		return *t.Prepared, nil
	}
	return resources.Ref{Hash: hash, Bytes: t.Bytes, MediaType: t.verified.MediaType, Name: t.Name, ReferenceOnly: true}, err
}

func (a *App) completeTransfer(ctx context.Context, dir string, t *transfer) (any, error) {
	if t.Offset != t.Bytes {
		return nil, errTransferConflict
	}
	if err := a.admitStorageWrite(ctx); err != nil {
		return nil, err
	}
	if a.admitHeavy() != nil {
		return nil, errTransferBusy
	}
	var f *os.File
	var ref resources.Ref
	var err error
	if t.Pooled {
		ref, err = t.verifyPool(ctx, a.store.ResourceControl().Library)
	} else {
		f, err = os.Open(filepath.Join(dir, "data"))
		if err != nil {
			return nil, err
		}
		ref, err = t.verify(ctx, f)
	}
	var result any
	if err == nil {
		result, err = a.publishAndAttach(ctx, dir, t, f, ref)
	}
	if f != nil {
		f.Close()
	}
	if err != nil {
		return nil, err
	}
	if t.Draft {
		a.updates.notify("drafts")
	}
	a.invalidateResourceStorage()
	return result, a.finishTransfer(ctx, dir, t)
}

func (a *App) publishAndAttach(ctx context.Context, dir string, t *transfer, f *os.File, ref resources.Ref) (any, error) {
	if !t.Draft {
		defer a.lockSessionMutation(t.Key)()
	}
	ctx = resources.WithReservation(ctx, t.ID)
	library := a.store.ResourceControl().Library
	unlock, err := library.Lock(ctx)
	if err != nil {
		return nil, err
	}
	defer unlock()
	if err := a.checkTransferTarget(ctx, t); err != nil {
		return nil, err
	}
	// Persist identity before any swap. Crashes on either side of publication
	// can be retried without relying on a second copy of the upload.
	if t.Prepared == nil {
		t.Prepared = &ref
		if err := t.save(dir); err != nil {
			return nil, err
		}
	}
	if t.Pooled {
		if err := library.PublishPoolUpload(ctx, t.Stamp, t.ID, ref, t.verified); err != nil {
			return nil, err
		}
	} else {
		backend, err := library.OpenBackend(ctx, t.Stamp.BackendID)
		if err != nil {
			return nil, err
		}
		defer backend.Close()
		if err := backend.PutFile(ctx, f, ref.Hash, ref.Bytes); err != nil {
			if t.Stamp.BackendID != resources.LocalBackend {
				a.wakeStorageReclaim()
			}
			return nil, err
		}
	}
	if t.Draft {
		return a.store.AttachDraftResource(ctx, t.Key, t.Revision, ref, t.Stamp)
	}
	return ref, a.store.AttachResource(ctx, t.Key, ref, nil, t.Stamp)
}

// Keep no draft text, paths, quote, or other attachments in the receipt.
// A retry returns the authoritative draft, never an older editor snapshot.
func (a *App) finishTransfer(ctx context.Context, dir string, t *transfer) error {
	t.Done, t.Digest = true, nil
	err := t.save(dir)
	if a.storagePressure(ctx, err) {
		err = t.save(dir)
	}
	if err != nil {
		return err
	}
	// The receipt is durable. A failed release is retried by the sweep.
	_ = a.releaseTransfer(ctx, dir, t.ID)
	return nil
}

func (a *App) replayTransfer(ctx context.Context, t *transfer, method string) (any, error) {
	if t.Draft && method == http.MethodPost {
		return a.store.Draft(ctx, t.Key)
	}
	if t.Key != store.HomeDraft {
		if _, err := a.store.Get(ctx, t.Key); err != nil {
			return nil, err
		}
	}
	switch method {
	case http.MethodPost:
		return *t.Prepared, nil
	case http.MethodGet:
		return t.transferStatus, nil
	default:
		return nil, errTransferConflict
	}
}

// Reconcile the interval between the SQL commit and the receipt. Only the
// precise successor revision and reference can stand in for a missing ACK.
func (a *App) recoverDraftTransfer(ctx context.Context, dir string, t *transfer) (store.Draft, bool, error) {
	d, err := a.store.Draft(ctx, t.Key)
	if err != nil || d.Revision != t.Revision+1 || len(d.Images) == 0 || d.Images[len(d.Images)-1] != *t.Prepared {
		return d, false, err
	}
	return d, true, a.finishTransfer(ctx, dir, t)
}
