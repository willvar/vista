package store

import (
	"context"
	"database/sql/driver"
	"encoding/json"
	"fmt"
	"math"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/mozillazg/go-pinyin"
	"golang.org/x/text/unicode/norm"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"vista/internal/sqliteconn"
)

func init() {
	sqliteconn.RegisterDeterministic("vista_fold", 1, func(args []driver.Value) (driver.Value, error) {
		text, _ := args[0].(string)
		return strings.ToLower(text), nil
	})
	// SQLite's built-in lower/LIKE only fold ASCII. Preserve Unicode title
	// search when moving filtering from the browser into the database.
	sqliteconn.RegisterDeterministic("vista_contains", 2, func(args []driver.Value) (driver.Value, error) {
		text, _ := args[0].(string)
		search, _ := args[1].(string)
		return strings.Contains(strings.ToLower(text), strings.ToLower(search)), nil
	})
	sqliteconn.RegisterDeterministic("vista_title_key", 1, func(args []driver.Value) (driver.Value, error) {
		title, _ := args[0].(string)
		return sessionTitleKey(title), nil
	})
}

func sessionTitleKey(title string) string {
	title = strings.ToLower(norm.NFKC.String(strings.TrimSpace(title)))
	var key strings.Builder
	key.Grow(len(title))
	// Use the dictionary's primary reading for polyphonic characters. This
	// keeps the order deterministic without carting a phrase model into SQLite.
	args := pinyin.Args{Style: pinyin.Normal}
	for _, r := range title {
		if unicode.Is(unicode.Han, r) {
			if reading := pinyin.SinglePinyin(r, args); len(reading) != 0 {
				key.WriteString(reading[0])
				continue
			}
		}
		key.WriteRune(r)
	}
	return key.String()
}

type SessionPage struct {
	Pagination
	Items            []Session        `json:"items"`
	Attention        *int             `json:"attention,omitempty"`
	ThroughSequences map[string]int64 `json:"throughSequences,omitempty"`
}

type SessionSearch struct {
	Text             string
	UntitledLabel    string
	Sort             SessionSort
	IncludeSequences bool
	AttentionWorkers []string // Non-nil requests the open conversation attention count.
}

type SessionSort string

const (
	SessionCreatedNewest SessionSort = "created-desc"
	SessionCreatedOldest SessionSort = "created-asc"
	SessionUpdatedNewest SessionSort = "updated-desc"
	SessionUpdatedOldest SessionSort = "updated-asc"
	SessionTitleAZ       SessionSort = "title-asc"
)

func (sort SessionSort) Valid() bool {
	switch sort {
	case "", SessionCreatedNewest, SessionCreatedOldest, SessionUpdatedNewest, SessionUpdatedOldest, SessionTitleAZ:
		return true
	}
	return false
}

func (sort SessionSort) byUpdate() bool {
	return sort == SessionUpdatedNewest || sort == SessionUpdatedOldest
}

func (search SessionSearch) order() clause.OrderBy {
	sort := search.Sort
	if sort == SessionTitleAZ {
		title := "sessions.title"
		var args []any
		if search.UntitledLabel != "" {
			title = `CASE WHEN sessions.title='New session' THEN ? ELSE sessions.title END`
			args = []any{search.UntitledLabel}
		}
		return clause.OrderBy{Expression: clause.Expr{
			SQL:  "sessions.pinned DESC, vista_title_key(" + title + "), CASE WHEN sessions.title='New session' THEN sessions.created_at END, sessions.id",
			Vars: args,
		}}
	}
	direction := "DESC"
	if sort == SessionCreatedOldest || sort == SessionUpdatedOldest {
		direction = "ASC"
	}
	order := "sessions.pinned DESC, "
	if sort.byUpdate() {
		// Persisted events have fractional seconds, while creation times may not.
		// Parse both as dates rather than comparing their different text formats.
		order += "julianday(updated_at) " + direction + ", "
	}
	return clause.OrderBy{Expression: clause.Expr{SQL: order + "sessions.created_at " + direction + ", sessions.id " + direction}}
}

