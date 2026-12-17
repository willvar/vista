package store

import (
	"context"
	"errors"
	"math"
	"strings"
	"unicode/utf8"

	"gorm.io/gorm"

	"vista/internal/workerproto"
)

const chunkedSearchBody = `m.output_turn>0 AND m.output_bytes>length(CAST(m.content AS BLOB))`

var messageSearchSchema = []string{
	`CREATE INDEX IF NOT EXISTS message_search_chunked ON messages(id) WHERE output_turn>0 AND output_bytes>length(CAST(content AS BLOB))`,
	`CREATE TABLE IF NOT EXISTS message_search_docs (id INTEGER PRIMARY KEY, message_id TEXT NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE)`,
	`CREATE VIRTUAL TABLE IF NOT EXISTS message_search_fts USING fts5(body,tokenize='trigram case_sensitive 1',content='',contentless_delete=1)`,
	`CREATE TABLE IF NOT EXISTS message_search_progress (id INTEGER PRIMARY KEY CHECK(id=1), after_id TEXT NOT NULL, finished INTEGER NOT NULL)`,
	`INSERT OR IGNORE INTO message_search_progress VALUES(1,'',0)`,
	`CREATE TRIGGER IF NOT EXISTS message_search_add AFTER INSERT ON message_search_docs BEGIN
 INSERT INTO message_search_fts(rowid,body) SELECT new.id,vista_fold(content) FROM messages WHERE id=new.message_id;
 END`,
	`CREATE TRIGGER IF NOT EXISTS message_search_remove AFTER DELETE ON message_search_docs BEGIN
 DELETE FROM message_search_fts WHERE rowid=old.id;
 END`,
	`CREATE TRIGGER IF NOT EXISTS message_search_insert_message AFTER INSERT ON messages BEGIN
 INSERT INTO message_search_docs(message_id) VALUES(new.id);
 END`,
	`CREATE TRIGGER IF NOT EXISTS message_search_update_message AFTER UPDATE OF content ON messages BEGIN
 DELETE FROM message_search_docs WHERE message_id=old.id;
 INSERT INTO message_search_docs(message_id) VALUES(new.id);
 END`,
}

// BackfillMessageSearch commits one small batch on the existing writer. New
// messages and reports are indexed by triggers, even during backfill.
func (s *Store) BackfillMessageSearch(ctx context.Context) (bool, error) {
	if s.db.Stats().InUse > 0 {
		return false, nil
	}
	var done bool
	err := s.orm.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		messagesDone, err := backfillMessageDocs(tx)
		if err != nil || !messagesDone {
			return err
		}
		done, err = backfillReportSearch(tx)
		return err
	})
	return done, err
}

func backfillMessageDocs(tx *gorm.DB) (bool, error) {
	var after string
	var done bool
	if err := tx.Raw("SELECT after_id,finished FROM message_search_progress WHERE id=1").Row().Scan(&after, &done); err != nil || done {
		return done, err
	}
	var ids []string
	if err := tx.Raw("SELECT id FROM messages WHERE id>? ORDER BY id LIMIT 64", after).Scan(&ids).Error; err != nil {
		return false, err
	}
	if len(ids) > 0 {
		next := ids[len(ids)-1]
		if err := tx.Exec("INSERT OR IGNORE INTO message_search_docs(message_id) SELECT id FROM messages WHERE id>? AND id<=?", after, next).Error; err != nil {
			return false, err
		}
		after = next
	}
	done = len(ids) < 64
	return done, tx.Exec("UPDATE message_search_progress SET after_id=?,finished=? WHERE id=1", after, done).Error
}

type MessageSearchCursor struct {
	Row          int64  `json:"row"`
	Offset       int64  `json:"offset,omitempty"`
	MessageID    string `json:"messageId,omitempty"`
	ReportOrigin string `json:"reportOrigin,omitempty"` // If set, Row is the original report event's sequence.
}
type MessageSearchHit struct {
	SessionID string                 `json:"sessionId"`
	Title     string                 `json:"title"`
	Sequence  int64                  `json:"sequence"`
	Role      string                 `json:"role"`
	Snippet   string                 `json:"snippet"`
	Report    *workerproto.OutputRef `json:"-"` // Used to issue the existing report output readRef.
}
type MessageSearchPage struct {
	Matches []MessageSearchHit   `json:"matches"`
	Next    *MessageSearchCursor `json:"nextCursor,omitempty"`
}
type MessageSearchQuery struct {
	Query, Session, Current string
	CurrentBefore           int64
	Limit                   int
	Cursor                  MessageSearchCursor
}

type searchRow struct {
	Row, Sequence, OutputBytes                           int64
	SessionID, Title, Role, Content, ID, RunID, OriginID string
	OutputTurn                                           int32
}

func (row searchRow) cursor(offset int64) *MessageSearchCursor {
	c := &MessageSearchCursor{Row: row.Row, ReportOrigin: row.OriginID, Offset: offset}
	if offset != 0 {
		c.MessageID = row.ID
	}
	return c
}

