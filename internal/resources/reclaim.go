package resources

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// LockCleanup rechecks the inventory snapshot under the publication lock.
// A nil unlock means a migration or a probe owns the backend. Check locks
// are non-blocking: a slow probe must not hold up unrelated publications.
func (c Control) LockCleanup(ctx context.Context, stamp Stamp, id string) (func(), error) {
	release, err := c.Library.Lock(ctx)
	if err != nil {
		return nil, err
	}
	current, err := c.Current(ctx)
	if err != nil || current != stamp {
		release()
		if err == nil {
			err = ErrStorageChanged
		}
		return nil, err
	}
	job, err := c.Migration(ctx)
	if err != nil || job != nil && job.Protected() && (job.Source == id || job.Target == id) {
		release()
		return nil, err
	}
	done, err := c.Library.tryCheckLock(id)
	if err != nil || done == nil {
		release()
		return nil, err
	}
	return func() { done(); release() }, nil
}

// ReclaimStorage is independent of user-confirmed cleanup. Never delete a
// published original at the active location, even if its reference transaction
// failed. Neither an old storage configuration nor a missing reference proves
// a file is a disposable copy.
func (c Control) ReclaimStorage(ctx context.Context) (int, error) {
	stamp, err := c.Current(ctx)
	if err != nil {
		return 0, err
	}
	ids, err := c.BackendIDs(ctx)
	if err != nil {
		return 0, err
	}
	var count int
	var failures []error
	for _, id := range ids {
		if ctx.Err() != nil {
			return count, ctx.Err()
		}
		busy, err := c.Protected(ctx, id)
		if err == nil && !busy {
			var n int
			n, err = c.reclaimBackend(ctx, stamp, id)
			count += n
			if err == nil {
				err = c.retireDeletionFences(ctx, stamp, id)
			}
		}
		if errors.Is(err, ErrStorageChanged) {
			return count, err
		}
		if err != nil {
			failures = append(failures, err)
		}
	}
	return count, errors.Join(failures...)
}

// A crash can leave a deletion fence after its file is gone. Release only
// fences for absent or superseded identities. Never replay a deletion by hash.
func (c Control) retireDeletionFences(ctx context.Context, stamp Stamp, id string) error {
	var fences []Deletion
	if err := c.DB.WithContext(ctx).Where("backend_id = ?", id).Find(&fences).Error; err != nil || len(fences) == 0 {
		return err
	}
	unlock, err := c.LockCleanup(ctx, stamp, id)
	if err != nil || unlock == nil {
		return err
	}
	defer unlock()
	// Ready-only inventory reads local metadata even for an object backend.
	files, err := c.Library.BackendFiles(ctx, id, false)
	if err != nil {
		return err
	}
	active := make(map[string]string, len(files))
	for _, file := range files {
		active[file.Hash] = file.ID
	}
	for _, f := range fences {
		if active[f.Hash] == f.Identity {
			continue
		}
		if err = c.DB.WithContext(ctx).Where("backend_id = ? AND hash = ? AND identity = ?", id, f.Hash, f.Identity).Delete(&Deletion{}).Error; err != nil {
			return err
		}
	}
	return nil
}

func (c Control) reclaimBackend(ctx context.Context, stamp Stamp, id string) (int, error) {
	// Most profiles use only local storage. Don't traverse the hash tree or
	// deserialize the pool index to discover abandoned temporary files.
	var files []File
	if id != LocalBackend {
		if err := c.discardIntentTemps(ctx, stamp, id); err != nil {
			return 0, err
		}
	}
	if id == LocalBackend && stamp.BackendID == LocalBackend {
		dir := filepath.Join(c.Library.StateDir, "resources")
		info, err := os.Lstat(dir)
		if errors.Is(err, fs.ErrNotExist) {
			return 0, nil
		}
		if err != nil {
			return 0, err
		}
		if !info.IsDir() {
			return 0, errors.New("invalid temporary resource directory")
		}
		entries, err := os.ReadDir(dir)
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return 0, err
		}
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), ".upload-") && e.Type().IsRegular() {
				path := filepath.Join(dir, e.Name())
				files = append(files, File{ID: path, BackendID: LocalBackend, path: path, Pending: true})
			}
		}
	} else {
		scan, cancel := context.WithTimeout(ctx, 45*time.Second)
		all, err := c.Library.BackendFiles(scan, id, true)
		cancel()
		if err != nil {
			return 0, err
		}
		files = all
	}
	var count int
	var first error
	for _, file := range files {
		if ctx.Err() != nil {
			return count, ctx.Err()
		}
		if !file.Pending && id == stamp.BackendID {
			continue
		}
		removed, err := c.reclaimFile(ctx, stamp, file)
		if removed {
			count++
		}
		if errors.Is(err, ErrStorageChanged) {
			return count, err
		}
		if first == nil {
			first = err
		}
	}
	return count, first
}

