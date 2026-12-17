package store

import (
	"context"
	"database/sql"
	"errors"
	"unicode/utf8"

	"gorm.io/gorm"
)

// A publication is the terminal child event, not the task projection or a
// streamed turn. Artifact and path references aren't conversation text.
const reportEvent = `kind='agent_task'
 AND json_extract(data,'$.task.status') IN ('succeeded','failed','canceled','interrupted')
 AND json_extract(data,'$.task.id') NOT IN ('','main')
 AND json_extract(data,'$.task.report.runId')=json_extract(data,'$.runId')
 AND json_extract(data,'$.task.report.runId')<>''
 AND json_type(data,'$.task.report.turn')='integer' AND json_extract(data,'$.task.report.turn') BETWEEN 1 AND 2147483647
 AND json_type(data,'$.task.report.bytes')='integer' AND json_extract(data,'$.task.report.bytes')>0
 AND COALESCE(json_extract(data,'$.task.report.artifactId'),'')=''
 AND COALESCE(json_extract(data,'$.task.report.outputPath'),'')=''`

const reportBytes = `json_extract(data,'$.task.report.bytes')`

// Larger bodies stay in the bounded output-page search path.
const reportChunked = `(` + reportBytes + `>8192)`

var reportSearchSchema = []string{
	`CREATE VIEW IF NOT EXISTS message_search_reports AS
 SELECT session_id AS origin_id,sequence,json_extract(data,'$.task.report.runId') AS run_id,
 json_extract(data,'$.task.id') AS task_id,json_extract(data,'$.task.report.turn') AS output_turn,
 ` + reportBytes + ` AS output_bytes,` + reportChunked + ` AS chunked FROM events WHERE ` + reportEvent,
	// Seek both the bounded short-output backfill and the large-output fallback.
	`CREATE INDEX IF NOT EXISTS message_search_reports_by_event ON events(` + reportChunked + `,session_id,sequence) WHERE ` + reportEvent,
	`CREATE TABLE IF NOT EXISTS message_search_report_docs (
 id INTEGER PRIMARY KEY, origin_id TEXT NOT NULL, sequence INTEGER NOT NULL, UNIQUE(origin_id,sequence),
 FOREIGN KEY(origin_id,sequence) REFERENCES events(session_id,sequence) ON DELETE CASCADE)`,
	`CREATE TABLE IF NOT EXISTS message_search_report_progress (
 id INTEGER PRIMARY KEY CHECK(id=1), after_origin TEXT NOT NULL, after_sequence INTEGER NOT NULL, finished INTEGER NOT NULL)`,
	`INSERT OR IGNORE INTO message_search_report_progress VALUES(1,'',0,0)`,
	// Negative FTS rowids keep the existing message IDs and index intact.
	`CREATE TRIGGER IF NOT EXISTS message_search_add_report AFTER INSERT ON message_search_report_docs BEGIN
 INSERT INTO message_search_fts(rowid,body)
 SELECT -new.id,vista_fold(group_concat(json_extract(e.data,'$.content'),'' ORDER BY c.offset))
 FROM message_search_reports r CROSS JOIN model_output_chunks c CROSS JOIN events e
 WHERE r.origin_id=new.origin_id AND r.sequence=new.sequence AND r.chunked=0
 AND c.session_id=r.origin_id AND c.run_id=r.run_id AND c.turn=r.output_turn AND c.offset<r.output_bytes AND c.event_sequence<r.sequence
 AND e.session_id=c.session_id AND e.sequence=c.event_sequence AND e.kind='model_delta'
 AND json_extract(e.data,'$.taskId')=r.task_id AND json_extract(e.data,'$.purpose') IS NULL
 HAVING SUM(c.length)=MAX(r.output_bytes);
 END`,
	`CREATE TRIGGER IF NOT EXISTS message_search_remove_report AFTER DELETE ON message_search_report_docs BEGIN
 DELETE FROM message_search_fts WHERE rowid=-old.id;
 END`,
	`CREATE TRIGGER IF NOT EXISTS message_search_insert_report AFTER INSERT ON events WHEN new.kind='agent_task' BEGIN
 INSERT INTO message_search_report_docs(origin_id,sequence) SELECT origin_id,sequence FROM message_search_reports
 WHERE origin_id=new.session_id AND sequence=new.sequence AND chunked=0;
 END`,
}

type reportSearchKey struct {
	OriginID string
	Sequence int64
}

