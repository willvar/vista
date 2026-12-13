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
			_ = a.removeTransfer(ctx, dir, t.ID)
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
	if capacity := a.transferCapacity(); capacity != nil {
		if err := capacity.Reserve(ctx, t.Stamp, t.ID, t.Bytes); err != nil {
			return err
		}
	}
	f, err := os.OpenFile(filepath.Join(dir, "data"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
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
	if err := json.Unmarshal(data, &t); err != nil || t.ID != id || t.Offset < 0 || t.Offset > t.Bytes || t.Stamp == (resources.Stamp{}) {
		return nil, errTransferConflict
	}
	return &t, nil
}

func (a *App) releaseTransfer(ctx context.Context, dir, id string) error {
	if capacity := a.transferCapacity(); capacity != nil {
		if err := capacity.Release(ctx, id); err != nil {
			return err
		}
	}
	if err := os.Remove(filepath.Join(dir, "data")); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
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
			dir := a.transferDir(id)
			info, err := os.Lstat(filepath.Join(dir, "manifest"))
			if errors.Is(err, os.ErrNotExist) || err == nil && now.Sub(info.ModTime()) >= transferLifetime {
				_ = a.removeTransfer(ctx, dir, id)
			} else if _, err := os.Lstat(filepath.Join(dir, "data")); err == nil {
				// Crash or cancellation after the receipt but before release.
				if t, err := a.loadTransfer(ctx, dir, id); err == nil && len(t.Result) > 0 {
					_ = a.releaseTransfer(ctx, dir, id)
				}
			}
			unlock()
		}
		if err != nil {
			return
		}
	}
}
