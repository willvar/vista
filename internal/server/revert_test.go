package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"vista/internal/store"
	"vista/internal/workerproto"
)

func revertApp(t *testing.T) (*App, store.Message) {
	t.Helper()
	ctx := context.Background()
	dir := t.TempDir()
	s, err := store.Open(filepath.Join(dir, "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	const session = "00000000-0000-4000-8000-000000000044"
	s.Create(ctx, session, "rollback")
	message, _, err := s.BeginRunWithImages(ctx, session, "run", "00000000-0000-4000-8000-000000000045", "original text", []store.Image{{Name: "original.png", MediaType: "image/png", Data: testPNG(t)}})
	if err != nil {
		t.Fatal(err)
	}
	s.FinishRun(ctx, session, "run", "reply", "succeeded", "answer")
	s.SetOpen(ctx, session, false)
	return &App{store: s, dir: dir, ctx: ctx, workers: map[string]*worker{}}, message
}
func TestMessageDraftReadHasNoExecutionEffects(t *testing.T) {
	a, message := revertApp(t)
	draft, err := a.messageDraft(context.Background(), message.SessionID, message.ID)
	if err != nil || draft.Message.Content != "original text" || len(draft.Images) != 1 || draft.Images[0].Name != "original.png" {
		t.Fatal(draft, err)
	}
	messages, _ := a.store.MessagesAfter(context.Background(), message.SessionID, 0, 100)
	if len(messages) != 2 {
		t.Fatal("entering edit changed history")
	}
}
func TestRevertEndpointRetainsFileChangesAndRestoresDraftResourceBoundary(t *testing.T) {
	a, message := revertApp(t)
	ctx := context.Background()
	enabled := true
	if _, err := a.store.PatchPreferences(ctx, store.PreferencesPatch{Branching: &enabled}); err != nil {
		t.Fatal(err)
	}
	directory := t.TempDir()
	for name, content := range map[string]string{"modified": "agent changes", "added": "created", "external": "user changes"} {
		if err := os.WriteFile(filepath.Join(directory, name), []byte(content), 0640); err != nil {
			t.Fatal(err)
		}
	}
	deleted := filepath.Join(directory, "deleted")
	if err := os.WriteFile(deleted, []byte("removed"), 0640); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(deleted); err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	a.session(w, httptest.NewRequest(http.MethodPost, "/api/sessions/"+message.SessionID+"/messages/"+message.ID+"/revert", nil))
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	var result revertedConversation
	if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if result.Message.Content != message.Content || len(result.Images) != 1 || result.Images[0].Name != "original.png" || result.Images[0].Hash == "" {
		t.Fatal("draft lost", result)
	}
	for name, content := range map[string]string{"modified": "agent changes", "added": "created", "external": "user changes"} {
		data, err := os.ReadFile(filepath.Join(directory, name))
		if err != nil || string(data) != content {
			t.Fatal("file changed during conversation rollback", name, string(data), err)
		}
	}
	if _, err := os.Stat(deleted); !os.IsNotExist(err) {
		t.Fatal("deleted file was recreated", err)
	}
	if result.Session == nil || result.Session.ID == message.SessionID {
		t.Fatal("missing branch", result)
	}
	messages, err := a.store.MessagesAfter(ctx, message.SessionID, 0, 100)
	if err != nil || len(messages) != 2 || messages[0].Content != message.Content {
		t.Fatal("source history was changed", messages, err)
	}
	images, err := a.store.SessionResources(ctx, message.SessionID, "", 100)
	if err != nil || len(images) != 1 || images[0].Hash != result.Images[0].Hash {
		t.Fatal("source attachments were lost", images, err)
	}
	messages, err = a.store.MessagesAfter(ctx, result.Session.ID, 0, 100)
	if err != nil || len(messages) != 0 {
		t.Fatal("source suffix leaked into branch", messages, err)
	}
	images, err = a.store.SessionResources(ctx, result.Session.ID, "", 100)
	if err != nil || len(images) != 0 {
		t.Fatal("source attachments leaked into branch context", images, err)
	}
}

func TestBranchPreferencePublishesWorkspaceSnapshot(t *testing.T) {
	a, message := revertApp(t)
	ctx := context.Background()
	root, child := message.SessionID, uuid.NewString()
	if err := a.store.SetOpen(ctx, root, true); err != nil {
		t.Fatal(err)
	}
	if _, err := a.store.Fork(ctx, root, child, message.ID); err != nil {
		t.Fatal(err)
	}
	put := func(id string) int {
		w := httptest.NewRecorder()
		a.session(w, httptest.NewRequest(http.MethodPut, "/api/sessions/"+id+"/branch-preference", nil))
		return w.Code
	}
	before := a.updates.snapshot()
	// Forking already made child the current branch; switching back to root publishes an update.
	if status := put(root); status != http.StatusNoContent {
		t.Fatalf("save root preference status: %d", status)
	}
	afterRoot := a.updates.snapshot()
	if afterRoot.Revisions["sessions"] != before.Revisions["sessions"]+1 {
		t.Fatalf("root preference did not advance sessions revision")
	}
	if status := put(child); status != http.StatusNoContent {
		t.Fatalf("save preference status: %d", status)
	}
	point, err := a.stateUpdateScoped(ctx, "", afterRoot, map[string]bool{"sessions": true}, nil)
	if err != nil || point.Revisions["sessions"] != afterRoot.Revisions["sessions"]+1 || point.Sessions == nil ||
		len(point.Sessions.Items) != 1 || point.Sessions.Items[0].BranchGroup == nil || point.Sessions.Items[0].BranchGroup.EntryID != child {
		t.Fatalf("preference not published in list snapshot: %+v, %v", point, err)
	}
	if status := put(child); status != http.StatusNoContent || a.updates.snapshot().Revisions["sessions"] != point.Revisions["sessions"] {
		t.Fatalf("identical write must be a no-op: %d", status)
	}
	if err := a.store.SetOpen(ctx, child, false); err != nil {
		t.Fatal(err)
	}
	if status := put(child); status != http.StatusConflict {
		t.Fatalf("closed branch write status: %d", status)
	}
	if status := put(uuid.NewString()); status != http.StatusNotFound {
		t.Fatalf("unknown branch write status: %d", status)
	}
}

func TestLiveWithdrawalKeepsItsConfirmedScope(t *testing.T) {
	for _, advance := range []string{"streaming", "finished", "new input"} {
		t.Run(advance, func(t *testing.T) {
			a, earlier := revertApp(t)
			t.Cleanup(a.background.Wait)
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			id, runID := earlier.SessionID, uuid.NewString()
			if err := a.store.SetOpen(ctx, id, true); err != nil {
				t.Fatal(err)
			}
			message, _, err := a.store.BeginRun(ctx, id, runID, uuid.NewString(), "latest prompt")
			if err != nil {
				t.Fatal(err)
			}
			preview, err := a.messageDraft(ctx, id, message.ID)
			if err != nil {
				t.Fatal(err)
			}
			body, err := json.Marshal(preview.HistoryChange)
			if err != nil {
				t.Fatal(err)
			}
			commands := make(chan workerproto.Command, 1)
			worker := &worker{dispatchedRunID: runID, input: &contextNoticeAckSink{beforeWrite: func(data []byte) error {
				var command workerproto.Command
				if err := json.Unmarshal(data, &command); err != nil {
					return err
				}
				commands <- command
				return nil
			}}}
			a.workers[id] = worker
			want := http.StatusOK
			switch advance {
			case "streaming":
				if event, err := a.store.AppendRunEvent(ctx, id, runID, "model_delta", map[string]any{"runId": runID, "content": "partial reply"}); err != nil || event == nil {
					t.Fatalf("advance generation: %+v %v", event, err)
				}
			case "finished":
				if _, err := a.store.FinishRun(ctx, id, runID, uuid.NewString(), "succeeded", "completed reply"); err != nil {
					t.Fatal(err)
				}
			case "new input":
				want = http.StatusConflict
				input, _, err := a.store.QueueInput(ctx, id, uuid.NewString(), "newer prompt in the same run")
				if err != nil {
					t.Fatal(err)
				}
				if delivered, err := a.store.DeliverInput(ctx, id, runID, input.ID, uuid.NewString()); err != nil || delivered == nil {
					t.Fatalf("deliver interjection: %+v %v", delivered, err)
				}
			}
			response := httptest.NewRecorder()
			done := make(chan struct{})
			go func() {
				defer close(done)
				a.session(response, httptest.NewRequestWithContext(ctx, http.MethodPost, "/api/sessions/"+id+"/messages/"+message.ID+"/revert", bytes.NewReader(body)))
			}()
			defer func() { cancel(); <-done }()
			if advance == "streaming" {
				select {
				case command := <-commands:
					if command.Action != "cancel" || command.RunID != runID {
						t.Fatalf("wrong cancellation: %+v", command)
					}
				case <-done:
					t.Fatalf("did not stop the reply: %d %s", response.Code, response.Body)
				case <-ctx.Done():
					t.Fatal(ctx.Err())
				}
				if versions, err := a.store.HistoryVersions(ctx, id, 0); err != nil || len(versions.Items) != 0 {
					t.Fatalf("changed history before the Worker finished: %+v %v", versions, err)
				}
				if err := a.workerResultConsumer(id, worker).consume(workerproto.Result{RunID: runID, Status: "interrupted"}); err != nil {
					t.Fatal(err)
				}
			}
			<-done
			if response.Code != want || len(commands) != 0 {
				t.Fatalf("withdraw: %d %s (want %d, extra commands: %d)", response.Code, response.Body, want, len(commands))
			}
			if want == http.StatusConflict {
				if active, err := a.store.RunningRunID(ctx, id); err != nil || active != runID {
					t.Fatalf("conflict stopped the newer input: %q %v", active, err)
				}
				return
			}
			messages, err := a.store.MessagesBefore(ctx, id, 0, 10)
			if err != nil || len(messages) != 2 || messages[0].ID != earlier.ID || messages[1].Content != "answer" {
				t.Fatalf("wrong withdrawal boundary: %+v %v", messages, err)
			}
		})
	}
}

func TestSameSessionRevertRequiresTheDisplayedPolicy(t *testing.T) {
	a, message := revertApp(t)
	ctx := t.Context()
	if err := a.store.SetOpen(ctx, message.SessionID, true); err != nil {
		t.Fatal(err)
	}
	base := "/api/sessions/" + message.SessionID
	path := base + "/messages/" + message.ID + "/revert"
	post := func(body []byte, want int) *httptest.ResponseRecorder {
		t.Helper()
		w := httptest.NewRecorder()
		a.session(w, httptest.NewRequest(http.MethodPost, path, bytes.NewReader(body)))
		if w.Code != want {
			t.Fatalf("revert: got %d, want %d: %s", w.Code, want, w.Body.String())
		}
		return w
	}
	post(nil, http.StatusConflict)
	preview, err := a.messageDraft(ctx, message.SessionID, message.ID)
	if err != nil || preview.WantsBranch() {
		t.Fatalf("default draft: %+v %v", preview, err)
	}
	body, err := json.Marshal(preview.HistoryChange)
	if err != nil {
		t.Fatal(err)
	}
	enabled := true
	if _, err := a.store.PatchPreferences(ctx, store.PreferencesPatch{Branching: &enabled}); err != nil {
		t.Fatal(err)
	}
	post(body, http.StatusConflict)
	if list, err := a.store.HistoryVersions(ctx, message.SessionID, 0); err != nil || len(list.Items) != 0 {
		t.Fatalf("rejected operation saved a version: %+v %v", list, err)
	}
	enabled = false
	if _, err := a.store.PatchPreferences(ctx, store.PreferencesPatch{Branching: &enabled}); err != nil {
		t.Fatal(err)
	}
	w := post(body, http.StatusOK)
	var result revertedConversation
	if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil || result.Session != nil || result.Message.ID != message.ID || len(result.Images) != 1 {
		t.Fatalf("wrong same-session draft: %+v %v", result, err)
	}
	if _, err := a.store.SessionResource(ctx, message.SessionID, result.Images[0].Hash); err != nil {
		t.Fatal(err)
	}
	if branches, err := a.store.Branches(ctx, message.SessionID); err != nil || len(branches) != 1 {
		t.Fatalf("unexpected fork: %+v %v", branches, err)
	}
	point, err := a.store.Checkpoint(ctx, message.SessionID)
	if err != nil || !point.HasHistoryVersions || point.Session.Executing {
		t.Fatalf("wrong checkpoint: %+v %v", point, err)
	}
	// The withdrawn message is preserved but no longer an active target.
	post(body, http.StatusNotFound)
	if versions, err := a.store.HistoryVersions(ctx, message.SessionID, 0); err != nil || len(versions.Items) != 1 {
		t.Fatalf("repeated withdrawal changed saved versions: %+v %v", versions, err)
	}
}

func TestWithdrawBranchRetainsOnlyEditableAttachmentReferences(t *testing.T) {
	app, source := inputQueueFixture(t)
	ctx := t.Context()
	enabled := true
	if _, err := app.store.PatchPreferences(ctx, store.PreferencesPatch{Branching: &enabled}); err != nil {
		t.Fatal(err)
	}
	if _, err := app.store.FinishRun(ctx, source, "run", "reply", "succeeded", "done"); err != nil {
		t.Fatal(err)
	}
	text := " \t" + strings.Repeat("中文🙂", 7000) + "\r\nend \n"
	attachment := store.Image{Name: "message.txt", MediaType: "image/png", ReferenceOnly: true, Data: testPNG(t)}
	target, _, err := app.store.BeginRunWithImages(ctx, source, "long", uuid.NewString(), text, []store.Image{attachment})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := app.store.FinishRun(ctx, source, "long", "finished", "succeeded", "done"); err != nil {
		t.Fatal(err)
	}
	refs, err := app.store.MessageResources(ctx, source, target.ID)
	if err != nil || len(refs) != 2 || refs[0].MessageText || !refs[1].MessageText {
		t.Fatalf("source refs: %+v %v", refs, err)
	}
	if err := app.store.SetOpen(ctx, source, false); err != nil {
		t.Fatal(err)
	}
	path := "/api/sessions/" + source + "/messages/" + target.ID + "/revert"
	w := httptest.NewRecorder()
	app.session(w, httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"branching":true}`)))
	var result revertedConversation
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &result) != nil || result.Session == nil || result.Message.Content != text || len(result.Images) != 1 || result.Images[0] != refs[0] {
		t.Fatalf("withdrawal status=%d text=%d refs=%+v", w.Code, len(result.Message.Content), result.Images)
	}
	child := result.Session.ID
	if _, err := app.store.SessionResource(ctx, child, refs[1].Hash); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("synthetic text became a normal attachment: %v", err)
	}
	if _, err := app.store.SaveDraft(ctx, child, store.Draft{Text: result.Message.Content, Images: result.Images}); err != nil {
		t.Fatalf("could not save withdrawn attachment by reference: %v", err)
	}
	// Removing all files while editing must not grant the same permissions
	// as withdrawing the complete original message.
	replacement, err := app.revertConversation(ctx, source, target.ID, result.HistoryChange)
	if err != nil || replacement.Session == nil {
		t.Fatalf("replacement: %v", err)
	}
	for _, ref := range refs {
		if _, err := app.store.SessionResource(ctx, replacement.Session.ID, ref.Hash); !errors.Is(err, store.ErrNotFound) {
			t.Fatalf("replacement inherited discarded reference %s: %v", ref.Hash, err)
		}
	}
	if _, err := app.revertConversation(ctx, replacement.Session.ID, "first", result.HistoryChange, refs[0]); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("fork accepted a different session's attachment: %v", err)
	}
}

func TestWithdrawalWaitsForSelectedJobAndKeepsHistoryOnStopFailure(t *testing.T) {
	a, earlier := revertApp(t)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	id, runID := earlier.SessionID, uuid.NewString()
	if err := a.store.SetOpen(ctx, id, true); err != nil {
		t.Fatal(err)
	}
	message, _, err := a.store.BeginRun(ctx, id, runID, uuid.NewString(), "start work")
	if err != nil {
		t.Fatal(err)
	}
	job := store.Job{ID: uuid.NewString(), SessionID: id, RunID: runID, Command: "keep working", Status: "starting"}
	if event, err := a.store.RecordJob(ctx, job); err != nil || event == nil {
		t.Fatalf("start job: %+v %v", event, err)
	}
	if _, err := a.store.FinishRun(ctx, id, runID, uuid.NewString(), "succeeded", "started"); err != nil {
		t.Fatal(err)
	}
	path := "/api/sessions/" + id + "/messages/" + message.ID
	preview := httptest.NewRecorder()
	a.session(preview, httptest.NewRequestWithContext(ctx, http.MethodGet, path+"/draft", nil))
	var draft revertedConversation
	if err := json.Unmarshal(preview.Body.Bytes(), &draft); preview.Code != http.StatusOK || err != nil || len(draft.JobsToStop) != 1 || draft.JobsToStop[0].ID != job.ID {
		t.Fatalf("incorrect draft preview: %d %s %v", preview.Code, preview.Body, err)
	}
	request := func(confirm bool) *httptest.ResponseRecorder {
		change := draft.HistoryChange
		change.StopJobs = confirm
		body, _ := json.Marshal(change)
		w := httptest.NewRecorder()
		a.session(w, httptest.NewRequestWithContext(ctx, http.MethodPost, path+"/revert", bytes.NewReader(body)))
		return w
	}
	if w := request(false); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"withdrawal_jobs_changed"`) {
		t.Fatalf("old client cannot stop an undisclosed job: %d %s", w.Code, w.Body)
	}
	if w := request(true); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), `"code":"withdrawal_job_stop_failed"`) || !strings.Contains(w.Body.String(), job.ID) {
		t.Fatalf("unavailable worker must identify the affected job: %d %s", w.Code, w.Body)
	}
	checkUnchanged := func() {
		t.Helper()
		if versions, err := a.store.HistoryVersions(ctx, id, 0); err != nil || len(versions.Items) != 0 {
			t.Fatalf("changed history before stop: %+v %v", versions, err)
		}
		if _, err := a.store.RevertTarget(ctx, id, message.ID); err != nil {
			t.Fatal(err)
		}
	}
	checkUnchanged()
	commands := make(chan workerproto.Command, 1)
	a.workers[id] = &worker{input: &contextNoticeAckSink{beforeWrite: func(data []byte) error {
		var command workerproto.Command
		if err := json.Unmarshal(data, &command); err != nil {
			return err
		}
		select {
		case commands <- command:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}}}
	var response *httptest.ResponseRecorder
	done := make(chan struct{})
	go func() {
		defer close(done)
		response = request(true)
	}()
	defer func() { cancel(); <-done }()
	select {
	case command := <-commands:
		if command.Action != "stop_job_for_withdrawal" || command.JobID != job.ID || command.RunID != runID {
			t.Fatalf("wrong stop command: %+v", command)
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	checkUnchanged()
	job.Status = "interrupted"
	if event, err := a.store.RecordJob(ctx, job); err != nil || event == nil {
		t.Fatalf("stop job: %+v %v", event, err)
	}
	a.hub.notify(id)
	select {
	case <-done:
		if response.Code != http.StatusOK || len(commands) != 0 {
			t.Fatalf("wrong withdrawal result: %d %s", response.Code, response.Body)
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if _, err := a.store.RevertTarget(ctx, id, message.ID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("message not withdrawn: %v", err)
	}
}