func backfillReportSearch(tx *gorm.DB) (bool, error) {
	var after reportSearchKey
	var done bool
	if err := tx.Raw(`SELECT after_origin,after_sequence,finished FROM message_search_report_progress WHERE id=1`).Row().Scan(&after.OriginID, &after.Sequence, &done); err != nil || done {
		return done, err
	}
	const batch = 8
	var keys []reportSearchKey
	if err := tx.Raw(`SELECT origin_id,sequence FROM message_search_reports
 WHERE chunked=0 AND (origin_id,sequence)>(?,?) ORDER BY origin_id,sequence LIMIT ?`, after.OriginID, after.Sequence, batch).Scan(&keys).Error; err != nil {
		return false, err
	}
	if len(keys) > 0 {
		next := keys[len(keys)-1]
		if err := tx.Exec(`INSERT OR IGNORE INTO message_search_report_docs(origin_id,sequence)
 SELECT origin_id,sequence FROM message_search_reports
 WHERE chunked=0 AND (origin_id,sequence)>(?,?) AND (origin_id,sequence)<=(?,?)`,
			after.OriginID, after.Sequence, next.OriginID, next.Sequence).Error; err != nil {
			return false, err
		}
		after = next
	}
	done = len(keys) < batch
	return done, tx.Exec(`UPDATE message_search_report_progress SET after_origin=?,after_sequence=?,finished=? WHERE id=1`, after.OriginID, after.Sequence, done).Error
}

func reportSearchIndexed(tx *gorm.DB, needle string) (indexed bool, err error) {
	if utf8.RuneCountInString(needle) >= 3 {
		err = tx.Raw(`SELECT finished FROM message_search_report_progress WHERE id=1`).Row().Scan(&indexed)
	}
	return indexed, err
}

// Lower is the first key outside the current scan window; upper is inclusive.
func reportSearchBounds(lower, upper reportSearchKey) (string, []any) {
	within := ""
	var args []any
	if lower.OriginID != "" {
		within += ` AND (r.origin_id,r.sequence)>(?,?)`
		args = append(args, lower.OriginID, lower.Sequence)
	}
	if upper.OriginID != "" {
		within += ` AND (r.origin_id,r.sequence)<=(?,?)`
		args = append(args, upper.OriginID, upper.Sequence)
	}
	return within, args
}

const reportCandidateKeys = `SELECT r.origin_id,r.sequence FROM message_search_reports r`

func reportSearchCandidates(needle string, indexed bool, lower, upper reportSearchKey) (string, []any) {
	within, bounds := reportSearchBounds(lower, upper)
	large := reportCandidateKeys + ` WHERE r.chunked=1` + within
	small := reportCandidateKeys + ` WHERE r.chunked=0` + within
	args := append([]any(nil), bounds...)
	if utf8.RuneCountInString(needle) < 3 {
		return large + ` UNION ALL ` + small, append(args, bounds...)
	}
	query := large + ` UNION ALL
 SELECT r.origin_id,r.sequence FROM message_search_fts
 CROSS JOIN message_search_report_docs r ON r.id=-message_search_fts.rowid WHERE message_search_fts MATCH ?` + within
	args = append(append(args, messageSearchPattern(needle)), bounds...)
	if !indexed {
		query += ` UNION ALL ` + small + `
 AND NOT EXISTS(SELECT 1 FROM message_search_report_docs d WHERE d.origin_id=r.origin_id AND d.sequence=r.sequence)`
		args = append(args, bounds...)
	}
	return query, args
}

// Agent task events follow the live and frozen ranges of history_events
// without additional kind-specific exclusions. Anchor the report by origin
// as well as sequence. A turn is append-only and belongs to one task; check
// its first chunk and saved endpoint before using the visible output reader.
// For split history, require the earlier chunks in other active intervals.
const visibleReportSearchCandidates = `, reports AS MATERIALIZED (
 SELECT r.*,first.event_sequence AS first_sequence
 FROM candidates k CROSS JOIN message_search_reports r CROSS JOIN model_output_chunks first CROSS JOIN events e
 WHERE r.origin_id=k.origin_id AND r.sequence=k.sequence
 AND first.session_id=r.origin_id AND first.run_id=r.run_id AND first.turn=r.output_turn AND first.offset=0
 AND e.session_id=first.session_id AND e.sequence=first.event_sequence AND e.kind='model_delta'
 AND json_extract(e.data,'$.taskId')=r.task_id AND json_extract(e.data,'$.purpose') IS NULL
 AND (SELECT c.offset+c.length=r.output_bytes AND c.event_sequence<r.sequence FROM model_output_chunks c
 WHERE c.session_id=r.origin_id AND c.run_id=r.run_id AND c.turn=r.output_turn ORDER BY c.offset DESC LIMIT 1)
 ), ranges AS (
 SELECT r.*,r.origin_id AS session_id,COALESCE(l.from_sequence,1) AS range_start
 FROM reports r LEFT JOIN live_history_starts l ON l.session_id=r.origin_id
 WHERE r.sequence>=COALESCE(l.from_sequence,1)
 UNION ALL
 SELECT r.*,b.branch_id,b.from_sequence FROM reports r JOIN frozen_history_ranges b ON b.source_id=r.origin_id
 WHERE r.sequence>=b.from_sequence AND r.sequence<b.before_sequence
 ), visible AS (
 SELECT DISTINCT r.origin_id,r.sequence,r.session_id,r.run_id,r.output_turn,r.output_bytes FROM ranges r
 WHERE r.first_sequence>=r.range_start OR NOT EXISTS(
  SELECT 1 FROM model_output_chunks c WHERE c.session_id=r.origin_id AND c.run_id=r.run_id AND c.turn=r.output_turn
  AND c.event_sequence<r.range_start
  AND NOT (c.session_id=r.session_id AND c.event_sequence>=COALESCE((SELECT from_sequence FROM live_history_starts WHERE session_id=r.session_id),1))
  AND NOT EXISTS(SELECT 1 FROM frozen_history_ranges b WHERE b.branch_id=r.session_id AND b.source_id=c.session_id
   AND c.event_sequence>=b.from_sequence AND c.event_sequence<b.before_sequence))
 )`

