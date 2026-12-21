package server

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"vista/internal/store"
	"vista/internal/workerproto"
)

func TestSnapshotAndBoundedReplayAPI(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	ctx := context.Background()
	id, run := uuid.NewString(), uuid.NewString()
	st.Create(ctx, id, "Snapshot")
	st.BeginRun(ctx, id, run, "u", "question")
	result, err := st.AppendRunEvent(ctx, id, run, "model_result", workerproto.Result{RunID: run, Turn: 1, ModelResult: &workerproto.ModelResult{Provider: "openai-chat", ID: "model", ReasoningEffort: "high", FinishReason: "stop"}})
	if err != nil {
		t.Fatal(err)
	}
	finished, err := st.FinishRun(ctx, id, run, "a", "succeeded", "answer")
	if err != nil {
		t.Fatal(err)
	}
	app := &App{store: st}
	w := httptest.NewRecorder()
	app.session(w, httptest.NewRequest(http.MethodGet, "/api/sessions/"+id+"/snapshot", nil))
	var view struct {
		store.SyncCheckpoint
		Messages []messageWithResults `json:"messages"`
		Events   []store.Event        `json:"events"`
	}
	if err = json.Unmarshal(w.Body.Bytes(), &view); err != nil {
		t.Fatal(err, w.Body.String())
	}
	if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" || len(view.Messages) != 2 || len(view.Messages[1].ModelResults) != 1 || view.Messages[1].ModelResults[0].ReasoningEffort != "high" || view.ThroughSequence != finished.Sequence {
		t.Fatalf("bad core snapshot: %d %s", w.Code, w.Body.String())
	}
	for _, query := range []struct {
		query  string
		status int
	}{
		{fmt.Sprintf("after=0&through=%d", result.Sequence), 200},
		{"after=2&through=1", 400}, {"after=0&through=bad", 400}, {"after=0&through=0", 400},
	} {
		w := httptest.NewRecorder()
		app.session(w, httptest.NewRequest(http.MethodGet, "/api/sessions/"+id+"/event-page?"+query.query, nil))
		if w.Code != query.status {
			t.Fatalf("%s: %d", query.query, w.Code)
		}
		if w.Code == 200 {
			var events []store.Event
			if err := json.Unmarshal(w.Body.Bytes(), &events); err != nil {
				t.Fatal(err)
			}
			if len(events) != 2 || events[len(events)-1].Sequence != result.Sequence {
				t.Fatalf("replay escaped boundary: %+v", events)
			}
		}
	}
}

