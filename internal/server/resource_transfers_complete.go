package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"

	"vista/internal/resources"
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
		return resources.Ref{}, errTransferConflict
	}
	_, err := f.Seek(0, io.SeekStart)
	return resources.Ref{Hash: hash, Name: t.Name, Bytes: size, MediaType: resources.DetectMediaType(prefix), ReferenceOnly: true}, err
}

func (a *App) completeTransfer(ctx context.Context, dir string, t *transfer) (any, error) {
	if t.Offset != t.Bytes {
		return nil, errTransferConflict
	}
	if a.admitHeavy() != nil {
		return nil, errTransferBusy
	}
	f, err := os.Open(filepath.Join(dir, "data"))
	if err != nil {
		return nil, err
	}
	ref, err := t.verify(ctx, f)
	if err != nil {
		f.Close()
		return nil, err
	}
	result, err := a.publishAndAttach(ctx, dir, t, f, ref)
	f.Close()
	if err != nil {
		return nil, err
	}
	if t.Draft {
		a.updates.notify("drafts")
	}
	a.invalidateResourceStorage()
	return a.finishTransfer(ctx, dir, t, result)
}

func (a *App) publishAndAttach(ctx context.Context, dir string, t *transfer, f *os.File, ref resources.Ref) (any, error) {
	if !t.Draft {
		defer a.lockSessionMutation(t.Key)()
	}
	ctx = withTransferReservation(ctx, t.ID)
	library := resources.Library{StateDir: a.dir}
	unlock, err := library.Lock(ctx)
	if err != nil {
		return nil, err
	}
	defer unlock()
	if err := a.checkTransferTarget(ctx, t); err != nil {
		return nil, err
	}
	if err := publishTransfer(ctx, library, t.Stamp, f, ref); err != nil {
		return nil, err
	}
	if t.Draft {
		t.Prepared = &ref
		if err := t.save(dir); err != nil {
			return nil, err
		}
		return a.store.AttachDraftResource(ctx, t.Key, t.Revision, ref, t.Stamp)
	}
	return ref, a.store.AttachResource(ctx, t.Key, ref, nil, t.Stamp)
}

func (a *App) finishTransfer(ctx context.Context, dir string, t *transfer, result any) (any, error) {
	data, err := json.Marshal(result)
	if err != nil {
		return nil, err
	}
	t.Result = data
	if err := t.save(dir); err != nil {
		return nil, err
	}
	// The receipt is durable. A failed release is retried by the sweep.
	_ = a.releaseTransfer(ctx, dir, t.ID)
	return t.Result, nil
}
