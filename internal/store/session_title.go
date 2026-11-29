package store

import (
	"context"

	"gorm.io/gorm"
)

// Project group metadata without replacing the branch's own session fields or
// event cursor. The root's latest event is an indexed, monotonic read boundary
// for its title: all title writes append a root event in the same transaction.
const titledSessionColumns = `sessions.*,
 COALESCE(title_root.title,sessions.title) AS group_title,
 COALESCE(title_root.created_at,'') AS title_created_at,
 COALESCE(title_branch.root_id,'') AS branch_root_id,
 COALESCE((SELECT MAX(sequence) FROM events WHERE session_id=COALESCE(title_branch.root_id,sessions.id)),0) AS title_through_sequence`

func withSessionTitle(query *gorm.DB) *gorm.DB {
	return query.Joins("LEFT JOIN conversation_branches AS title_branch ON title_branch.branch_id=sessions.id").
		Joins("LEFT JOIN sessions AS title_root ON title_root.id=title_branch.root_id")
}

type titledSessionRow struct {
	Session              sessionRow `gorm:"embedded"`
	GroupTitle           string
	TitleCreatedAt       string
	BranchRootID         string
	TitleThroughSequence int64
}

func (row titledSessionRow) session() Session {
	item := sessionFromRow(row.Session)
	item.Title, item.BranchRootID = row.GroupTitle, row.BranchRootID
	item.TitleThroughSequence, item.TitleCreatedAt = row.TitleThroughSequence, row.TitleCreatedAt
	return item
}

// Rename works through any member of a conversation and records the change
// once on the root. Legacy titles and events on children are left untouched.
func (s *Store) Rename(ctx context.Context, id, title string) (Event, error) {
	tx, err := s.begin(ctx, nil)
	if err != nil {
		return Event{}, err
	}
	defer tx.Rollback()
	root, err := branchRoot(ctx, tx, id)
	if err != nil {
		return Event{}, err
	}
	if err := sessionRowsAffected(tx.Model(&sessionRow{}).Where("id=?", root).Update("title", title)); err != nil {
		return Event{}, err
	}
	event, err := appendEvent(ctx, tx, root, "session_renamed", map[string]string{"title": title})
	if err != nil {
		return Event{}, err
	}
	return event, tx.Commit().Error
}