func TestSummaryReferencesPreserveLiveReplayAndCanonicalOutput(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	st, err := store.Open(filepath.Join(t.TempDir(), "summary.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	id, run := uuid.NewString(), uuid.NewString()
	if _, err := st.Create(ctx, id, "Summary"); err != nil {
		t.Fatal(err)
	}
	_, initial, err := st.BeginRun(ctx, id, run, "input", "question")
	if err != nil {
		t.Fatal(err)
	}
	app := &App{store: st, ctx: ctx}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { app.eventStream(w, r, id, "") }))
	defer server.Close()
	client := &http.Client{Timeout: 5 * time.Second}
	open := func() *http.Response {
		t.Helper()
		response, err := client.Get(fmt.Sprintf("%s?after=%d", server.URL, initial.Sequence))
		if err != nil {
			t.Fatal(err)
		}
		return response
	}
	type summaryChunk struct {
		RunID        string  `json:"runId"`
		Purpose      string  `json:"purpose"`
		Turn         int32   `json:"turn"`
		Offset       int     `json:"offset"`
		ContentBytes int     `json:"contentBytes"`
		Content      *string `json:"content"`
	}
	checkChunk := func(event store.Event, offset int) int {
		t.Helper()
		var chunk summaryChunk
		if err := json.Unmarshal(event.Data, &chunk); err != nil || chunk.RunID != run || chunk.Purpose != "summary" || chunk.Turn != 3 || chunk.Offset != offset || chunk.ContentBytes != 2048 || chunk.Content != nil {
			t.Fatalf("invalid summary reference at %d: %s (%v)", event.Sequence, event.Data, err)
		}
		return chunk.ContentBytes
	}
	readPoint := func(scanner *bufio.Scanner, cursor *int64) (store.SyncCheckpoint, int, int, int) {
		t.Helper()
		name, chunks, bytes, wireBytes := "", 0, 0, 0
		for scanner.Scan() {
			line := scanner.Text()
			if strings.HasPrefix(line, "event: ") {
				name = strings.TrimPrefix(line, "event: ")
			}
			if !strings.HasPrefix(line, "data: ") {
				continue
			}
			data := []byte(strings.TrimPrefix(line, "data: "))
			if name == "record" {
				var event struct {
					store.Event
					AfterSequence int64 `json:"afterSequence"`
				}
				if err := json.Unmarshal(data, &event); err != nil || event.AfterSequence != *cursor || event.Sequence <= *cursor {
					t.Fatalf("record coverage lost: %s (%v)", data, err)
				}
				*cursor = event.Sequence
				if event.Kind == "model_delta" {
					bytes += checkChunk(event.Event, bytes)
					chunks++
					wireBytes += len(data)
				}
			} else if name == "sync" {
				var point store.SyncCheckpoint
				if err := json.Unmarshal(data, &point); err != nil || point.ThroughSequence != *cursor {
					t.Fatalf("checkpoint coverage lost: %s (%v)", data, err)
				}
				return point, chunks, bytes, wireBytes
			}
		}
		t.Fatalf("missing checkpoint: %v", scanner.Err())
		return store.SyncCheckpoint{}, 0, 0, 0
	}
	live := open()
	defer live.Body.Close()
	scanner := bufio.NewScanner(live.Body)
	cursor := initial.Sequence
	readPoint(scanner, &cursor) // The subscriber is live before any summary exists.
	body := strings.Repeat("summary-body-", 104*1024/13)
	body += strings.Repeat("x", 104*1024-len(body))
	for offset := 0; offset < len(body); offset += 2048 {
		if _, err := st.AppendSummaryDelta(ctx, id, run, 3, 0, body[offset:offset+2048]); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := st.AppendRunEvent(ctx, id, run, "context_notice", map[string]any{"runId": run, "summary": body[:2048], "outputTurn": 3, "outputBytes": len(body)}); err != nil {
		t.Fatal(err)
	}
	finished, err := st.FinishRun(ctx, id, run, "answer", "succeeded", "continued answer")
	if err != nil {
		t.Fatal(err)
	}
	app.hub.notify(id)
	point, chunks, bytes, wireBytes := readPoint(scanner, &cursor)
	if cursor != finished.Sequence || point.Session.Executing || chunks != 52 || bytes != len(body) || wireBytes >= len(body)/2 {
		t.Fatalf("live summary coverage/payload: cursor=%d chunks=%d bytes=%d wire=%d", cursor, chunks, bytes, wireBytes)
	}
	t.Logf("summary: canonical=%d bytes, live reference records=%d bytes, chunks=%d", len(body), wireBytes, chunks)
	replay := open() // A second client catches up from the original boundary.
	defer replay.Body.Close()
	replayCursor := initial.Sequence
	_, replayChunks, replayBytes, _ := readPoint(bufio.NewScanner(replay.Body), &replayCursor)
	if replayCursor != finished.Sequence || replayChunks != 52 || replayBytes != len(body) {
		t.Fatalf("summary replay lost coverage: cursor=%d chunks=%d bytes=%d", replayCursor, replayChunks, replayBytes)
	}
	request := func(path string) *httptest.ResponseRecorder {
		t.Helper()
		response := httptest.NewRecorder()
		app.session(response, httptest.NewRequest(http.MethodGet, "/api/sessions/"+id+path, nil))
		if response.Code != http.StatusOK {
			t.Fatalf("%s: HTTP %d %s", path, response.Code, response.Body.String())
		}
		return response
	}
	for _, path := range []string{"/snapshot", fmt.Sprintf("/event-page?after=%d&through=%d", initial.Sequence, finished.Sequence)} {
		response := request(path)
		var events []store.Event
		if path == "/snapshot" {
			var snapshot store.ConversationSnapshot
			if err := json.Unmarshal(response.Body.Bytes(), &snapshot); err != nil {
				t.Fatal(err)
			}
			events = snapshot.Events
		} else if err := json.Unmarshal(response.Body.Bytes(), &events); err != nil {
			t.Fatal(err)
		}
		bytes := 0
		for _, event := range events {
			if event.Kind == "model_delta" {
				bytes += checkChunk(event, bytes)
			}
		}
		if bytes != len(body) {
			t.Fatalf("%s lost summary references: %d", path, bytes)
		}
	}
	response := request("/runs/" + run + "/model-output?turn=3&full=1")
	var full store.ModelOutputPage
	if err := json.Unmarshal(response.Body.Bytes(), &full); err != nil || full.Content != body || !full.Complete {
		t.Fatalf("canonical summary changed: %v, bytes=%d complete=%v", err, len(full.Content), full.Complete)
	}
}

func TestSSECheckpointFollowsCommittedRecordsAndCompletion(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	st.Create(ctx, "s", "Stream")
	st.BeginRun(ctx, "s", "r", "u", "question")
	for i := 0; i < 40; i++ {
		if _, err := st.AppendModelDelta(ctx, "s", "r", 1, 0, "part"); err != nil {
			t.Fatal(err)
		}
	}
	app := &App{store: st, ctx: ctx}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { app.eventStream(w, r, "s", "") }))
	defer server.Close()
	client := &http.Client{Timeout: 5 * time.Second}
	response, err := client.Get(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	scanner := bufio.NewScanner(response.Body)
	var last int64
	checkpoints := 0
	readPoint := func() store.SyncCheckpoint {
		t.Helper()
		name := ""
		for scanner.Scan() {
			line := scanner.Text()
			if strings.HasPrefix(line, "event: ") {
				name = strings.TrimPrefix(line, "event: ")
			}
			if !strings.HasPrefix(line, "data: ") {
				continue
			}
			data := strings.TrimPrefix(line, "data: ")
			if name == "record" {
				var event store.Event
				if err := json.Unmarshal([]byte(data), &event); err != nil {
					t.Fatal(err)
				}
				if event.Sequence <= last {
					t.Fatal("out of order", event.Sequence, last)
				}
				last = event.Sequence
			} else if name == "sync" {
				var point store.SyncCheckpoint
				if err := json.Unmarshal([]byte(data), &point); err != nil {
					t.Fatal(err)
				}
				if point.ThroughSequence != last {
					t.Fatalf("checkpoint skipped records: %+v, cursor %d", point, last)
				}
				checkpoints++
				return point
			}
		}
		t.Fatal("missing checkpoint", scanner.Err())
		return store.SyncCheckpoint{}
	}
	first := readPoint()
	if last != 41 || !first.Session.Executing {
		t.Fatalf("initial catchup incomplete: %+v", first)
	}
	done, err := st.FinishRun(ctx, "s", "r", "a", "succeeded", "answer")
	if err != nil {
		t.Fatal(err)
	}
	app.hub.notify("s")
	final := readPoint()
	if final.ThroughSequence != done.Sequence || final.Session.Executing || final.Session.LatestReplySequence != done.Sequence || checkpoints != 2 {
		t.Fatalf("completion checkpoint: %+v", final)
	}
	stored, err := st.EventsAfter(ctx, "s", 0, 100)
	if err != nil || len(stored) != 42 {
		t.Fatalf("control frames persisted: %d %v", len(stored), err)
	}
}

