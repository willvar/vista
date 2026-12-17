package store

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	"vista/internal/workerproto"
)

func requireReportSearchOK(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func startSearchReport(t *testing.T, s *Store, session, run, task string, turn int32, body string) workerproto.Result {
	t.Helper()
	ctx := t.Context()
	r := workerproto.Result{RunID: run, Kind: "agent_task", TaskID: task, ParentTaskID: "main", Depth: 1,
		Task: &workerproto.AgentTask{ID: task, ParentID: "main", Status: "started", Join: "detached", Title: "unsearchable task assignment"}}
	e, err := s.RecordAgentTask(ctx, session, r)
	requireReportSearchOK(t, err)
	if e == nil {
		t.Fatal("task was not started")
	}
	for rest := body; rest != ""; {
		n := min(2048, len(rest))
		for n < len(rest) && !utf8.RuneStart(rest[n]) {
			n--
		}
		e, err := s.AppendModelDelta(ctx, session, run, turn, 1, rest[:n], task, "main")
		requireReportSearchOK(t, err)
		if e == nil {
			t.Fatal("output was not persisted")
		}
		rest = rest[n:]
	}
	r.Task.Status, r.Task.Report = "succeeded", &workerproto.OutputRef{RunID: run, Turn: turn, Bytes: int64(len(body))}
	return r
}

func publishSearchReport(t *testing.T, s *Store, session string, r workerproto.Result) Event {
	t.Helper()
	e, err := s.RecordAgentTask(t.Context(), session, r)
	requireReportSearchOK(t, err)
	if e == nil {
		t.Fatal("report was not published")
	}
	return *e
}

func TestReportSearchUsesPublicationAndVisibleBranchHistory(t *testing.T) {
	ctx := t.Context()
	s, err := Open(filepath.Join(t.TempDir(), "vista.db"))
	requireReportSearchOK(t, err)
	defer s.Close()
	const root, branch = "root", "12345678-0000-4000-8000-000000000001"
	_, err = s.Create(ctx, root, "Conversation title")
	requireReportSearchOK(t, err)
	_, _, err = s.BeginRun(ctx, root, "first", "first-input", "ordinary user prompt")
	requireReportSearchOK(t, err)
	const body = "Reference: 短词 and \"ÄRCHIVE\".\nFull saved report."
	r := startSearchReport(t, s, root, "first", "child", 3, body)
	_, err = s.AppendModelDelta(ctx, root, "first", 2, 1, "unsearchable child draft", r.TaskID, "main")
	requireReportSearchOK(t, err)
	_, err = s.AppendRunEvent(ctx, root, "first", "model_reasoning_delta", map[string]any{
		"runId": "first", "taskId": r.TaskID, "turn": 3, "content": "unsearchable reasoning",
	}, r.TaskID)
	requireReportSearchOK(t, err)
	_, err = s.AppendRunEvent(ctx, root, "first", "tool", map[string]any{
		"runId": "first", "taskId": r.TaskID, "status": "succeeded", "content": "unsearchable tool result",
	}, r.TaskID)
	requireReportSearchOK(t, err)

	check := func(term, scope, hitSession string, before, sequence int64, groups int) {
		t.Helper()
		p, err := s.SearchMessages(ctx, MessageSearchQuery{Query: term, Session: scope, Current: root, CurrentBefore: before, Limit: 4})
		requireReportSearchOK(t, err)
		if hitSession == "" && len(p.Matches) != 0 || hitSession != "" && (len(p.Matches) != 1 || p.Matches[0].SessionID != hitSession ||
			p.Matches[0].Sequence != sequence || p.Matches[0].Role != "assistant" || p.Matches[0].Report == nil || p.Matches[0].Title != "Conversation title" ||
			!strings.Contains(strings.ToLower(p.Matches[0].Snippet), strings.ToLower(term))) {
			t.Fatalf("search for %q: %+v", term, p)
		}
		page, err := s.SessionPage(ctx, Pagination{}, SessionSearch{Text: term})
		requireReportSearchOK(t, err)
		if page.Total != groups || len(page.Items) != groups || groups != 0 && page.Items[0].ID != root {
			t.Fatalf("session groups for %q: %+v", term, page)
		}
	}
	check("短词", root, "", 0, 0, 0) // Streamed text is not yet a reply.
	published := publishSearchReport(t, s, root, r)
	var indexed bool
	requireReportSearchOK(t, s.orm.Raw(`SELECT EXISTS(SELECT 1 FROM message_search_fts WHERE rowid<0 AND message_search_fts MATCH ?)`, `"""ärchive"""`).Row().Scan(&indexed))
	if !indexed {
		t.Fatal("short report wasn't indexed in the publication transaction")
	}
	check(`"ÄRCHIVE"`, root, root, 0, published.Sequence, 1)
	check("短词", root, "", published.Sequence, 0, 1)
	check("短词", root, root, published.Sequence+1, published.Sequence, 1)
	check("unsearchable", "", "", 0, 0, 0)
	// The next input and fork cut fall after the bytes but before publication.
	const lateBody = "Only the root sees LateReport initially."
	late := startSearchReport(t, s, root, "first", "late-child", 4, lateBody)
	_, err = s.FinishRun(ctx, root, "first", "first-answer", "succeeded", "ordinary first reply")
	requireReportSearchOK(t, err)
	cut, _, err := s.BeginRun(ctx, root, "second", "second-input", "ordinary next prompt")
	requireReportSearchOK(t, err)
	_, err = s.FinishRun(ctx, root, "second", "second-answer", "succeeded", "ordinary next reply")
	requireReportSearchOK(t, err)
	later := publishSearchReport(t, s, root, late) // Detached report, after the parent finish.
	_, err = s.Fork(ctx, root, branch, cut.ID)
	requireReportSearchOK(t, err)
	check("短词", "", root, 0, published.Sequence, 1) // De-duplicate the inherited report.
	check("短词", branch, branch, 0, published.Sequence, 1)
	output, err := s.ReadFullModelOutput(ctx, branch, "first", 3)
	requireReportSearchOK(t, err)
	if !output.Complete || output.Content != body {
		t.Fatalf("inherited report changed: %+v", output)
	}
	draft, err := s.ReadFullModelOutput(ctx, branch, "first", 4)
	requireReportSearchOK(t, err)
	if draft.Complete || draft.Content != lateBody {
		t.Fatalf("branch fixture should retain only the draft bytes: %+v", draft)
	}
	check("latereport", branch, "", 0, 0, 1)
	check("latereport", root, root, 0, later.Sequence, 1)
	_, _, change, err := s.HistoryDraft(ctx, root, cut.ID)
	requireReportSearchOK(t, err)
	removed, _, err := s.WithdrawInPlace(ctx, root, cut.ID, change)
	requireReportSearchOK(t, err)
	check("latereport", "", "", 0, 0, 0)
	point, err := s.Checkpoint(ctx, root)
	requireReportSearchOK(t, err)
	_, err = s.RestoreHistoryVersion(ctx, root, removed.Sequence, &point.ThroughSequence)
	requireReportSearchOK(t, err)
	check("latereport", "", root, 0, later.Sequence, 1)
	_, err = s.DeleteConversation(ctx, root, []string{branch, root})
	requireReportSearchOK(t, err)
	check("短词", "", "", 0, 0, 0)
	check("latereport", "", "", 0, 0, 0)
	var docs int
	requireReportSearchOK(t, s.orm.Raw(`SELECT COUNT(*) FROM message_search_fts WHERE rowid<0`).Row().Scan(&docs))
	if docs != 0 {
		t.Fatalf("%d report postings left after deletion", docs)
	}
}

func TestReportSearchBackfillsOldPublications(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "legacy.db")
	s, err := Open(path)
	requireReportSearchOK(t, err)
	t.Cleanup(func() { s.Close() })
	_, err = s.Create(ctx, "s", "Old conversation")
	requireReportSearchOK(t, err)
	_, _, err = s.BeginRun(ctx, "s", "old", "input", "ordinary indexed message")
	requireReportSearchOK(t, err)
	done, err := s.BackfillMessageSearch(ctx)
	if err != nil || !done {
		t.Fatalf("empty report backfill: %v %v", done, err)
	}
	var messageMarker string
	requireReportSearchOK(t, s.orm.Raw(`SELECT after_id FROM message_search_progress WHERE finished=1`).Row().Scan(&messageMarker))
	// Write old durable events without the new index/marker, then reopen.
	for _, statement := range []string{
		"DROP TRIGGER message_search_insert_report", "DROP TABLE message_search_report_docs", "DROP TABLE message_search_report_progress",
		"DROP VIEW message_search_reports", "DROP INDEX message_search_reports_by_event",
	} {
		requireReportSearchOK(t, s.orm.Exec(statement).Error)
	}
	for i := 1; i <= 9; i++ {
		r := startSearchReport(t, s, "s", "old", fmt.Sprintf("child-%d", i), int32(i), fmt.Sprintf("历史 backfill-token-%02d", i))
		publishSearchReport(t, s, "s", r)
	}
	requireReportSearchOK(t, s.Close())
	s, err = Open(path)
	requireReportSearchOK(t, err)
	check := func(term string) {
		t.Helper()
		p, err := s.SearchMessages(ctx, MessageSearchQuery{Query: term, Limit: 2})
		requireReportSearchOK(t, err)
		if len(p.Matches) != 1 || p.Matches[0].Report == nil || !strings.Contains(p.Matches[0].Snippet, term) || p.Next != nil {
			t.Fatalf("search for %q: %+v", term, p)
		}
		groups, err := s.SessionPage(ctx, Pagination{}, SessionSearch{Text: term})
		requireReportSearchOK(t, err)
		if groups.Total != 1 || len(groups.Items) != 1 || groups.Items[0].ID != "s" {
			t.Fatalf("session groups for %q: %+v", term, groups)
		}
	}
	check("backfill-token-09") // The report fallback works before any postings exist.
	done, err = s.BackfillMessageSearch(ctx)
	if err != nil || done {
		t.Fatalf("backfill should yield after one bounded report batch: %v %v", done, err)
	}
	check("backfill-token-01") // Indexed while the backfill is unfinished.
	check("backfill-token-09") // Not yet indexed.
	live := startSearchReport(t, s, "s", "old", "live-child", 20, "live-index-marker")
	publishSearchReport(t, s, "s", live)
	done, err = s.BackfillMessageSearch(ctx)
	if err != nil || !done {
		t.Fatalf("final report backfill: %v %v", done, err)
	}
	check("backfill-token-09")
	check("live-index-marker")
	var count int
	requireReportSearchOK(t, s.orm.Raw(`SELECT COUNT(*) FROM message_search_fts WHERE rowid<0 AND message_search_fts MATCH ?`, `"backfill-token"`).Row().Scan(&count))
	if count != 9 {
		t.Fatalf("got %d FTS results for nine old reports", count)
	}
	var after string
	requireReportSearchOK(t, s.orm.Raw(`SELECT after_id FROM message_search_progress WHERE finished=1`).Row().Scan(&after))
	if after != messageMarker {
		t.Fatalf("existing message marker changed: %q to %q", messageMarker, after)
	}
}