func (s *Store) SessionPage(ctx context.Context, page Pagination, search SessionSearch, open ...bool) (SessionPage, error) {
	if !search.Sort.Valid() {
		return SessionPage{}, fmt.Errorf("invalid session sort: %q", search.Sort)
	}
	result := SessionPage{}
	err := s.orm.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		query := sessionGroupQuery(tx, open)
		if text := strings.TrimSpace(search.Text); text != "" {
			title := "sessions.title"
			var args []any
			if search.UntitledLabel != "" {
				title = `CASE WHEN sessions.title='New session' THEN ? ELSE sessions.title END`
				args = append(args, search.UntitledLabel)
			}
			match := "vista_contains(" + title + ", ?)"
			args = append(args, text)
			roots, err := sessionMessageMatches(ctx, tx, text)
			if err != nil {
				return err
			}
			if len(roots) != 0 {
				// One bound value avoids SQLite's host parameter limit on large lists.
				encoded, _ := json.Marshal(roots)
				match += " OR sessions.id IN (SELECT value FROM json_each(?))"
				args = append(args, string(encoded))
			}
			query = query.Where("("+match+")", args...)
		}
		var total int64
		if err := query.Count(&total).Error; err != nil {
			return err
		}
		result.Pagination = page.WithTotal(int(total))
		var err error
		result.Items, err = readSessionGroups(tx, query, result.PageSize, result.offset(), search)
		if err != nil {
			return err
		}
		if search.IncludeSequences {
			if result.ThroughSequences, err = sessionBoundaries(tx, result.Items); err != nil {
				return err
			}
		}
		if search.AttentionWorkers != nil {
			result.Attention = new(int)
			return countSessionAttention(tx, search.AttentionWorkers, result.Attention)
		}
		return nil
	})
	return result, err
}

func sessionMessageMatches(ctx context.Context, tx *gorm.DB, text string) ([]string, error) {
	// Keep the existing title query valid even for inputs the FTS parser cannot use.
	if !utf8.ValidString(text) || strings.ContainsRune(text, 0) {
		return nil, nil
	}
	needle := strings.ToLower(text)
	indexed, err := messageSearchIndexed(tx, needle)
	if err != nil {
		return nil, err
	}
	candidates, args := messageSearchCandidates(needle, indexed, 0, math.MaxInt64)
	var matches []struct {
		RootID, SessionID, RunID string
		OutputTurn               int32
		OutputBytes              int64
	}
	// Collapse ordinary hits to one row per group. Check each canonical reply
	// at most once per group, using a branch where it is currently visible.
	query := `WITH candidates AS MATERIALIZED (` + candidates + `)
 SELECT COALESCE(b.root_id,v.session_id) AS root_id,
 COALESCE(MAX(CASE WHEN v.session_id=m.session_id THEN v.session_id END),MIN(v.session_id)) AS session_id,
 CASE WHEN ` + chunkedSearchBody + ` THEN m.run_id ELSE '' END AS run_id,
 CASE WHEN ` + chunkedSearchBody + ` THEN m.output_turn ELSE 0 END AS output_turn,
 CASE WHEN ` + chunkedSearchBody + ` THEN m.output_bytes ELSE 0 END AS output_bytes
 FROM (` + visibleMessageSearchCandidates + `) v JOIN messages m ON m.id=v.id
 LEFT JOIN conversation_branches b ON b.branch_id=v.session_id
 GROUP BY COALESCE(b.root_id,v.session_id), CASE WHEN ` + chunkedSearchBody + ` THEN m.id ELSE '' END
 ORDER BY output_turn`
	if err := tx.Raw(query, args...).Scan(&matches).Error; err != nil {
		return nil, err
	}
	var roots []string
	seen := make(map[string]bool)
	for _, match := range matches {
		if seen[match.RootID] {
			continue
		}
		if match.OutputTurn > 0 {
			row := searchRow{SessionID: match.SessionID, RunID: match.RunID, OutputTurn: match.OutputTurn, OutputBytes: match.OutputBytes}
			_, found, _, err := row.searchOutput(ctx, tx, needle, 0, nil)
			if err != nil {
				return nil, err
			}
			if !found {
				continue
			}
		}
		seen[match.RootID] = true
		roots = append(roots, match.RootID)
	}
	return roots, nil
}

// Match the sidebar badges: pending replies, unread assistant messages and
// paused inputs may come from any open branch. Only roots have a worker badge.
func countSessionAttention(tx *gorm.DB, workers []string, count *int) error {
	missingWorker := "b.branch_id IS NULL"
	var args []any
	if len(workers) != 0 {
		missingWorker += " AND s.id NOT IN ?"
		args = []any{workers}
	}
	return tx.Raw(`SELECT COUNT(DISTINCT COALESCE(b.root_id,s.id))
 FROM sessions s LEFT JOIN conversation_branches b ON b.branch_id=s.id
 WHERE s.is_open=1 AND ((`+missingWorker+`) OR s.pending_kind<>'' OR EXISTS (
  SELECT 1 FROM messages m WHERE m.session_id=s.id AND m.sequence>s.read_sequence AND m.role='assistant'
    AND (NOT EXISTS(SELECT 1 FROM live_history_starts l WHERE l.session_id=s.id)
      OR EXISTS(SELECT 1 FROM history_messages h WHERE h.session_id=s.id AND h.id=m.id))
 ) OR (s.input_queue_paused=1 AND EXISTS (
  SELECT 1 FROM queued_inputs q WHERE q.session_id=s.id AND q.status IN ('queued','paused')
 )))`, args...).Row().Scan(count)
}
