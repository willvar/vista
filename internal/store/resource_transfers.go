package store

import (
	"context"
	"time"

	"gorm.io/gorm"
	"vista/internal/resources"
)

// CheckDraftUpload avoids loading the draft text and references for each chunk.
// The check is not a lease: AttachDraftResource checks again in its transaction.
func (s *Store) CheckDraftUpload(ctx context.Context, key string, revision int64) error {
	var current int64
	var count int
	err := s.orm.WithContext(ctx).Raw(`SELECT COALESCE((SELECT revision FROM drafts WHERE key=?),0),
 (SELECT COUNT(*) FROM draft_resources WHERE draft_key=? AND position >= 0)
 WHERE ? = ? OR EXISTS(SELECT 1 FROM sessions WHERE id=?)`, key, key, key, HomeDraft, key).Row().Scan(&current, &count)
	if err != nil {
		return err
	}
	if current != revision {
		return ErrDraftConflict
	}
	if count >= 32 {
		return ErrDraftImage
	}
	return nil
}

// AttachDraftResource commits an already published attachment. As with
// AttachResource, the caller holds the library lock through this transaction.
func (s *Store) AttachDraftResource(ctx context.Context, key string, revision int64, ref resources.Ref, stamp resources.Stamp) (Draft, error) {
	var d Draft
	if ref.MessageText || !ref.ReferenceOnly || !resources.ValidAttachmentRef(ref) {
		return d, ErrDraftImage
	}
	// Resolve the current long draft outside the write transaction, while the
	// caller still holds the publication lock. A newer revision cannot be overwritten.
	before, err := s.readDraft(ctx, key, true)
	if err != nil {
		return d, err
	}
	if before.Revision != revision {
		return d, ErrDraftConflict
	}
	err = s.orm.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := resources.CheckStamp(ctx, tx, stamp); err != nil {
			return err
		}
		var err error
		d, err = loadDraft(ctx, tx, key)
		if err != nil {
			return err
		}
		if d.Revision != revision {
			return ErrDraftConflict
		}
		if len(d.Images) >= 32 {
			return ErrDraftImage
		}
		var deleting int64
		if err := tx.Model(&resources.Deletion{}).Where("backend_id = ? AND hash = ?", stamp.BackendID, ref.Hash).Count(&deleting).Error; err != nil {
			return err
		}
		if deleting != 0 {
			return resources.ErrStorageChanged
		}
		if err := s.library.Stat(ctx, stamp, ref); err != nil {
			return err
		}
		if _, err := execSQL(ctx, tx, `INSERT INTO resources(hash,media_type,bytes,created_at) VALUES(?,?,?,?) ON CONFLICT(hash) DO NOTHING`, ref.Hash, ref.MediaType, ref.Bytes, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
			return err
		}
		d.Text = before.Text
		d.Images = append(d.Images, ref)
		return writeDraft(ctx, tx, key, &d)
	})
	return d, err
}