func TestSnapshotAPIIncludesOnlyCurrentInputProjection(t *testing.T) {
	app, id := inputQueueFixture(t)
	input, event, err := app.store.QueueInputWithDiagnostics(app.ctx, id, "pending", "Pending text", nil, true, "private-selection", "high", "manual", "quality")
	if err != nil {
		t.Fatal(err)
	}
	response := httptest.NewRecorder()
	app.session(response, httptest.NewRequest(http.MethodGet, "/api/sessions/"+id+"/snapshot", nil))
	var body struct {
		store.SyncCheckpoint
		Inputs []map[string]any `json:"queuedInputs"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if response.Code != 200 || body.ThroughSequence != event.Sequence || body.Session.PendingInputCount != 1 || len(body.Inputs) != 1 {
		t.Fatalf("invalid input snapshot: %d %s", response.Code, response.Body.String())
	}
	if len(body.Inputs[0]) != 3 || body.Inputs[0]["id"] != input.ID || body.Inputs[0]["content"] != input.Content || body.Inputs[0]["status"] != "queued" {
		t.Fatalf("unexpected queue payload: %+v", body.Inputs)
	}
}

func TestRenameFromBranchPublishesRootTitleToItsGroup(t *testing.T) {
	ctx := t.Context()
	st, err := store.Open(filepath.Join(t.TempDir(), "titles.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	root, branch, sibling := uuid.NewString(), uuid.NewString(), uuid.NewString()
	_, err = st.Create(ctx, root, "Before")
	must(err)
	point, _, err := st.BeginRun(ctx, root, "run", "fork-point", "root input")
	must(err)
	_, err = st.FinishRun(ctx, root, "run", "reply", "succeeded", "root reply")
	must(err)
	for _, id := range []string{branch, sibling} {
		_, err := st.Fork(ctx, root, id, point.ID)
		must(err)
	}
	app := &App{store: st, ctx: ctx}
	handler := app.stateMutations(http.HandlerFunc(app.session))
	server := httptest.NewServer(handler)
	defer server.Close()
	// Use a sibling's regular conversation stream without any workspace
	// subscription. It should receive a fresh checkpoint, not a title record.
	initial, err := st.Checkpoint(ctx, sibling)
	must(err)
	client := &http.Client{Timeout: 4 * time.Second}
	response, err := client.Get(fmt.Sprintf("%s/api/sessions/%s/events?after=%d", server.URL, sibling, initial.ThroughSequence))
	must(err)
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatal(response.Status)
	}
	scanner := bufio.NewScanner(response.Body)
	readCheckpoint := func() store.SyncCheckpoint {
		t.Helper()
		kind := ""
		for scanner.Scan() {
			line := scanner.Text()
			if strings.HasPrefix(line, "event: ") {
				kind = strings.TrimPrefix(line, "event: ")
			}
			if !strings.HasPrefix(line, "data: ") {
				continue
			}
			if kind == "record" {
				t.Fatal("a group rename appended a record to the sibling's stream")
			}
			if kind == "sync" {
				var cp store.SyncCheckpoint
				must(json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &cp))
				return cp
			}
		}
		t.Fatalf("missing checkpoint: %v", scanner.Err())
		return store.SyncCheckpoint{}
	}
	if cp := readCheckpoint(); cp.Session.Title != "Before" {
		t.Fatalf("initial title: %q", cp.Session.Title)
	}
	unrelated, leave, ok := app.hub.subscribe("unrelated", "")
	if !ok {
		t.Fatal("could not subscribe unrelated stream")
	}
	defer leave()
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, httptest.NewRequest(http.MethodPatch, "/api/sessions/"+branch, strings.NewReader(`{"title":"After"}`)))
	if w.Code != http.StatusOK {
		t.Fatalf("rename: %d %s", w.Code, w.Body.String())
	}
	var updated store.Session
	must(json.Unmarshal(w.Body.Bytes(), &updated))
	if updated.ID != branch || updated.Title != "After" || updated.TitleThroughSequence <= initial.Session.TitleThroughSequence {
		t.Fatalf("invalid branch rename acknowledgement: %+v", updated)
	}
	if cp := readCheckpoint(); cp.ThroughSequence != initial.ThroughSequence || cp.Session.ID != sibling ||
		cp.Session.Title != "After" || cp.Session.TitleThroughSequence != updated.TitleThroughSequence {
		t.Fatalf("invalid sibling checkpoint after rename: %+v", cp)
	}
	select {
	case <-unrelated.title:
		t.Fatal("a different conversation was notified of the rename")
	default:
	}
	workspace, err := app.stateUpdate(ctx, "localhost", stateCheckpoint{})
	must(err)
	if workspace.Revisions["sessions"] != 1 || workspace.Revisions["status"] != 0 || workspace.Sessions == nil ||
		len(workspace.Sessions.Items) != 1 || workspace.Sessions.Items[0].Title != "After" {
		t.Fatalf("rename did not publish one committed group summary: %+v", workspace)
	}
}

func TestSnapshotAnchorsAndMessageWindowHTTP(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	ctx := context.Background()
	id := uuid.NewString()
	if _, err := st.Create(ctx, id, "Anchor HTTP"); err != nil {
		t.Fatal(err)
	}
	var userSeqs []int64
	for i := 1; i <= 12; i++ {
		userMsg, _, err := st.BeginRun(ctx, id, fmt.Sprintf("r-%d", i), fmt.Sprintf("u-%d", i), fmt.Sprintf("Prompt %d", i))
		if err != nil {
			t.Fatal(err)
		}
		userSeqs = append(userSeqs, userMsg.Sequence)
		if _, err := st.FinishRun(ctx, id, fmt.Sprintf("r-%d", i), fmt.Sprintf("a-%d", i), "succeeded", fmt.Sprintf("Reply %d", i)); err != nil {
			t.Fatal(err)
		}
	}
	app := &App{store: st, ctx: ctx}

	w := httptest.NewRecorder()
	app.session(w, httptest.NewRequest(http.MethodGet, "/api/sessions/"+id+"/snapshot?limit=6", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("snapshot: %d %s", w.Code, w.Body.String())
	}
	var snap struct {
		Messages []messageWithResults       `json:"messages"`
		Anchors  []store.ConversationAnchor `json:"anchors"`
		HasOlder bool                       `json:"hasOlder"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &snap); err != nil {
		t.Fatal(err)
	}
	if len(snap.Messages) != 6 || !snap.HasOlder || len(snap.Anchors) != 12 || snap.Anchors[0].Preview != "Prompt 1" || snap.Anchors[11].Preview != "Prompt 12" {
		t.Fatalf("snapshot anchors/window mismatch: msgs=%d hasOlder=%v anchors=%d", len(snap.Messages), snap.HasOlder, len(snap.Anchors))
	}

	w = httptest.NewRecorder()
	app.session(w, httptest.NewRequest(http.MethodGet, fmt.Sprintf("/api/sessions/%s/message-window?around=%d&limit=8", id, userSeqs[3]), nil))
	if w.Code != http.StatusOK {
		t.Fatalf("message-window: %d %s", w.Code, w.Body.String())
	}
	var win struct {
		Messages []messageWithResults `json:"messages"`
		HasOlder bool                 `json:"hasOlder"`
		HasNewer bool                 `json:"hasNewer"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &win); err != nil {
		t.Fatal(err)
	}
	if len(win.Messages) != 8 || !win.HasOlder || !win.HasNewer || win.Messages[2].ID != "u-4" || win.Messages[3].ID != "a-4" {
		t.Fatalf("message-window content: len=%d hasOlder=%v hasNewer=%v first4=%v", len(win.Messages), win.HasOlder, win.HasNewer, []string{win.Messages[0].ID, win.Messages[1].ID, win.Messages[2].ID, win.Messages[3].ID})
	}

	for _, bad := range []string{"/message-window", "/message-window?around=0", "/message-window?around=1&limit=0", "/message-window?around=1&limit=101"} {
		w := httptest.NewRecorder()
		app.session(w, httptest.NewRequest(http.MethodGet, "/api/sessions/"+id+bad, nil))
		if w.Code != http.StatusBadRequest {
			t.Fatalf("%s: expected 400, got %d", bad, w.Code)
		}
	}
}

func TestMessageWindowDirectionsPreserveLegacyMessagesAPI(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	id := uuid.NewString()
	if _, err := st.Create(ctx, id, "Window"); err != nil {
		t.Fatal(err)
	}
	var sequences []int64
	for i := 0; i < 8; i++ {
		run := uuid.NewString()
		input, _, err := st.BeginRun(ctx, id, run, uuid.NewString(), "input")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := st.AppendRunEvent(ctx, id, run, "model_result", workerproto.Result{RunID: run, Turn: 1, ModelResult: &workerproto.ModelResult{ID: "model"}}); err != nil {
			t.Fatal(err)
		}
		finish, err := st.FinishRun(ctx, id, run, uuid.NewString(), "succeeded", "reply")
		if err != nil {
			t.Fatal(err)
		}
		var result struct{ Message store.Message }
		if err := json.Unmarshal(finish.Data, &result); err != nil {
			t.Fatal(err)
		}
		sequences = append(sequences, input.Sequence, result.Message.Sequence)
	}
	app := &App{store: st}
	get := func(path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		app.session(w, httptest.NewRequest(http.MethodGet, "/api/sessions/"+id+"/"+path, nil))
		return w
	}
	for _, test := range []struct {
		query        string
		start, end   int
		older, newer bool
	}{
		{"latest=1&limit=10", 6, 16, true, false},
		{fmt.Sprintf("before=%d&limit=3", sequences[6]), 3, 6, true, true},
		{fmt.Sprintf("before=%d&limit=3", sequences[3]), 0, 3, false, true},
		{fmt.Sprintf("after=%d&limit=3", sequences[12]), 13, 16, true, false},
		{fmt.Sprintf("after=%d&limit=3", sequences[15]), 16, 16, true, false},
		{fmt.Sprintf("around=%d&limit=6", sequences[8]), 6, 12, true, true},
	} {
		t.Run(test.query, func(t *testing.T) {
			w := get("message-window?" + test.query)
			var window struct {
				Messages           []messageWithResults
				HasOlder, HasNewer bool
				RevertedSequence   int64
			}
			if w.Code != http.StatusOK || w.Header().Get("Cache-Control") != "no-store" || json.Unmarshal(w.Body.Bytes(), &window) != nil || window.Messages == nil || len(window.Messages) != test.end-test.start || window.HasOlder != test.older || window.HasNewer != test.newer || window.RevertedSequence != 0 {
				t.Fatalf("unexpected window: %d %s", w.Code, w.Body.String())
			}
			for i, item := range window.Messages {
				if item.Sequence != sequences[test.start+i] || (item.Role == "assistant" && len(item.ModelResults) != 1) {
					t.Fatalf("unexpected message at offset %d: %+v", i, item)
				}
			}
		})
	}
	for _, query := range []string{"", "latest=0", "latest=1&around=3", "before=3&after=1", "after=-1", "before=0", "before=1&before=2", "latest=1&limit=101"} {
		if w := get("message-window?" + query); w.Code != http.StatusBadRequest {
			t.Errorf("%q: got %d", query, w.Code)
		}
	}
	w := get(fmt.Sprintf("messages?before=%d", sequences[15]))
	var legacy []messageWithResults
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &legacy) != nil || len(legacy) != 15 {
		t.Fatalf("legacy array API changed: %d %s", w.Code, w.Body.String())
	}
	// Revert from turn #7 onward and verify message-window reports the new revertedSequence.
	reverted, err := st.Revert(ctx, id, legacy[12].ID, sequences[12])
	if err != nil {
		t.Fatal(err)
	}
	rw := get("message-window?latest=1&limit=4")
	var postRevert struct {
		Messages           []messageWithResults
		HasOlder, HasNewer bool
		RevertedSequence   int64
	}
	if rw.Code != http.StatusOK || json.Unmarshal(rw.Body.Bytes(), &postRevert) != nil || postRevert.RevertedSequence != reverted.Sequence || len(postRevert.Messages) != 4 || !postRevert.HasOlder || postRevert.HasNewer {
		t.Fatalf("unexpected post-revert window: %d %s", rw.Code, rw.Body.String())
	}
	missing := httptest.NewRecorder()
	app.session(missing, httptest.NewRequest(http.MethodGet, "/api/sessions/"+uuid.NewString()+"/message-window?latest=1&limit=4", nil))
	if missing.Code != http.StatusNotFound {
		t.Fatalf("missing session status=%d, want 404", missing.Code)
	}
}
