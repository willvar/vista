package resources

import (
	"context"
	"errors"
	"os"

	"gorm.io/gorm"
)

// Read only the persisted limit. Don't create a ledger or inventory a
// legacy profile, or settle pending charges against a missing pool.
func (l Library) storedPoolLimit(ctx context.Context) (limit int64, err error) {
	if _, err = os.Stat(l.quotaPath()); errors.Is(err, os.ErrNotExist) {
		return 0, nil
	} else if err != nil {
		return 0, err
	}
	err = l.withQuotaDB(ctx, func(db *gorm.DB) error {
		return db.Model(&quotaAccount{}).Select("capacity").Where("backend_id = ?", LocalBackend).Scan(&limit).Error
	})
	return limit, err
}

// CheckedPoolSizeLocked distinguishes an unconfigured profile from lost
// storage before QuotaLocked can settle pending charges. Hold Library.Lock,
// but drop the index lock before SQL or inventory visits the same pool.
func (l Library) CheckedPoolSizeLocked(ctx context.Context) (capacity, emergency int64, err error) {
	p, release, err := l.lockPool(ctx)
	if err != nil {
		return 0, 0, err
	}
	release()
	if p.Capacity == 0 {
		if limit, err := l.storedPoolLimit(ctx); err != nil {
			return 0, 0, err
		} else if limit != 0 {
			return 0, 0, errPoolDamaged
		}
	}
	return p.Capacity, p.Emergency, nil
}

// ReconcilePoolQuotaLocked repairs an interruption between the pool index
// rename and the quota commit. Only an explicit resize may create a pool.
func (l Library) ReconcilePoolQuotaLocked(ctx context.Context) (capacity, emergency int64, err error) {
	capacity, emergency, err = l.CheckedPoolSizeLocked(ctx)
	if err != nil || capacity == 0 {
		return capacity, emergency, err
	}
	limit, err := l.storedPoolLimit(ctx)
	if err == nil && limit != capacity {
		err = l.SetQuotaLocked(ctx, LocalBackend, capacity, nil)
	}
	return capacity, emergency, err
}

// PoolFilesReady is a cheap admission hint after reconciliation. It must
// never be used in place of loading the index for reads or quota changes.
func (l Library) PoolFilesReady(capacity, emergency int64) bool {
	if capacity == 0 {
		_, err := os.Lstat(l.poolPath("data"))
		return errors.Is(err, os.ErrNotExist)
	}
	for _, file := range []struct {
		name string
		size int64
	}{{"emergency", emergency}, {"data", capacity}, {"index", -1}} {
		info, err := os.Lstat(l.poolPath(file.name))
		if err != nil || !info.Mode().IsRegular() || file.size >= 0 && info.Size() != file.size {
			return false
		}
	}
	return true
}