func TestReportSearchContinuesThroughLongUnicodeBody(t *testing.T) {
	ctx := t.Context()
	s, err := Open(filepath.Join(t.TempDir(), "vista.db"))
	requireReportSearchOK(t, err)
	defer s.Close()
	_, err = s.Create(ctx, "s", "Long report")
	requireReportSearchOK(t, err)
	old, _, err := s.BeginRun(ctx, "s", "r", "input", "普通尾词")
	requireReportSearchOK(t, err)
	// Put the first term across a model-output page and the second past an
	// entire tool-search budget. The latter has too few runes for FTS.
	body := strings.Repeat("x", MaxModelOutputPageBytes-3) + "跨界Λambda" + strings.Repeat("界", (512<<10)/3) + "末梢尾词"
	published := publishSearchReport(t, s, "s", startSearchReport(t, s, "s", "r", "child", 1, body))
	for _, needle := range []string{"跨界λambda", "末梢"} {
		p, err := s.SessionPage(ctx, Pagination{}, SessionSearch{Text: needle})
		requireReportSearchOK(t, err)
		if p.Total != 1 || len(p.Items) != 1 || p.Items[0].ID != "s" {
			t.Fatalf("session groups for %q: %+v", needle, p)
		}
	}
	cross, err := s.SearchMessages(ctx, MessageSearchQuery{Query: "跨界λambda", Limit: 1})
	requireReportSearchOK(t, err)
	if len(cross.Matches) != 1 || !strings.Contains(cross.Matches[0].Snippet, "跨界Λambda") {
		t.Fatalf("cross-page match: %+v", cross)
	}
	q := MessageSearchQuery{Query: "尾词", Limit: 1}
	p, err := s.SearchMessages(ctx, q)
	requireReportSearchOK(t, err)
	if len(p.Matches) != 1 || p.Matches[0].Sequence != old.Sequence || p.Matches[0].Report != nil || p.Next == nil || p.Next.ReportOrigin != "s" {
		t.Fatalf("message-to-report continuation: %+v", p)
	}
	q.Cursor = *p.Next
	p, err = s.SearchMessages(ctx, q)
	requireReportSearchOK(t, err)
	if len(p.Matches) != 0 || p.Next == nil || p.Next.Row != published.Sequence || p.Next.ReportOrigin != "s" || p.Next.Offset <= 0 {
		t.Fatalf("long report must yield a cursor even on an empty page: %+v", p)
	}
	q.Cursor = *p.Next
	p, err = s.SearchMessages(ctx, q)
	requireReportSearchOK(t, err)
	if len(p.Matches) != 1 || p.Matches[0].Sequence != published.Sequence || p.Matches[0].Report == nil ||
		p.Matches[0].Report.Bytes != int64(len(body)) || !strings.Contains(p.Matches[0].Snippet, "尾词") || p.Next != nil {
		t.Fatalf("missing canonical tail: %+v", p)
	}
}
