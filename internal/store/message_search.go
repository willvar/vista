package store

import (
	"context"
	"errors"
	"math"
	"strings"
	"unicode/utf8"

	"gorm.io/gorm"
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
// messages are transactionally indexed by the trigger, even during backfill.
func (s *Store) BackfillMessageSearch(ctx context.Context) (bool, error) {
	if s.db.Stats().InUse > 0 {
		return false, nil
	}
	var done bool
	err := s.orm.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var after string
		if err := tx.Raw("SELECT after_id,finished FROM message_search_progress WHERE id=1").Row().Scan(&after, &done); err != nil || done {
			return err
		}
		var ids []string
		if err := tx.Raw("SELECT id FROM messages WHERE id>? ORDER BY id LIMIT 64", after).Scan(&ids).Error; err != nil {
			return err
		}
		if len(ids) > 0 {
			next := ids[len(ids)-1]
			if err := tx.Exec("INSERT OR IGNORE INTO message_search_docs(message_id) SELECT id FROM messages WHERE id>? AND id<=?", after, next).Error; err != nil {
				return err
			}
			after = next
		}
		done = len(ids) < 64
		return tx.Exec("UPDATE message_search_progress SET after_id=?,finished=? WHERE id=1", after, done).Error
	})
	return done, err
}

type MessageSearchCursor struct {
	Row       int64  `json:"row"`
	Offset    int64  `json:"offset,omitempty"`
	MessageID string `json:"messageId,omitempty"`
}
type MessageSearchHit struct {
	SessionID string `json:"sessionId"`
	Title     string `json:"title"`
	Sequence  int64  `json:"sequence"`
	Role      string `json:"role"`
	Snippet   string `json:"snippet"`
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
	Row, Sequence, OutputBytes                 int64
	SessionID, Title, Role, Content, ID, RunID string
	OutputTurn                                 int32
}

