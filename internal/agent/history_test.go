package agent

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"vista/internal/store"
	"vista/internal/workerproto"
)

func readSessionArguments(ref string) string {
	encoded, _ := json.Marshal(map[string]string{"ref": ref})
	return string(encoded)
}

type historyIndexResult struct {
	Messages []struct {
		Sequence int64  `json:"sequence"`
		Preview  string `json:"preview"`
		ReadRef  string `json:"readRef"`
	} `json:"messages"`
	NextRef string `json:"nextRef"`
}

func readHistoryText(t *testing.T, ctx context.Context, r *toolRuntime, ref, want string) {
	t.Helper()
	if ref == "" {
		t.Fatal("missing readRef")
	}
	var text strings.Builder
	for ref != "" {
		output, err := r.execute(ctx, scriptedToolCall("read-body", "read_session", readSessionArguments(ref)))
		var page struct{ Content, NextRef string }
		if err != nil || json.Unmarshal([]byte(output), &page) != nil || len(page.Content) == 0 ||
			page.NextRef == ref || len(page.Content) > len(want)-text.Len() || exceedsToolBudget(output) || strings.Contains(output, `"nextOffset":`) {
			t.Fatalf("invalid text page after %d bytes: %.250s, %v", text.Len(), output, err)
		}
		text.WriteString(page.Content)
		ref = page.NextRef
	}
	if got := text.String(); got != want {
		t.Fatalf("text was not recovered exactly: got %d bytes, want %d", len(got), len(want))
	}
}

