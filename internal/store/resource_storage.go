package store

import (
	"context"
	"errors"
	"io/fs"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"vista/internal/resources"
)

type ResourceStorage struct {
	TotalBytes      int64  `json:"totalBytes"`
	TotalCount      int    `json:"totalCount"`
	ReferencedBytes int64  `json:"referencedBytes"`
	ReferencedCount int    `json:"referencedCount"`
	CleanableBytes  int64  `json:"cleanableBytes"`
	CleanableCount  int    `json:"cleanableCount"`
	ScannedAt       string `json:"scannedAt"`
}

const resourceReferenced = `EXISTS(SELECT 1 FROM session_resources WHERE hash=?) OR EXISTS(SELECT 1 FROM message_resources WHERE hash=?) OR EXISTS(SELECT 1 FROM queued_input_resources WHERE hash=?) OR EXISTS(SELECT 1 FROM draft_resources WHERE hash=?)`

func (s *Store) ResourceStorage(ctx context.Context) (ResourceStorage, error) {
	release, err := s.library.Lock(ctx)
	if err != nil {
		return ResourceStorage{}, err
	}
	defer func() {
		if release != nil {
			release()
		}
	}()
	control := s.ResourceControl()
	stamp, err := control.Current(ctx)
	if err != nil {
		return ResourceStorage{}, err
	}
	rows, err := s.orm.WithContext(ctx).Raw(`SELECT hash FROM session_resources UNION SELECT hash FROM message_resources UNION SELECT hash FROM queued_input_resources UNION SELECT hash FROM draft_resources`).Rows()
	if err != nil {
		return ResourceStorage{}, err
	}
	used := map[string]bool{}
	for rows.Next() {
		var hash string
		if err = rows.Scan(&hash); err != nil {
			rows.Close()
			return ResourceStorage{}, err
		}
		used[hash] = true
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return ResourceStorage{}, err
	}
	release()
	release = nil
	var result ResourceStorage
	// The three user-facing counters cover originals at the active location.
	// Temporary data and secondary copies affect physical accounting only.
	protected, err := control.Protected(ctx, stamp.BackendID)
	if err != nil {
		return result, err
	}
	files, err := s.library.BackendFiles(ctx, stamp.BackendID, false)
	if err != nil {
		return result, err
	}
	for _, file := range files {
		result.TotalCount++
		result.TotalBytes += file.Bytes
		if protected || used[file.Hash] {
			result.ReferencedCount++
			result.ReferencedBytes += file.Bytes
		} else {
			result.CleanableCount++
			result.CleanableBytes += file.Bytes
		}
	}
	result.ScannedAt = time.Now().UTC().Format(time.RFC3339Nano)
	return result, nil
}

// CleanResources is exclusively the user-confirmed deletion of unreferenced
// originals. Pin the selected location so a switch cannot change its scope.
func (s *Store) CleanResources(ctx context.Context, progress func(int, int64)) (int, int64, error) {
	control := s.ResourceControl()
	stamp, err := control.Current(ctx)
	if err != nil {
		return 0, 0, err
	}
	files, err := s.library.BackendFiles(ctx, stamp.BackendID, false)
	if err != nil {
		return 0, 0, err
	}
	var count int
	var freed int64
	for _, file := range files {
		removed, err := s.cleanOriginal(ctx, stamp, file)
		if err != nil {
			return count, freed, err
		}
		if removed {
			count++
			freed += file.Bytes
			if progress != nil {
				progress(count, freed)
			}
		}
	}
	return count, freed, nil
}

func (s *Store) cleanOriginal(ctx context.Context, stamp resources.Stamp, f resources.File) (bool, error) {
	if f.Pending || f.BackendID != stamp.BackendID || !resources.ValidHash(f.Hash) {
		return false, nil
	}
	unlock, err := s.ResourceControl().LockCleanup(ctx, stamp, f.BackendID)
	if err != nil || unlock == nil {
		return false, err
	}
	defer unlock()
	var used bool
	err = s.orm.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		// Serialize with delayed ownership commits, but do not hold SQL over I/O.
		if err := resources.CheckStamp(ctx, tx, stamp); err != nil {
			return err
		}
		if err := tx.Raw("SELECT "+resourceReferenced, f.Hash, f.Hash, f.Hash, f.Hash).Row().Scan(&used); err != nil || used {
			return err
		}
		return tx.Clauses(clause.OnConflict{UpdateAll: true}).Create(&resources.Deletion{BackendID: f.BackendID, Hash: f.Hash, Identity: f.ID}).Error
	})
	if err != nil || used {
		return false, err
	}
	err = s.library.RemoveFile(ctx, f)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return false, err
	}
	removed := err == nil
	err = s.orm.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if removed {
			if _, err := execSQL(ctx, tx, "DELETE FROM resources WHERE hash=? AND NOT ("+resourceReferenced+")", f.Hash, f.Hash, f.Hash, f.Hash, f.Hash); err != nil {
				return err
			}
		}
		return tx.Where("backend_id = ? AND hash = ? AND identity = ?", f.BackendID, f.Hash, f.ID).Delete(&resources.Deletion{}).Error
	})
	return removed, err
}