func messageSearchIndexed(tx *gorm.DB, needle string) (indexed bool, err error) {
	if utf8.RuneCountInString(needle) >= 3 {
		err = tx.Raw("SELECT finished FROM message_search_progress WHERE id=1").Row().Scan(&indexed)
	}
	return indexed, err
}

// Return IDs only: the list needs no bodies or snippets, and large replies
// must be checked against their canonical chunks instead of their previews.
func messageSearchCandidates(needle string, indexed bool, floor, ceiling int64) (string, []any) {
	const fields = `SELECT m.id FROM messages m`
	const within = `m.rowid BETWEEN ? AND ?`
	query := fields + ` WHERE ` + within + ` AND ` + chunkedSearchBody
	args := []any{floor, ceiling}
	if utf8.RuneCountInString(needle) < 3 {
		query += ` UNION ` + fields + ` WHERE ` + within + ` AND vista_contains(m.content,?)`
		return query, append(args, floor, ceiling, needle)
	}
	query += ` UNION ` + fields + ` JOIN message_search_docs d ON d.message_id=m.id
 JOIN message_search_fts ON message_search_fts.rowid=d.id WHERE message_search_fts MATCH ? AND ` + within
	args = append(args, messageSearchPattern(needle), floor, ceiling)
	if !indexed {
		query += ` UNION ` + fields + ` WHERE ` + within + ` AND NOT EXISTS(SELECT 1 FROM message_search_docs d WHERE d.message_id=m.id) AND vista_contains(m.content,?)`
		args = append(args, floor, ceiling, needle)
	}
	return query, args
}

func messageSearchPattern(needle string) string {
	return `"` + strings.ReplaceAll(needle, `"`, `""`) + `"`
}

// Apply candidate membership inside the history view so SQLite can seek by
// message ID in both arms instead of materializing the entire timeline.
const visibleMessageSearchCandidates = `SELECT session_id,id,sequence FROM history_messages WHERE id IN (SELECT id FROM candidates)`

func (s *Store) SearchMessages(ctx context.Context, q MessageSearchQuery) (MessageSearchPage, error) {
	q.Query = strings.ToLower(strings.TrimSpace(q.Query))
	out := MessageSearchPage{Matches: []MessageSearchHit{}}
	if !utf8.ValidString(q.Query) || q.Query == "" || len(q.Query) > 256 || strings.ContainsRune(q.Query, 0) || q.Limit < 1 || q.Limit > 20 ||
		q.Cursor.Row < 0 || q.Cursor.Offset < 0 ||
		q.Cursor.ReportOrigin != "" && (q.Cursor.Row == 0 || q.Cursor.MessageID != "") ||
		q.Cursor.Offset > 0 && (q.Cursor.Row == 0 || q.Cursor.MessageID == "" && q.Cursor.ReportOrigin == "") {
		return out, errors.New("invalid message search parameters")
	}
	if q.Cursor.Row == 0 {
		q.Cursor.Row = math.MaxInt64
	}
	err := s.readView(ctx, func(view *Store) error {
		if q.Session != "" {
			if _, err := view.Get(ctx, q.Session); err != nil {
				return err
			}
		}
		budget := int64(512 << 10)
		// Keep the existing message order and cursors. After those rows, carry
		// on with the canonical (origin, sequence) report keys.
		if q.Cursor.ReportOrigin == "" {
			rows, next, err := searchMessageRows(view.orm, q)
			if err != nil {
				return err
			}
			if err := out.appendSearchHits(ctx, view.orm, q, rows, next, &budget); err != nil || out.Next != nil {
				return err
			}
			q.Cursor = MessageSearchCursor{}
		}
		rows, next, err := searchReportRows(view.orm, q)
		if err != nil {
			return err
		}
		return out.appendSearchHits(ctx, view.orm, q, rows, next, &budget)
	})
	return out, err
}

