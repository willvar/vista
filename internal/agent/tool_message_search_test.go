package agent

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"vista/internal/appdirs"
	"vista/internal/store"
	"vista/internal/workerproto"
)

func TestSearchMessagesPublishedReportReadRef(t *testing.T) {
	open := func(config string) *store.Store {
		t.Helper()
		state := filepath.Join(config, "state")
		if err := os.MkdirAll(state, 0700); err != nil {
			t.Fatal(err)
		}
		s, err := store.Open(filepath.Join(state, "vista.db"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { s.Close() })
		return s
	}
	config := t.TempDir()
	ctx := appdirs.WithConfigDir(t.Context(), config)
	s := open(config)
	const session = "00000000-0000-4000-8000-000000000011"
	const run = "child-run"
	if _, err := s.Create(ctx, session, "Saved conversation"); err != nil {
		t.Fatal(err)
	}
	input, _, err := s.BeginRun(ctx, session, run, "prompt", "Searchable report marker (user)")
	if err != nil {
		t.Fatal(err)
	}
	r := workerproto.Result{RunID: run, TaskID: "child", ParentTaskID: "main", Kind: "agent_task", Depth: 1,
		Task: &workerproto.AgentTask{ID: "child", ParentID: "main", Status: "started"}}
	if _, err = s.RecordAgentTask(ctx, session, r); err != nil {
		t.Fatal(err)
	}
	var report strings.Builder
	for _, part := range []string{"Published: Searchable report marker. 研究记录\n", strings.Repeat("🧪", 500),
		strings.Repeat("界", 650), strings.Repeat("界", 650), strings.Repeat("🧪", 500), strings.Repeat("界", 650), "\nLast line."} {
		if _, err := s.AppendModelDelta(ctx, session, run, 2, 1, part, r.TaskID, r.ParentTaskID); err != nil {
			t.Fatal(err)
		}
		report.WriteString(part)
	}
	r.Task.Status = "succeeded"
	r.Task.Report = &workerproto.OutputRef{RunID: run, Turn: 2, Bytes: int64(report.Len())}
	publication, err := s.RecordAgentTask(ctx, session, r)
	if err != nil || publication == nil {
		t.Fatalf("report publication: %+v %v", publication, err)
	}
	if _, err := s.FinishRun(ctx, session, run, "answer", "succeeded", "Ordinary answer"); err != nil {
		t.Fatal(err)
	}
	if err := s.SetOpen(ctx, session, false); err != nil {
		t.Fatal(err)
	}
	worker := &toolRuntime{parent: workerproto.Command{SessionID: "source", MessageSequence: 1}}
	const query = `"query":"SEARCHABLE REPORT MARKER","sessionId":"` + session + `","limit":1`
	first, err := worker.execute(ctx, scriptedToolCall("find-first", "search_messages", `{`+query+`}`))
	type result struct {
		Matches []struct {
			SessionID, Role, Snippet, ReadRef string
			Sequence                          int64
		}
		NextCursor json.RawMessage
	}
	var firstPage result
	if err != nil || json.Unmarshal([]byte(first), &firstPage) != nil || len(firstPage.Matches) != 1 || len(firstPage.NextCursor) == 0 ||
		firstPage.Matches[0].Sequence != input.Sequence || firstPage.Matches[0].ReadRef != session+"/message/1/0" {
		t.Fatalf("ordinary message page with report pending: %s %v", first, err)
	}
	withCursor := `{` + query + `,"cursor":` + string(firstPage.NextCursor) + `}`
	second, err := worker.execute(ctx, scriptedToolCall("find-report", "search_messages", withCursor))
	var reportPage result
	if err != nil || json.Unmarshal([]byte(second), &reportPage) != nil || len(reportPage.Matches) != 1 || len(reportPage.NextCursor) != 0 {
		t.Fatalf("report page: %s %v", second, err)
	}
	hit := reportPage.Matches[0]
	if hit.SessionID != session || hit.Role != "assistant" || hit.Sequence != publication.Sequence ||
		!strings.Contains(hit.Snippet, "Searchable report marker") || hit.ReadRef != session+"/output/child-run/2/0" || strings.Contains(second, `"report":`) {
		t.Fatalf("report hit: %s", second)
	}
	readHistoryText(t, ctx, worker, hit.ReadRef, report.String())

	current := &toolRuntime{parent: workerproto.Command{SessionID: session, MessageSequence: publication.Sequence}}
	if out, err := current.execute(ctx, scriptedToolCall("current-bound", "search_messages", withCursor)); err != nil || out != `{"matches":[]}` {
		t.Fatalf("search continuation disclosed a report at the current cutoff: %s %v", out, err)
	}
	other := t.TempDir()
	open(other)
	otherCtx := appdirs.WithConfigDir(t.Context(), other)
	if out, err := worker.execute(otherCtx, scriptedToolCall("other-workspace", "search_messages", `{"query":"SEARCHABLE REPORT MARKER"}`)); err != nil || out != `{"matches":[]}` {
		t.Fatalf("search disclosed another workspace: %s %v", out, err)
	}
	if _, err := worker.execute(otherCtx, scriptedToolCall("other-ref", "read_session", readSessionArguments(hit.ReadRef))); err == nil {
		t.Fatal("report readRef crossed workspaces")
	}
}