func (s *Store) SearchMessages(ctx context.Context, q MessageSearchQuery) (MessageSearchPage, error) {
	q.Query = strings.ToLower(strings.TrimSpace(q.Query))
	out := MessageSearchPage{Matches: []MessageSearchHit{}}
	if !utf8.ValidString(q.Query) || q.Query == "" || len(q.Query) > 256 || strings.ContainsRune(q.Query, 0) || q.Limit < 1 || q.Limit > 20 || q.Cursor.Row < 0 || q.Cursor.Offset < 0 || q.Cursor.Offset > 0 && (q.Cursor.Row == 0 || q.Cursor.MessageID == "") {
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
		short := utf8.RuneCountInString(q.Query) < 3
		var indexed bool
		if !short {
			if err := view.orm.WithContext(ctx).Raw("SELECT finished FROM message_search_progress WHERE id=1").Row().Scan(&indexed); err != nil {
				return err
			}
		}
		// Scan fallback is bounded even when a term has no hits. A continuation
		// can advance past a window without returning any visible matches.
		var floor int64
		if short || !indexed {
			if err := view.orm.WithContext(ctx).Raw(`SELECT COALESCE((SELECT rowid FROM messages WHERE rowid<=? ORDER BY rowid DESC LIMIT 1 OFFSET 4095),0)`, q.Cursor.Row).Row().Scan(&floor); err != nil {
				return err
			}
		}
		fields := `SELECT m.rowid rid,m.id,m.session_id,m.sequence,m.content,m.role,m.run_id,m.output_bytes,m.output_turn FROM messages m`
		within := `m.rowid BETWEEN ? AND ?`
		candidates := fields + ` WHERE ` + within + ` AND ` + chunkedSearchBody
		args := []any{floor, q.Cursor.Row}
		if short {
			candidates += ` UNION ` + fields + ` WHERE ` + within + ` AND vista_contains(m.content,?)`
			args = append(args, floor, q.Cursor.Row, q.Query)
		} else {
			pattern := `"` + strings.ReplaceAll(q.Query, `"`, `""`) + `"`
			candidates += ` UNION ` + fields + ` JOIN message_search_docs d ON d.message_id=m.id
 JOIN message_search_fts ON message_search_fts.rowid=d.id WHERE message_search_fts MATCH ? AND ` + within
			args = append(args, pattern, floor, q.Cursor.Row)
			if !indexed {
				candidates += ` UNION ` + fields + ` WHERE ` + within + ` AND NOT EXISTS(SELECT 1 FROM message_search_docs d WHERE d.message_id=m.id) AND vista_contains(m.content,?)`
				args = append(args, floor, q.Cursor.Row, q.Query)
			}
		}
		// Resolve candidates through the same active branch view as read_session.
		// Prefer the owner when several visible branches inherit one message.
		query := `WITH candidates AS MATERIALIZED (` + candidates + `
 ), visible AS (
 SELECT c.*,v.session_id visible_id,ROW_NUMBER() OVER(PARTITION BY c.rid ORDER BY (v.session_id=c.session_id) DESC,v.session_id) preferred
 FROM candidates c JOIN history_messages v ON v.id=c.id WHERE (?='' OR v.session_id=?) AND (?<=0 OR v.session_id<>? OR v.sequence<?)
 ) SELECT v.rid AS row,v.id,v.visible_id AS session_id,COALESCE(root.title,s.title) AS title,v.sequence,v.role,v.run_id,v.content,v.output_bytes,v.output_turn
 FROM visible v JOIN sessions s ON s.id=v.visible_id LEFT JOIN conversation_branches b ON b.branch_id=s.id LEFT JOIN sessions root ON root.id=b.root_id
 WHERE v.preferred=1 ORDER BY v.rid DESC LIMIT 33`
		var rows []searchRow
		args = append(args, q.Session, q.Session, q.CurrentBefore, q.Current, q.CurrentBefore)
		if err := view.orm.WithContext(ctx).Raw(query, args...).Scan(&rows).Error; err != nil {
			return err
		}
		budget := int64(512 << 10)
		for i, row := range rows {
			if i == 32 || len(out.Matches) == q.Limit {
				out.Next = &MessageSearchCursor{Row: row.Row}
				break
			}
			var snippet string
			var found bool
			if row.OutputTurn > 0 && row.OutputBytes > int64(len(row.Content)) {
				offset := int64(0)
				if row.Row == q.Cursor.Row && row.ID == q.Cursor.MessageID {
					offset = q.Cursor.Offset
				}
				if offset >= row.OutputBytes {
					continue
				}
				for offset < row.OutputBytes {
					if budget <= 0 {
						out.Next = &MessageSearchCursor{Row: row.Row, Offset: offset, MessageID: row.ID}
						return nil
					}
					page, err := readModelOutputPage(ctx, view.orm, row.SessionID, row.RunID, row.OutputTurn, offset, min(MaxModelOutputPageBytes, int(row.OutputBytes-offset)), false)
					if err != nil {
						return err
					}
					if page.NextOffset <= offset {
						return ErrModelOutputRange
					}
					budget -= int64(len(page.Content))
					snippet, found = messageSearchSnippet(page.Content, q.Query)
					if found || page.NextOffset >= row.OutputBytes {
						break
					}
					// Retain enough Unicode characters at the next page boundary for a term
					// split between chunks; use byte offsets on UTF-8 boundaries.
					keep := utf8.RuneCountInString(q.Query) - 1
					next := page.NextOffset
					for j := len(page.Content); j > 0 && keep > 0; keep-- {
						_, n := utf8.DecodeLastRuneInString(page.Content[:j])
						j -= n
						next -= int64(n)
					}
					if next <= offset {
						return ErrModelOutputRange
					}
					offset = next
				}
			} else {
				snippet, found = messageSearchSnippet(row.Content, q.Query)
			}
			if found {
				out.Matches = append(out.Matches, MessageSearchHit{row.SessionID, row.Title, row.Sequence, row.Role, snippet})
			}
		}
		if out.Next == nil && floor > 1 {
			out.Next = &MessageSearchCursor{Row: floor - 1}
		}
		return nil
	})
	return out, err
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