// A crash before the intent rename can leave a private scratch file. These
// are never receipts: saveIntent syncs and renames before starting the PUT.
func (c Control) discardIntentTemps(ctx context.Context, stamp Stamp, id string) error {
	dir := filepath.Join(c.Library.StateDir, "resource-backends", id, "uploads")
	info, err := os.Lstat(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errRecoveryConflict
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if !entry.Type().IsRegular() || !strings.HasPrefix(entry.Name(), ".intent-") {
			continue
		}
		unlock, err := c.LockCleanup(ctx, stamp, id)
		if err != nil || unlock == nil {
			return err
		}
		err = removeIntent(filepath.Join(dir, entry.Name()))
		unlock()
		if err != nil {
			return err
		}
	}
	return nil
}

func (c Control) reclaimFile(ctx context.Context, stamp Stamp, f File) (bool, error) {
	isCopy := !f.Pending
	if isCopy {
		if f.BackendID == stamp.BackendID || !ValidHash(f.Hash) {
			return false, nil
		}
		// The target of a cancelled job may have finished its write before the
		// last verification receipt. Treat a copy record only as provenance.
		var candidate bool
		if err := c.DB.WithContext(ctx).Raw(`SELECT EXISTS (SELECT 1 FROM resource_storage_copies AS r
   JOIN resource_storage_migrations AS m ON m.id=r.migration_id
   WHERE r.hash=? AND r.bytes=? AND ((m.phase='complete' AND m.source=? AND r.verified=1)
   OR (m.phase='cancelled' AND m.target=?)))`, f.Hash, f.Bytes, f.BackendID, f.BackendID).Row().Scan(&candidate); err != nil || !candidate {
			return false, err
		}
		// Check actual bytes, not just the cutover marker. Network verification
		// runs before taking the publication lock, without a database cursor.
		if err := c.verifySurvivor(ctx, stamp.BackendID, f); err != nil {
			return false, err
		}
	}
	operation, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	release, err := c.LockCleanup(operation, stamp, f.BackendID)
	if err != nil || release == nil {
		return false, err
	}
	defer release()
	if isCopy {
		// Verify the active location still has the same immutable original.
		if err = c.Library.Stat(operation, stamp, Ref{Hash: f.Hash, Bytes: f.Bytes}); err != nil {
			return false, err
		}
	}
	if f.BackendID == LocalBackend && f.Hash == "" {
		// Recheck under the publication lock. Never follow a replaced root or
		// delete a directory that happens to match a temporary name.
		root := filepath.Join(c.Library.StateDir, "resources")
		if filepath.Dir(f.path) != root || !strings.HasPrefix(filepath.Base(f.path), ".upload-") {
			return false, nil
		}
		dir, err := os.Lstat(root)
		if err != nil || !dir.IsDir() {
			return false, err
		}
		info, err := os.Lstat(f.path)
		if errors.Is(err, fs.ErrNotExist) {
			return false, nil
		}
		if err != nil || !info.Mode().IsRegular() {
			return false, err
		}
	}
	if err = c.Library.RemoveFile(operation, f); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	return true, nil
}

func (c Control) verifySurvivor(ctx context.Context, id string, f File) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	backend, err := c.Library.OpenBackend(ctx, id)
	if err != nil {
		return err
	}
	defer backend.Close()
	reader, size, _, err := backend.Open(ctx, f.Hash)
	if err != nil {
		return err
	}
	if size != f.Bytes {
		err = errors.New("active resource size changed")
	} else if id != LocalBackend {
		// The local reader is already hash-verified by openLocal.
		err = verifyReader(ctx, reader, f.Hash, f.Bytes)
	}
	return errors.Join(err, reader.Close())
}