func searchReportRows(tx *gorm.DB, q MessageSearchQuery) ([]searchRow, *MessageSearchCursor, error) {
	indexed, err := reportSearchIndexed(tx, q.Query)
	if err != nil {
		return nil, nil, err
	}
	upper := reportSearchKey{q.Cursor.ReportOrigin, q.Cursor.Row}
	var lower reportSearchKey
	if !indexed {
		within, args := reportSearchBounds(reportSearchKey{}, upper)
		window := reportCandidateKeys + ` WHERE r.chunked=1` + within + ` UNION ALL ` + reportCandidateKeys + ` WHERE r.chunked=0` + within
		err := tx.Raw(window+` ORDER BY origin_id DESC,sequence DESC LIMIT 1 OFFSET 4096`, append(args, args...)...).Row().Scan(&lower.OriginID, &lower.Sequence)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return nil, nil, err
		}
	}
	candidates, args := reportSearchCandidates(q.Query, indexed, lower, upper)
	query := `WITH candidates AS MATERIALIZED (` + candidates + `)` + visibleReportSearchCandidates + `, ranked AS (
 SELECT v.*,ROW_NUMBER() OVER(PARTITION BY v.origin_id,v.sequence ORDER BY (v.session_id=v.origin_id) DESC,v.session_id) AS preferred
 FROM visible v WHERE (?='' OR v.session_id=?) AND (?<=0 OR v.session_id<>? OR v.sequence<?)
 ) SELECT v.sequence AS row,v.sequence,v.origin_id,v.session_id,'assistant' AS role,v.run_id,v.output_turn,v.output_bytes,
 COALESCE(root.title,s.title) AS title FROM ranked v JOIN sessions s ON s.id=v.session_id
 LEFT JOIN conversation_branches b ON b.branch_id=s.id LEFT JOIN sessions root ON root.id=b.root_id
 WHERE v.preferred=1 ORDER BY v.origin_id DESC,v.sequence DESC LIMIT 33`
	var rows []searchRow
	args = append(args, q.Session, q.Session, q.CurrentBefore, q.Current, q.CurrentBefore)
	if err := tx.Raw(query, args...).Scan(&rows).Error; err != nil {
		return nil, nil, err
	}
	var next *MessageSearchCursor
	if lower.OriginID != "" {
		next = &MessageSearchCursor{Row: lower.Sequence, ReportOrigin: lower.OriginID}
	}
	return rows, next, nil
}

func searchReportGroups(ctx context.Context, tx *gorm.DB, needle string, seen map[string]bool) ([]string, error) {
	indexed, err := reportSearchIndexed(tx, needle)
	if err != nil {
		return nil, err
	}
	candidates, args := reportSearchCandidates(needle, indexed, reportSearchKey{}, reportSearchKey{})
	var rows []struct {
		RootID, SessionID, RunID string
		OutputTurn               int32
		OutputBytes              int64
	}
	err = tx.Raw(`WITH candidates AS MATERIALIZED (`+candidates+`)`+visibleReportSearchCandidates+`
 SELECT COALESCE(b.root_id,v.session_id) AS root_id,MIN(v.session_id) AS session_id,v.run_id,v.output_turn,v.output_bytes
 FROM visible v LEFT JOIN conversation_branches b ON b.branch_id=v.session_id
 GROUP BY COALESCE(b.root_id,v.session_id),v.origin_id,v.sequence`, args...).Scan(&rows).Error
	if err != nil {
		return nil, err
	}
	var roots []string
	for _, match := range rows {
		if seen[match.RootID] {
			continue
		}
		row := searchRow{SessionID: match.SessionID, RunID: match.RunID, OutputTurn: match.OutputTurn, OutputBytes: match.OutputBytes}
		_, found, _, err := row.searchOutput(ctx, tx, needle, 0, nil)
		if err != nil {
			return nil, err
		}
		if found {
			seen[match.RootID] = true
			roots = append(roots, match.RootID)
		}
	}
	return roots, nil
}
