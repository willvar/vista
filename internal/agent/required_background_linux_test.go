//go:build linux

package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"vista/internal/provider"
	"vista/internal/store"
	"vista/internal/tools"
	"vista/internal/workerproto"
)

func TestRequiredBackgroundScheduling(t *testing.T) {
	for _, tc := range []struct {
		name, ending, want               string
		required, poll, interject, early bool
	}{
		{name: "progress and input", required: true, interject: true, ending: "exit 0", want: "succeeded"},
		{name: "poll guard and failed command", required: true, poll: true, ending: "exit 7", want: "failed"},
		{name: "deadline", required: true, want: "interrupted"},
		{name: "stop", required: true, want: "interrupted", ending: "stop"},
		{name: "already exited", required: true, early: true, ending: "exit 0", want: "succeeded"},
		{name: "ordinary background service"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db, base := checkpointFixture(t)
			ctx, cancel := context.WithTimeout(base, 8*time.Second)
			defer cancel()
			root := t.TempDir()
			gate := filepath.Join(root, "release")
			script := `while [ ! -f release ]; do printf 'progress\n'; sleep 0.03; done`
			if tc.ending != "stop" && tc.ending != "" {
				script += "\n" + tc.ending
			}
			if tc.early {
				script = tc.ending
			}
			args := map[string]any{"directory": root, "command": script}
			if tc.required {
				args["requiredForRun"] = true
			}
			if tc.name == "deadline" {
				args["timeoutSeconds"] = 2
			}
			arguments, _ := json.Marshal(args)
			scope, err := newRunScope(context.Background(), nil)
			if err != nil {
				t.Fatal(err)
			}
			defer scope.delegations.close()
			var terminal atomic.Bool
			progress := make(chan string, 16)
			ended := make(chan struct{})
			manager := tools.NewBackgroundManager(func(_ context.Context, j tools.BackgroundJob) error {
				_, err := db.RecordJob(base, store.Job{ID: j.ID, RunID: j.RunID, SessionID: "session", TaskID: j.TaskID, Directory: j.Directory, OutputPath: j.OutputPath, Status: j.Status, Bytes: j.Bytes, ExitCode: j.ExitCode, Complete: j.Complete, ExpiresAt: j.ExpiresAt, Change: j.Change, DeadlineRevision: j.DeadlineRevision})
				if err != nil {
					return err
				}
				if j.Status == "running" && j.Bytes > 0 {
					select {
					case progress <- j.ID:
					default:
					}
				}
				if j.Status == "running" || j.Status == "starting" {
					return nil
				}
				id := j.RunID + ":job:" + j.ID
				e := workerproto.RuntimeEvent{ID: id, RunID: j.RunID, SourceID: j.ID, Recipient: j.TaskID, Kind: "job", Status: j.Status, Content: fmt.Sprintf("exit result %s", j.Status)}
				for range 2 {
					if _, _, err := db.RecordRuntimeEvent(base, "session", e); err != nil {
						return err
					}
				}
				terminal.Store(true)
				close(ended)
				scope.events.publish(ctx, e)
				return nil
			})
			defer manager.Close()
			ctx = WithRuntimeSource(ctx, RuntimeSource{Changed: scope.events.wake, Poll: func(ctx context.Context, runID, recipient string) ([]workerproto.RuntimeEvent, error) {
				return db.PendingRuntimeEvents(ctx, "session", runID, recipient)
			}})
			var calls atomic.Int32
			pollRead := make(chan struct{}, 1)
			checkpoint := make(chan string, 3)
			var jobID atomic.Value
			model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body struct{ Messages []provider.ChatMessage }
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
					return
				}
				n := calls.Add(1)
				for _, m := range body.Messages {
					if runtimeNoticeOnWire(m.Role, m.Content) && strings.Contains(m.Content, "exit result "+tc.want) {
						count := 0
						for _, msg := range body.Messages {
							if runtimeNoticeOnWire(msg.Role, msg.Content) && strings.Contains(msg.Content, "exit result ") {
								count++
							}
						}
						if count != 1 {
							t.Errorf("terminal event repeated %d times", count)
						}
						checklistTextTurn(w, "verified", scriptedToolCall("done", "update_checklist", `{"items":[{"text":"Verify job","status":"done"}],"finish":true}`))
						return
					}
				}
				if n == 1 {
					continuationEvent(w, mcpToolEvent("start", "start_background", string(arguments)))
					return
				}
				for _, m := range body.Messages {
					if m.Role == "tool" && m.ToolCallID == "start" {
						var result struct {
							JobID          string
							RequiredForRun bool
						}
						if err := json.Unmarshal([]byte(m.Content), &result); err != nil || result.JobID == "" || result.RequiredForRun != tc.required {
							t.Errorf("unexpected launch result: %s", m.Content)
							return
						}
						jobID.Store(result.JobID)
					}
					if m.Role == "user" && m.Content == "Are you still there?" {
						continuationAnswer(w, "still waiting")
						return
					}
				}
				if tc.early && n == 2 {
					select {
					case <-ended:
					case <-r.Context().Done():
						return
					}
				}
				if tc.poll && (n == 2 || n == 3) {
					continuationEvent(w, mcpToolEvent(fmt.Sprintf("poll-%d", n), "read_tool_output", fmt.Sprintf(`{"jobId":%q}`, jobID.Load().(string))))
					return
				}
				if (n > 2 && !tc.early) || (terminal.Load() && n > 2) {
					t.Errorf("unexpected request %d before seeing terminal event", n)
				}
				continuationAnswer(w, "waiting")
			}))
			defer model.Close()
			command := continuationCommand(model.URL, "Run the test")
			command.SessionID = "session"
			user, _, err := db.BeginRun(ctx, command.SessionID, command.RunID, "input", command.Prompt)
			if err != nil {
				t.Fatal(err)
			}
			command.MessageSequence = user.Sequence
			if tc.required {
				if _, err := db.ReplaceChecklist(ctx, command.SessionID, command.RunID, []store.ChecklistItem{{Text: "Verify job", Status: "pending"}}); err != nil {
					t.Fatal(err)
				}
			}
			sink := historyTestSink(db, command, new(store.ModelOutputRef))
			inputs := make(chan workerproto.Command, 1)
			type outcome struct {
				answer string
				err    error
			}
			done := make(chan outcome, 1)
			var waitTransitions []string // Read only after the run exits.
			go func() {
				a, e := runWithScope(ctx, command, func(r workerproto.Result) error {
					if r.Kind == "reply_checkpoint" {
						checkpoint <- r.Reply.Content
					}
					if r.Kind == "tool" && r.Tool.CallID == "poll-3" && r.Status == "succeeded" {
						pollRead <- struct{}{}
					}
					if r.Kind == "run_background_wait" {
						waitTransitions = append(waitTransitions, r.Status)
					}
					return sink(r)
				}, inputs, nil, manager, scope)
				done <- outcome{a, e}
			}()
			wait := func() {
				t.Helper()
				select {
				case <-checkpoint:
				case <-pollRead:
				case result := <-done:
					t.Fatalf("run ended before waiting: %+v", result)
				case <-ctx.Done():
					t.Fatal(ctx.Err())
				}
			}
			if tc.required && !tc.early {
				wait()
				progressUpdates := 2
				if tc.name == "deadline" {
					progressUpdates = 0 // deadline need not outlast the output publisher cadence
				}
				for range progressUpdates {
					select {
					case <-progress:
					case <-ctx.Done():
						t.Fatal("no continuing log output")
					}
				}
				wantCalls := int32(2)
				if tc.poll {
					wantCalls = 3
				}
				if tc.interject {
					inputs <- workerproto.Command{RunID: command.RunID, InputID: "reply", Prompt: "Are you still there?"}
					wait()
					wantCalls++
				}
				select {
				case result := <-done:
					t.Fatalf("run completed before terminal event: %+v", result)
				case <-time.After(100 * time.Millisecond):
				}
				if got := calls.Load(); got != wantCalls {
					t.Fatalf("model calls during wait: got %d want %d", got, wantCalls)
				}
				if tc.ending == "stop" {
					if err := manager.Stop(jobID.Load().(string)); err != nil {
						t.Fatal(err)
					}
				} else if tc.ending != "" {
					if err := os.WriteFile(gate, nil, 0600); err != nil {
						t.Fatal(err)
					}
				}
			}
			answer := "waiting"
			expected := int32(2)
			if tc.required {
				answer = "verified"
				expected++
			}
			if tc.poll || tc.interject {
				expected++
			}
			select {
			case got := <-done:
				if got.err != nil || got.answer != answer || (!tc.early && calls.Load() != expected) {
					t.Fatalf("result=%+v calls=%d want answer=%q calls=%d", got, calls.Load(), answer, expected)
				}
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			var wantTransitions string
			if tc.required && !tc.early {
				wantTransitions = "waiting,resumed"
				if tc.interject {
					wantTransitions += ",waiting,resumed"
				}
			}
			if got := strings.Join(waitTransitions, ","); got != wantTransitions {
				t.Fatalf("background wait transitions = %q, want %q", got, wantTransitions)
			}
			if !tc.required && terminal.Load() {
				t.Fatal("ordinary background job was allowed to delay completion")
			}
		})
	}
}