func TestReadSessionReadsOlderMessagesByPage(t *testing.T) {
	root := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", root)
	stateDir := filepath.Join(root, "vista", "state")
	if err := os.MkdirAll(stateDir, 0700); err != nil {
		t.Fatal(err)
	}
	db, err := store.Open(filepath.Join(stateDir, "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx := context.Background()
	const session = "00000000-0000-4000-8000-000000000010"
	if _, err := db.Create(ctx, session, "long conversation"); err != nil {
		t.Fatal(err)
	}
	oldText := "retain this constraint: " + strings.Repeat("🧪\n\n\n", 2500)
	if _, _, err := db.BeginRun(ctx, session, "old", "old-user", oldText); err != nil {
		t.Fatal(err)
	}
	if _, err := db.FinishRun(ctx, session, "old", "old-answer", "succeeded", "noted"); err != nil {
		t.Fatal(err)
	}
	for _, run := range []string{"newer", "latest"} {
		if _, _, err := db.BeginRun(ctx, session, run, run+"-user", "other question"); err != nil {
			t.Fatal(err)
		}
		if _, err := db.FinishRun(ctx, session, run, run+"-answer", "succeeded", "other answer"); err != nil {
			t.Fatal(err)
		}
	}
	current, _, err := db.BeginRun(ctx, session, "current", "current-user", "what was the constraint?")
	if err != nil {
		t.Fatal(err)
	}
	r := &toolRuntime{parent: workerproto.Command{SessionID: session, MessageSequence: current.Sequence}}
	output, err := r.execute(ctx, scriptedToolCall("browse", "read_session", `{}`))
	var first historyIndexResult
	if err != nil || json.Unmarshal([]byte(output), &first) != nil || len(first.Messages) != 4 || first.NextRef == "" ||
		first.Messages[0].Sequence >= current.Sequence || strings.Contains(output, `"nextBeforeSequence":`) {
		t.Fatalf("first history page: %s %v", output, err)
	}
	output, err = r.execute(ctx, scriptedToolCall("older", "read_session", readSessionArguments(first.NextRef)))
	var index historyIndexResult
	if err != nil || json.Unmarshal([]byte(output), &index) != nil || len(index.Messages) != 2 || index.NextRef != "" ||
		index.Messages[0].Sequence >= first.Messages[3].Sequence || index.Messages[1].Sequence != 1 ||
		!strings.Contains(index.Messages[1].Preview, "retain this constraint") {
		t.Fatalf("older history page: %s %v", output, err)
	}
	readHistoryText(t, ctx, r, index.Messages[1].ReadRef, oldText)

	// An issued reference does not bypass the current input boundary when reused.
	visible := &toolRuntime{parent: workerproto.Command{SessionID: session}}
	output, err = visible.execute(ctx, scriptedToolCall("visible", "read_session", `{}`))
	var unbounded historyIndexResult
	if err != nil || json.Unmarshal([]byte(output), &unbounded) != nil || len(unbounded.Messages) == 0 ||
		unbounded.Messages[0].Sequence != current.Sequence || unbounded.Messages[0].ReadRef == "" {
		t.Fatalf("reference fixture did not contain current input: %s %v", output, err)
	}
	if _, err := r.execute(ctx, scriptedToolCall("current-input", "read_session", readSessionArguments(unbounded.Messages[0].ReadRef))); err == nil {
		t.Fatal("current prompt was readable through older history tool")
	}
}

func TestReadSessionAcceptsOnlyReferenceArguments(t *testing.T) {
	function := readSessionSchema["function"].(map[string]any)
	params := function["parameters"].(map[string]any)
	properties := params["properties"].(map[string]any)
	if _, ok := properties["ref"]; !ok || len(properties) != 1 {
		t.Fatalf("model should see only ref: %v", properties)
	}
	r := &toolRuntime{parent: workerproto.Command{SessionID: "test-session"}}
	for _, args := range []string{
		`{"beforeSequence":42,"limit":10}`,
		`{"ref":"test-session","offset":0}`,
		`{"ref":""}`,
		`{"ref":"other-profile-or-invalid-id"}`,
		`{"ref":"test-session/message/1/-1"}`,
		`{"ref":"test-session/output/run/0/0"}`,
		`{"ref":"test-session/before/999999999999999999999"}`,
		`{"ref":"test-session/unknown/42"}`,
	} {
		if _, err := r.execute(context.Background(), scriptedToolCall("bad-ref", "read_session", args)); err == nil || !strings.Contains(err.Error(), "ref") {
			t.Errorf("%s: want actionable ref error, got %v", args, err)
		}
	}
}

func TestReadSessionReadsFullCrossSessionAnswerWithoutOpening(t *testing.T) {
	root := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", root)
	stateDir := filepath.Join(root, "vista", "state")
	if err := os.MkdirAll(stateDir, 0700); err != nil {
		t.Fatal(err)
	}
	db, err := store.Open(filepath.Join(stateDir, "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx := context.Background()
	const target = "00000000-0000-4000-8000-000000000011"
	if _, err := db.Create(ctx, target, "ARCHIVED work"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := db.BeginRun(ctx, target, "old", "old-user", "private prompt"); err != nil {
		t.Fatal(err)
	}
	part := strings.Repeat("🧪", 500)
	for range 6 {
		if _, err := db.AppendModelDelta(ctx, target, "old", 1, 0, part, "main"); err != nil {
			t.Fatal(err)
		}
	}
	event, err := db.FinishRun(ctx, target, "old", "old-answer", "succeeded", "short preview", store.ModelOutputRef{Turn: 1, Bytes: len(part) * 6})
	if err != nil {
		t.Fatal(err)
	}
	var saved struct {
		Message store.Message `json:"message"`
	}
	if err := json.Unmarshal(event.Data, &saved); err != nil || saved.Message.Sequence < 2 {
		t.Fatalf("bad fixture: %s %v", event.Data, err)
	}
	if err := db.SetOpen(ctx, target, false); err != nil {
		t.Fatal(err)
	}
	r := &toolRuntime{parent: workerproto.Command{SessionID: "source", MessageSequence: 1}}
	out, err := r.execute(ctx, scriptedToolCall("list", "list_sessions", `{"title":"archived","open":false,"updatedBefore":"2999-01-01T00:00:00Z"}`))
	if err != nil || !strings.Contains(out, target) || strings.Contains(out, "private prompt") || strings.Contains(out, "short preview") {
		t.Fatalf("metadata only: %s %v", out, err)
	}
	out, err = r.execute(ctx, scriptedToolCall("search", "search_messages", `{"query":"PRIVATE PROMPT","sessionId":"`+target+`"}`))
	var search struct {
		Matches []struct{ SessionID, Snippet, ReadRef string }
	}
	if err != nil || json.Unmarshal([]byte(out), &search) != nil || len(search.Matches) != 1 ||
		search.Matches[0].SessionID != target || search.Matches[0].Snippet != "private prompt" {
		t.Fatalf("search archived: %s %v", out, err)
	}
	readHistoryText(t, ctx, r, search.Matches[0].ReadRef, "private prompt")
	out, err = r.execute(ctx, scriptedToolCall("browse", "read_session", readSessionArguments(target)))
	var index historyIndexResult
	if err != nil || json.Unmarshal([]byte(out), &index) != nil || len(index.Messages) != 2 ||
		index.Messages[0].Sequence != saved.Message.Sequence || index.Messages[0].Preview != "short preview" {
		t.Fatalf("browse archived: %s %v", out, err)
	}
	readHistoryText(t, ctx, r, index.Messages[0].ReadRef, strings.Repeat(part, 6))
	readHistoryText(t, ctx, &toolRuntime{parent: workerproto.Command{SessionID: target}}, "output/old/1", strings.Repeat(part, 6))
	if state, err := db.Get(ctx, target); err != nil || state.Open {
		t.Fatalf("archived conversation was reopened: %+v %v", state, err)
	}
}
