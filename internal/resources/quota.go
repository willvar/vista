package resources

import (
	"context"
	"errors"
	"math"
	"os"
	"strings"

	"github.com/willvar/dofs"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

var (
	ErrQuotaExceeded       = errors.New("resource storage capacity exceeded")
	ErrReservationConflict = errors.New("resource reservation does not match the upload")
	ErrInvalidQuota        = errors.New("invalid resource storage capacity")
)

type quotaReservation struct {
	ID        string `gorm:"primaryKey"`
	BackendID string
	Epoch     int64
	Bytes     int64
	Published string
}

// A backend has one serialized publisher. Journal the hash before publication,
// then settle it from the immutable original on the next ledger access. This
// also works if a Worker dies between the rename/remote commit and its ACK.
type quotaAccount struct {
	BackendID    string `gorm:"primaryKey"`
	Capacity     int64
	Revision     int64
	Used         int64
	Dirty        bool
	PendingHash  string
	PendingBytes int64
	PendingID    string
	Reserved     int64 `gorm:"-"`
}

func (q quotaAccount) fits(size int64) bool {
	limit := q.Capacity
	if limit == 0 {
		limit = math.MaxInt64
	}
	// Compare by subtraction, including for unlimited storage: even its
	// accounting must remain representable as signed integer bytes.
	return q.Used <= limit && q.Reserved <= limit-q.Used && size <= limit-q.Used-q.Reserved
}

func (l Library) quotaHasOriginal(ctx context.Context, backendID, hash string, size int64) (bool, error) {
	err := l.Stat(ctx, Stamp{BackendID: backendID}, Ref{Hash: hash, Bytes: size})
	if backendID == LocalBackend && errors.Is(err, os.ErrNotExist) || errors.Is(err, dofs.ErrNotFound) {
		return false, nil
	}
	return err == nil, err
}

func (l Library) quotaInventory(ctx context.Context, backendID string) (int64, error) {
	files, err := l.BackendFiles(ctx, backendID, true)
	if err != nil {
		return 0, err
	}
	var used int64
	seen := make(map[string]bool)
	staging, _ := ctx.Value(stagingPathKey{}).(string)
	for _, file := range files {
		if staging != "" && file.path == staging {
			continue
		}
		// A DOFS recovery intent and a multipart transfer can describe
		// the same object. Charge its declared size once, not per record.
		if file.ObjectKey != "" {
			if seen[file.ObjectKey] {
				continue
			}
			seen[file.ObjectKey] = true
		}
		if file.Bytes < 0 || file.Bytes > math.MaxInt64-used {
			return 0, ErrInvalidQuota
		}
		used += file.Bytes
	}
	return used, ctx.Err()
}

// The publication lock spans inventory and the following ledger operation;
// no SQL transaction or open cursor spans backend I/O. Successful writes need
// just one metadata lookup, not an enumeration of the namespace.
func (l Library) loadQuota(ctx context.Context, db *gorm.DB, backendID string, refresh bool) (quotaAccount, error) {
	var q quotaAccount
	err := db.Take(&q, "backend_id = ?", backendID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		q.BackendID, q.Dirty = backendID, true
	} else if err != nil {
		return q, err
	}
	if refresh || q.Dirty || q.PendingHash != "" {
		published := false
		if q.PendingHash != "" {
			published, err = l.quotaHasOriginal(ctx, backendID, q.PendingHash, q.PendingBytes)
			if err != nil {
				return q, err
			}
		}
		if refresh || q.Dirty || !published {
			// A failed transfer can leave pending objects. Never assume a
			// missing ready node means all bytes were actually reclaimed.
			q.Used, err = l.quotaInventory(ctx, backendID)
			if err != nil {
				return q, err
			}
		} else {
			if q.PendingBytes > math.MaxInt64-q.Used {
				return q, ErrInvalidQuota
			}
			q.Used += q.PendingBytes
		}
		err = db.Transaction(func(tx *gorm.DB) error {
			if published && q.PendingID != "" {
				if err := tx.Model(&quotaReservation{}).Where("id = ? AND backend_id = ?", q.PendingID, backendID).Update("published", q.PendingHash).Error; err != nil {
					return err
				}
			}
			q.Dirty, q.PendingHash, q.PendingBytes, q.PendingID = false, "", 0, ""
			return tx.Clauses(clause.OnConflict{UpdateAll: true}).Create(&q).Error
		})
		if err != nil {
			return q, err
		}
	}
	err = db.Model(&quotaReservation{}).Where("backend_id = ? AND published = ''", backendID).
		Select("COALESCE(SUM(bytes), 0)").Scan(&q.Reserved).Error
	return q, err
}

// Reserve precharges one complete upload before any chunks are accepted. The
// same ID can be retried across restarts only with the same stamp and size.
func (l Library) Reserve(ctx context.Context, stamp Stamp, id string, size int64) error {
	return l.reserve(ctx, stamp, id, size, false)
}
func (l Library) reserve(ctx context.Context, stamp Stamp, id string, size int64, extend bool) error {
	if strings.TrimSpace(id) == "" || size < 0 {
		return ErrReservationConflict
	}
	unlock, err := l.Lock(ctx)
	if err != nil {
		return err
	}
	defer unlock()
	if current, err := l.Stamp(ctx); err != nil {
		return err
	} else if stamp != current {
		return ErrStorageChanged
	}
	return l.withQuotaDB(ctx, func(db *gorm.DB) error {
		var previous quotaReservation
		err := db.Take(&previous, "id = ?", id).Error
		if err == nil {
			if previous.BackendID != stamp.BackendID || previous.Epoch != stamp.Epoch {
				return ErrReservationConflict
			}
			if previous.Bytes == size {
				return nil
			}
			if !extend || size < previous.Bytes || previous.Published != "" {
				return ErrReservationConflict
			}
			q, err := l.loadQuota(ctx, db, stamp.BackendID, false)
			if err != nil {
				return err
			}
			if !q.fits(size - previous.Bytes) {
				return ErrQuotaExceeded
			}
			return db.Model(&previous).Update("bytes", size).Error
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		q, err := l.loadQuota(ctx, db, stamp.BackendID, false)
		if err != nil {
			return err
		}
		if extend {
			return ErrReservationConflict
		}
		if !q.fits(size) {
			return ErrQuotaExceeded
		}
		return db.Create(&quotaReservation{ID: id, BackendID: stamp.BackendID, Epoch: stamp.Epoch, Bytes: size}).Error
	})
}

// Release is idempotent and does not require a reachable backend. It removes
// only the precharge, never the journal or the charge for an original.
func (l Library) Release(ctx context.Context, id string) error {
	if strings.TrimSpace(id) == "" {
		return ErrReservationConflict
	}
	unlock, err := l.Lock(ctx)
	if err != nil {
		return err
	}
	defer unlock()
	return l.withQuotaDB(ctx, func(db *gorm.DB) error {
		return db.Transaction(func(tx *gorm.DB) error {
			if err := tx.Model(&quotaAccount{}).Where("pending_id = ?", id).Update("pending_id", "").Error; err != nil {
				return err
			}
			return tx.Delete(&quotaReservation{}, "id = ?", id).Error
		})
	})
}

// RecoverRawUploads is called before accepting HTTP traffic, after workers
// from the previous instance have stopped. Durable uploads have separate IDs.
func (l Library) RecoverRawUploads(ctx context.Context) error {
	if _, err := os.Stat(l.quotaPath()); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	unlock, err := l.Lock(ctx)
	if err != nil {
		return err
	}
	defer unlock()
	return l.withQuotaDB(ctx, func(db *gorm.DB) error {
		return db.Where("id LIKE ?", "raw-%").Delete(&quotaReservation{}).Error
	})
}

type reservationKey struct{}

// The staging path, if any, is private to the current publisher. Counting it
// during a dirty inventory would debit the same file twice before rename.
type stagingPathKey struct{}

type migrationAdmission struct {
	backendID, hash string
	size            int64
}
type migrationAdmissionKey struct{}

// A migration fences its destination against publication and cleanup. Admit
// the exact object before reading its source without holding the global lock
// over a network transfer. Only the migration worker writes this backend.
func (l Library) admitCopy(ctx context.Context, target, hash string, size int64) (context.Context, error) {
	if err := l.CheckWrite(ctx, target, hash, size); err != nil {
		return nil, err
	}
	return context.WithValue(ctx, migrationAdmissionKey{}, migrationAdmission{target, hash, size}), nil
}

// WithReservation identifies the single precharge a publisher may spend.
func WithReservation(ctx context.Context, id string) context.Context {
	return context.WithValue(ctx, reservationKey{}, id)
}

// CheckWrite runs with sole writer access immediately before publishing a staged
// original. Keep the lock through publication. Deduplication still requires
// the backend's normal content verification. No success callback is required.
func (l Library) CheckWrite(ctx context.Context, backendID, hash string, size int64) error {
	if !ValidHash(hash) || size < 0 {
		return errors.New("invalid resource")
	}
	if entry, ok := ctx.Value(migrationAdmissionKey{}).(migrationAdmission); ok {
		if entry != (migrationAdmission{backendID, hash, size}) {
			return ErrReservationConflict
		}
		return ctx.Err()
	}
	id, reserved := ctx.Value(reservationKey{}).(string)
	if !reserved {
		// A profile that has never enabled accounting stays untouched.
		if _, err := os.Stat(l.quotaPath()); errors.Is(err, os.ErrNotExist) {
			return ctx.Err()
		}
	}
	return l.withQuotaDB(ctx, func(db *gorm.DB) error {
		q, err := l.loadQuota(ctx, db, backendID, false)
		if err != nil {
			return err
		}
		if reserved {
			var r quotaReservation
			err = db.Take(&r, "id = ?", id).Error
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrReservationConflict
			}
			if err != nil {
				return err
			}
			if r.BackendID != backendID || r.Bytes != size || r.Published != "" && r.Published != hash {
				return ErrReservationConflict
			}
			if current, err := l.Stamp(ctx); err != nil {
				return err
			} else if current.BackendID != backendID || current.Epoch != r.Epoch {
				return ErrStorageChanged
			}
			if r.Published == "" {
				q.Reserved -= r.Bytes
			}
		}
		exists, err := l.quotaHasOriginal(ctx, backendID, hash, size)
		if err != nil || exists {
			return err
		}
		if !q.fits(size) {
			return ErrQuotaExceeded
		}
		q.PendingHash, q.PendingBytes, q.PendingID = hash, size, id
		return db.Save(&q).Error
	})
}

// InvalidateQuotaLocked precedes a physical deletion or an out-of-band
// inventory change under Library.Lock. Recount once, after the cleanup batch,
// so failed deletions and interrupted cleanup never free space speculatively.
func (l Library) InvalidateQuotaLocked(ctx context.Context, backendID string) error {
	if _, err := os.Stat(l.quotaPath()); errors.Is(err, os.ErrNotExist) {
		return ctx.Err()
	}
	return l.withQuotaDB(ctx, func(db *gorm.DB) error {
		return db.Model(&quotaAccount{}).Where("backend_id = ? AND dirty = 0", backendID).Update("dirty", true).Error
	})
}

// Quota reconciles the ledger with an authoritative backend inventory.
// Capacity zero is unlimited on DOFS and means not yet configured locally.
func (l Library) Quota(ctx context.Context, backendID string) (capacity, used, reserved int64, err error) {
	unlock, err := l.Lock(ctx)
	if err != nil {
		return 0, 0, 0, err
	}
	defer unlock()
	q, err := l.QuotaLocked(ctx, backendID, true)
	return q.Capacity, q.Used, q.Reserved, err
}

// QuotaSnapshot.Revision changes only for capacity edits, never for uploads.
type QuotaSnapshot struct {
	Capacity, Used, Reserved, Revision int64
}

// QuotaLocked allows the storage editor to sample capacity and the current
// backend under one Library.Lock. Normal snapshots reuse settled accounting.
func (l Library) QuotaLocked(ctx context.Context, backendID string, refresh bool) (result QuotaSnapshot, err error) {
	err = l.withQuotaDB(ctx, func(db *gorm.DB) error {
		q, err := l.loadQuota(ctx, db, backendID, refresh)
		result = QuotaSnapshot{q.Capacity, q.Used, q.Reserved, q.Revision}
		return err
	})
	return result, err
}

// SetQuota changes only the logical quota, not the physical pool.
func (l Library) SetQuota(ctx context.Context, backendID string, capacity int64) error {
	unlock, err := l.Lock(ctx)
	if err != nil {
		return err
	}
	defer unlock()
	return l.SetQuotaLocked(ctx, backendID, capacity, nil)
}

// SetQuotaLocked validates against retained bytes before resizing the local
// pool. The caller holds Library.Lock through any compensating resize, too.
func (l Library) SetQuotaLocked(ctx context.Context, backendID string, capacity int64, resize func() error) error {
	if capacity < 0 || capacity == 0 && backendID == LocalBackend {
		return ErrInvalidQuota
	}
	return l.withQuotaDB(ctx, func(db *gorm.DB) error {
		q, err := l.loadQuota(ctx, db, backendID, true)
		if err != nil {
			return err
		}
		changed := capacity != q.Capacity
		q.Capacity = capacity
		if !q.fits(0) {
			return ErrQuotaExceeded
		}
		if resize != nil {
			if err := resize(); err != nil {
				return err
			}
		}
		if !changed {
			return nil
		}
		q.Revision++
		return db.Save(&q).Error
	})
}