func searchMessageRows(tx *gorm.DB, q MessageSearchQuery) ([]searchRow, *MessageSearchCursor, error) {
	indexed, err := messageSearchIndexed(tx, q.Query)
	if err != nil {
		return nil, nil, err
	}
	// Scan fallback is bounded even when a term has no hits. A continuation
	// can advance past a window without returning any visible matches.
	var floor int64
	if !indexed {
		if err := tx.Raw(`SELECT COALESCE((SELECT rowid FROM messages WHERE rowid<=? ORDER BY rowid DESC LIMIT 1 OFFSET 4095),0)`, q.Cursor.Row).Row().Scan(&floor); err != nil {
			return nil, nil, err
		}
	}
	candidates, args := messageSearchCandidates(q.Query, indexed, floor, q.Cursor.Row)
	// Resolve candidates through the same active branch view as read_session.
	// Prefer the owner when several visible branches inherit one message.
	query := `WITH candidates AS MATERIALIZED (` + candidates + `
 ), visible AS (
 SELECT m.rowid rid,m.id,m.sequence,m.role,m.run_id,m.content,m.output_bytes,m.output_turn,v.session_id visible_id,
 ROW_NUMBER() OVER(PARTITION BY m.rowid ORDER BY (v.session_id=m.session_id) DESC,v.session_id) preferred
 FROM (` + visibleMessageSearchCandidates + `) v JOIN messages m ON m.id=v.id
 WHERE (?='' OR v.session_id=?) AND (?<=0 OR v.session_id<>? OR v.sequence<?)
 ) SELECT v.rid AS row,v.id,v.visible_id AS session_id,COALESCE(root.title,s.title) AS title,v.sequence,v.role,v.run_id,v.content,v.output_bytes,v.output_turn
 FROM visible v JOIN sessions s ON s.id=v.visible_id LEFT JOIN conversation_branches b ON b.branch_id=s.id LEFT JOIN sessions root ON root.id=b.root_id
 WHERE v.preferred=1 ORDER BY v.rid DESC LIMIT 33`
	var rows []searchRow
	args = append(args, q.Session, q.Session, q.CurrentBefore, q.Current, q.CurrentBefore)
	if err := tx.Raw(query, args...).Scan(&rows).Error; err != nil {
		return nil, nil, err
	}
	var next *MessageSearchCursor
	if floor > 1 {
		next = &MessageSearchCursor{Row: floor - 1}
	}
	return rows, next, nil
}

func (out *MessageSearchPage) appendSearchHits(ctx context.Context, tx *gorm.DB, q MessageSearchQuery, rows []searchRow, scanNext *MessageSearchCursor, budget *int64) error {
	for i, row := range rows {
		if i == 32 || len(out.Matches) == q.Limit {
			out.Next = row.cursor(0)
			return nil
		}
		var snippet string
		var found bool
		if row.OutputTurn > 0 && row.OutputBytes > int64(len(row.Content)) {
			offset := int64(0)
			if row.Row == q.Cursor.Row && row.ID == q.Cursor.MessageID && row.OriginID == q.Cursor.ReportOrigin {
				offset = q.Cursor.Offset
			}
			var err error
			snippet, found, out.Next, err = row.searchOutput(ctx, tx, q.Query, offset, budget)
			if err != nil || out.Next != nil {
				return err
			}
		} else {
			snippet, found = messageSearchSnippet(row.Content, q.Query)
		}
		if found {
			hit := MessageSearchHit{SessionID: row.SessionID, Title: row.Title, Sequence: row.Sequence, Role: row.Role, Snippet: snippet}
			if row.OriginID != "" {
				hit.Report = &workerproto.OutputRef{RunID: row.RunID, Turn: row.OutputTurn, Bytes: row.OutputBytes}
			}
			out.Matches = append(out.Matches, hit)
		}
	}
	out.Next = scanNext
	return nil
}

// A nil budget is used for the session list, whose total cannot omit hits
// beyond a tool page. Stop as soon as this reply supplies a match.
func (row searchRow) searchOutput(ctx context.Context, tx *gorm.DB, needle string, offset int64, budget *int64) (string, bool, *MessageSearchCursor, error) {
	for offset < row.OutputBytes {
		if budget != nil && *budget <= 0 {
			return "", false, row.cursor(offset), nil
		}
		// The saved message or report supplies the canonical turn and size.
		limit := int(min(MaxModelOutputPageBytes, row.OutputBytes-offset))
		text, next, err := readModelOutputText(ctx, tx, row.SessionID, row.RunID, row.OutputTurn, offset, limit)
		if err != nil {
			return "", false, nil, err
		}
		if next <= offset {
			return "", false, nil, ErrModelOutputRange
		}
		if budget != nil {
			*budget -= int64(len(text))
		}
		if snippet, found := messageSearchSnippet(text, needle); found {
			return snippet, true, nil, nil
		}
		if next >= row.OutputBytes {
			break
		}
		// Retain enough Unicode characters to match across page boundaries.
		keep := utf8.RuneCountInString(needle) - 1
		for j := len(text); j > 0 && keep > 0; keep-- {
			_, n := utf8.DecodeLastRuneInString(text[:j])
			j -= n
			next -= int64(n)
		}
		if next <= offset {
			return "", false, nil, ErrModelOutputRange
		}
		offset = next
	}
	return "", false, nil, nil
}

func messageSearchSnippet(text, needle string) (string, bool) {
	lower := strings.ToLower(text)
	i := strings.Index(lower, needle)
	if i < 0 {
		return "", false
	}
	at := utf8.RuneCountInString(lower[:i])
	r := []rune(text)
	start, end := max(0, at-36), min(len(r), at+utf8.RuneCountInString(needle)+56)
	snippet := string(r[start:end])
	if start > 0 {
		snippet = "…" + snippet
	}
	if end < len(r) {
		snippet += "…"
	}
	return snippet, true
}
