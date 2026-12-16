package agent

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"vista/internal/appdirs"
	"vista/internal/instance"
	"vista/internal/store"
	"vista/internal/workerproto"
)

func TestServiceRestartDelegationHandoff(t *testing.T) {
	ctx := appdirs.WithConfigDir(context.Background(), t.TempDir())
	dir, err := instance.DirFor(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	db, err := store.Open(filepath.Join(dir, "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	const session, run = "session", "before-restart"
	if _, err := db.Create(ctx, session, "work"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := db.BeginRun(ctx, session, run, "input", "Inspect and update files"); err != nil {
		t.Fatal(err)
	}
	start := func(id, parent, join, title string, depth int) workerproto.Result {
		t.Helper()
		result := workerproto.Result{Kind: "agent_task", RunID: run, TaskID: id, ParentTaskID: parent, Depth: depth,
			Task: &workerproto.AgentTask{ID: id, ParentID: parent, Join: join, Title: title, Status: "started"}}
		if event, err := db.RecordAgentTask(ctx, session, result); err != nil || event == nil {
			t.Fatalf("register %s: %+v %v", id, event, err)
		}
		return result
	}
	complete := func(result workerproto.Result, turn int32, body string) *workerproto.OutputRef {
		t.Helper()
		for remaining := body; remaining != ""; {
			part := textPrefix(remaining, 2048)
			if event, err := db.AppendModelDelta(ctx, session, run, turn, result.Depth, part, result.TaskID, result.ParentTaskID); err != nil || event == nil {
				t.Fatalf("save report fragment: %+v %v", event, err)
			}
			remaining = remaining[len(part):]
		}
		ref := &workerproto.OutputRef{RunID: run, Turn: turn, Bytes: int64(len(body))}
		result.Task.Status, result.Task.Report = "succeeded", ref
		if event, err := db.RecordAgentTask(ctx, session, result); err != nil || event == nil {
			t.Fatalf("complete %s: %+v %v", result.TaskID, event, err)
		}
		return ref
	}

	// The terminal record can commit without its subsequent runtime event.
	body := strings.Repeat("Uncollected findings. 中文\n", 500)
	complete(start("main/saved", "main", "required", "Inspect source", 1), 1, body)
	start("main/unfinished", "main", "best_effort", "Update files", 1)
	start("main/background", "main", "detached", "Detached work", 1)
	start("main/background/nested", "main/background", "required", "Nested background work", 2)
	collected := start("main/collected", "main", "required", "Already collected", 1)
	ref := complete(collected, 2, "Collected findings.")
	notice := workerproto.RuntimeEvent{ID: run + ":agent:" + collected.TaskID, RunID: run, Kind: "agent", SourceID: collected.TaskID,
		Recipient: "main", Status: "succeeded", Content: "Collected findings.", Output: ref}
	if _, ready, err := db.RecordRuntimeEvent(ctx, session, notice); err != nil || !ready {
		t.Fatalf("persist collected notice: %t %v", ready, err)
	}
	command := workerproto.Command{RunID: run, SessionID: session, MessageSequence: 1}
	if err := retainRuntimeEvent(ctx, command, notice, 1, runtimeNotice(session, notice), 0, func(result workerproto.Result) error {
		_, err := db.RecordModelHistory(ctx, session, result)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if err := db.RecoverExecutions(ctx); err != nil {
		t.Fatal(err)
	}
	if event, err := db.BeginRuntimeRun(ctx, session, "continued", "model"); err != nil || event == nil {
		t.Fatalf("main continuation: %+v %v", event, err)
	}
	events, err := db.PendingRuntimeEvents(ctx, session, "continued", "main")
	if err != nil || len(events) != 1 || events[0].Kind != "service_restart" {
		t.Fatalf("continuation replayed an old notice: %+v %v", events, err)
	}
	message, err := runtimeMessage(ctx, session, events[0])
	if err != nil || message.Role != "user" || !message.RuntimeData {
		t.Fatalf("invalid restart notice: %+v %v", message, err)
	}
	const readRef = "session/output/before-restart/1/0"
	_, payload, _ := strings.Cut(message.Content, "\n")
	var handoff workerproto.RuntimeEvent
	if err := json.Unmarshal([]byte(payload), &handoff); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"main/saved" (succeeded): "Inspect source"`, `"main/unfinished" (interrupted): "Update files"`, `readRef: "` + readRef + `"`} {
		if !strings.Contains(handoff.Content, want) {
			t.Errorf("missing %q in %s", want, handoff.Content)
		}
	}
	for _, unwanted := range []string{"Uncollected findings.", "main/collected", "Collected findings.", "main/background"} {
		if strings.Contains(handoff.Content, unwanted) {
			t.Errorf("restart notice included %q: %s", unwanted, handoff.Content)
		}
	}
	readHistoryText(t, ctx, &toolRuntime{parent: workerproto.Command{SessionID: session}}, readRef, body)
}
