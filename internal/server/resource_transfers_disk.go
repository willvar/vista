package server

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"time"

	"vista/internal/resources"
	"vista/internal/store"
)

const transferLifetime = 24 * time.Hour

func (a *App) transferDir(id string) string {
	return filepath.Join(a.dir, "resource-transfers", id)
}

func privateTransferDir(dir string) bool {
	info, err := os.Lstat(dir)
	return err == nil && info.IsDir() && (runtime.GOOS == "windows" || info.Mode().Perm()&0077 == 0)
}

func syncTransferDir(dir string) error {
	if runtime.GOOS == "windows" {
		return nil
	}
	f, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

// The atomic manifest, not the length of the data file, is the commit point
// for a chunk. Never advance it until the data has reached stable storage.
func (t *transfer) save(dir string) error {
	f, err := os.CreateTemp(dir, "pending-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(t)
	if err == nil {
		err = f.Sync()
	}
	if err := errors.Join(err, f.Close()); err != nil {
		return err
	}
	if err := os.Rename(f.Name(), filepath.Join(dir, "manifest")); err != nil {
		return err
	}
	return syncTransferDir(dir)
}

func (a *App) createTransfer(ctx context.Context, t *transfer) (err error) {
	library := a.store.ResourceControl().Library
	unlock, err := library.LockUpload(ctx, t.ID)
	if err != nil {
		return err
	}
	defer unlock()
	dir := a.transferDir(t.ID)
	root := filepath.Dir(dir)
	if err := os.MkdirAll(root, 0700); err != nil {
		return err
	}
	if !privateTransferDir(root) {
		return os.ErrPermission
	}
	if err := os.Mkdir(dir, 0700); err != nil {
		return err
	}
	defer func() {
		if err != nil {
			_ = a.removeTransfer(context.WithoutCancel(ctx), dir, t.ID)
		}
	}()
	// A crash after reserving but before the manifest commit must leave a
	// discoverable token for startup cleanup.
	if err := syncTransferDir(root); err != nil {
		return err
	}
	if err := syncTransferDir(a.dir); err != nil {
		return err
	}
	if err = library.Reserve(ctx, t.Stamp, t.ID, t.Bytes); err != nil {
		return err
	}
	if t.Stamp.BackendID == resources.LocalBackend {
		t.Pooled, err = library.HoldPoolUpload(ctx, t.ID, t.Bytes)
		if err != nil {
			return err
		}
	}
	// Pooled uploads need only a zero-byte marker so the sweep can tell
	// which receipts still have an unsettled reservation without opening SQL.
	name := "data"
	if t.Pooled {
		name = "held"
	}
	f, err := os.OpenFile(filepath.Join(dir, name), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	if err := errors.Join(f.Sync(), f.Close()); err != nil {
		return err
	}
	return t.save(dir)
}

func (a *App) loadTransfer(ctx context.Context, dir, id string) (*transfer, error) {
	if !privateTransferDir(filepath.Dir(dir)) || !privateTransferDir(dir) {
		return nil, store.ErrNotFound
	}
	manifest := filepath.Join(dir, "manifest")
	info, err := os.Lstat(manifest)
	if err != nil || !info.Mode().IsRegular() {
		return nil, store.ErrNotFound
	}
	if time.Since(info.ModTime()) >= transferLifetime {
		_ = a.removeTransfer(ctx, dir, id)
		return nil, store.ErrNotFound
	}
	data, err := os.ReadFile(manifest)
	if err != nil {
		return nil, err
	}
	var t transfer
	if err := json.Unmarshal(data, &t); err != nil || t.ID != id || t.Offset < 0 || t.Offset > t.Bytes || t.Bytes > resources.MaxAttachmentBytes ||
		t.Stamp == (resources.Stamp{}) || t.Pooled && t.Stamp.BackendID != resources.LocalBackend || t.Done && t.Prepared == nil ||
		t.Prepared != nil && (t.Offset != t.Bytes || t.Prepared.Bytes != t.Bytes || !resources.ValidAttachmentRef(*t.Prepared)) {
		return nil, errTransferConflict
	}
	return &t, nil
}

func (a *App) releaseTransfer(ctx context.Context, dir, id string) error {
	library := a.store.ResourceControl().Library
	// An interrupted create may have neither manifest nor marker. The ID
	// alone identifies both reservations. Free physical space first.
	if _, err := os.Lstat(filepath.Join(dir, "data")); errors.Is(err, os.ErrNotExist) {
		if err := library.DiscardPoolUpload(ctx, id); err != nil {
			return err
		}
	} else if err != nil {
		return err
	}
	err := library.Release(ctx, id)
	if a.storagePressure(ctx, err) {
		err = library.Release(ctx, id)
	}
	if err != nil {
		return err
	}
	a.updates.notify("storage")
	for _, name := range []string{"data", "held"} {
		if err := os.Remove(filepath.Join(dir, name)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

func (a *App) removeTransfer(ctx context.Context, dir, id string) error {
	if err := os.Remove(filepath.Join(dir, "manifest")); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := syncTransferDir(dir); err != nil {
		return err
	}
	if err := a.releaseTransfer(ctx, dir, id); err != nil {
		return err
	}
	return os.RemoveAll(dir)
}

func (a *App) cleanResourceTransfers() {
	tick := time.NewTicker(time.Hour)
	defer tick.Stop()
	for {
		a.sweepTransfers(a.ctx, time.Now())
		select {
		case <-a.ctx.Done():
			return
		case <-tick.C:
		}
	}
}

func (a *App) sweepTransfers(ctx context.Context, now time.Time) {
	if !privateTransferDir(a.transferDir("")) {
		return
	}
	root, err := os.Open(a.transferDir(""))
	if err != nil {
		return
	}
	defer root.Close()
	for ctx.Err() == nil {
		entries, err := root.ReadDir(64)
		for _, entry := range entries {
			id := entry.Name()
			if !entry.IsDir() || !transferUUID(id) {
				continue
			}
			unlock, err := a.transfers.lock(ctx, id, false)
			if err != nil {
				continue
			}
			a.sweepTransfer(ctx, id, now)
			unlock()
		}
		if err != nil {
			return
		}
	}
}

func (a *App) sweepTransfer(ctx context.Context, id string, now time.Time) {
	unlock, err := a.store.ResourceControl().Library.LockUpload(ctx, id)
	if err != nil {
		return
	}
	defer unlock()
	dir := a.transferDir(id)
	if !privateTransferDir(dir) {
		return
	}
	info, err := os.Lstat(filepath.Join(dir, "manifest"))
	if errors.Is(err, os.ErrNotExist) || err == nil && now.Sub(info.ModTime()) >= transferLifetime {
		_ = a.removeTransfer(ctx, dir, id)
		return
	}
	for _, name := range []string{"data", "held"} {
		if _, err = os.Lstat(filepath.Join(dir, name)); err == nil {
			break
		}
	}
	if err != nil {
		return
	}
	t, err := a.loadTransfer(ctx, dir, id)
	if err != nil {
		return
	}
	if t.Done {
		_ = a.releaseTransfer(ctx, dir, id)
		return
	}
	if t.Prepared != nil && t.Draft {
		if _, ok, err := a.recoverDraftTransfer(ctx, dir, t); ok || err != nil {
			return
		}
	}
	if terminalTransferError(a.checkTransferTarget(ctx, t)) {
		_ = a.removeTransfer(ctx, dir, id)
	}
}
