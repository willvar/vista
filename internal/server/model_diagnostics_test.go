package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"vista/internal/modeltrace"
	"vista/internal/schedule"
	"vista/internal/store"
	"vista/internal/workerproto"
)

func TestModelDiagnosticsAPIIndependentReadAndRunOwnership(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	ctx := context.Background()
	session, other, run, id := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	for _, s := range []string{session, other} {
		if _, err := st.Create(ctx, s, "test"); err != nil {
			t.Fatal(err)
		}
	}
	if _, _, err := st.BeginRun(ctx, session, run, "input", "hello"); err != nil {
		t.Fatal(err)
	}
	record := modeltrace.Record{Scope: modeltrace.Scope{SessionID: session, RunID: run, Turn: 1}, ID: id, StartedAt: time.Now(), Protocol: "openai-chat", Model: "fixture", Error: "parser failed", Exchanges: []*modeltrace.Exchange{{Status: 200, Response: modeltrace.Body{Content: "data: failed\n\n", Encoding: "utf-8", Bytes: 14}}}}
	if err := modeltrace.Save(dir, record); err != nil {
		t.Fatal(err)
	}
	app := &App{store: st, dir: dir}
	base := "/api/sessions/" + session + "/runs/" + run + "/diagnostics"
	for _, check := range []struct {
		path string
		code int
	}{
		{base, 200}, {base + "/" + id, 200}, {base + "/" + uuid.NewString(), 404},
		{"/api/sessions/" + other + "/runs/" + run + "/diagnostics", 404},
		{"/api/sessions/" + session + "/runs/" + uuid.NewString() + "/diagnostics", 404},
		{base + "/unsafe", 404},
	} {
		w := httptest.NewRecorder()
		// No stream subscription or debug cookie is needed to inspect a saved record.
		app.session(w, httptest.NewRequest(http.MethodGet, check.path, nil))
		if w.Code != check.code {
			t.Fatalf("%s: %d %s", check.path, w.Code, w.Body.String())
		}
		if w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("diagnostics must not be cached")
		}
		if check.path == base+"/"+id && !strings.Contains(w.Body.String(), "data: failed") {
			t.Fatal("missing original response")
		}
		if check.path == base {
			var list []modeltrace.Summary
			if err := json.Unmarshal(w.Body.Bytes(), &list); err != nil || len(list) != 1 || strings.Contains(w.Body.String(), "data: failed") {
				t.Fatalf("index eagerly included response body: %s %v", w.Body.String(), err)
			}
		}
	}
}

func TestWorkspaceDebugModeControlsQueuedInterjectionAndDiagnosticsStorage(t *testing.T) {
	app, session := inputQueueFixture(t)
	app.configDir = t.TempDir()
	if err := os.Chmod(app.configDir, 0700); err != nil {
		t.Fatal(err)
	}
	app.dir = t.TempDir()
	if app.debugModeEnabled() {
		t.Fatal("debug mode should default off")
	}
	// GET /api/debug returns default disabled state and empty stats.
	w := httptest.NewRecorder()
	app.debugSettings(w, httptest.NewRequest(http.MethodGet, "/api/debug", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("GET /api/debug = %d %s", w.Code, w.Body.String())
	}
	var got debugSettingsResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || got.Enabled || got.Diagnostics == nil || got.Diagnostics.Records != 0 || got.Diagnostics.RetentionDays != modeltrace.RetentionDays {
		t.Fatalf("unexpected initial debug response: %+v %v", got, err)
	}
	// Reject invalid payloads.
	for _, body := range []string{`{}`, `{"enabled":"yes","revision":"missing"}`, `{"enabled":true,"revision":"missing","extra":1}`, `{"enabled":true,"revision":"missing"}{}`} {
		bad := httptest.NewRecorder()
		app.debugSettings(bad, httptest.NewRequest(http.MethodPut, "/api/debug", strings.NewReader(body)))
		if bad.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for %s, got %d", body, bad.Code)
		}
	}
	// Enabling workspace debug mode persists to config, notifies status, and flows into interjections.
	beforeStatus := app.updates.snapshot().Revisions["status"]
	w = httptest.NewRecorder()
	app.debugSettings(w, httptest.NewRequest(http.MethodPut, "/api/debug", strings.NewReader(`{"enabled":true,"revision":"`+got.Revision+`"}`)))
	if w.Code != http.StatusOK {
		t.Fatalf("PUT /api/debug = %d %s", w.Code, w.Body.String())
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || got.Revision == "" || !app.debugModeEnabled() {
		t.Fatal("expected workspace debug mode enabled")
	}
	if app.updates.snapshot().Revisions["status"] <= beforeStatus {
		t.Fatal("expected status revision to advance on debug mode toggle")
	}
	// Independent workspace instance reading another configDir remains disabled.
	otherDir := t.TempDir()
	if err := os.Chmod(otherDir, 0700); err != nil {
		t.Fatal(err)
	}
	other := &App{configDir: otherDir}
	if other.debugModeEnabled() {
		t.Fatal("other workspace should stay disabled")
	}
	// /api/status reflects workspace debugMode.
	statusSnap, err := app.statusSnapshot(app.ctx, "127.0.0.1:5186")
	if err != nil || statusSnap["debugMode"] != true || statusSnap["debugRevision"] != got.Revision {
		t.Fatalf("expected statusSnapshot debugMode=true, got %+v %v", statusSnap["debugMode"], err)
	}
	// Fresh App reading the same configDir loads persisted enabled state.
	reloaded := &App{configDir: app.configDir}
	if !reloaded.debugModeEnabled() {
		t.Fatal("reloaded workspace should inherit persisted debug mode")
	}
	// Queued interjections inherit current workspace debug mode, not client cookies.
	input, _, err := app.store.QueueInputWithDiagnostics(app.ctx, session, uuid.NewString(), "capture this", nil, false)
	if err != nil {
		t.Fatalf("queue input: %v", err)
	}
	command, err := app.pullInterjection(app.ctx, session, "run")
	if err != nil || command == nil || !command.Debug || command.InputID != input.ID {
		t.Fatalf("interjection should follow workspace debug mode: %+v %v", command, err)
	}
	// Saved diagnostics appear in stats and DELETE /api/diagnostics clears them and advances diagnostics revision.
	runID, diagID := uuid.NewString(), uuid.NewString()
	record := modeltrace.Record{Scope: modeltrace.Scope{SessionID: session, RunID: runID, Turn: 1}, ID: diagID, StartedAt: time.Now(), Protocol: "openai-chat", Model: "fixture"}
	if err := modeltrace.Save(app.dir, record); err != nil {
		t.Fatal(err)
	}
	app.updates.diagnosticSaved(record.Summary())
	w = httptest.NewRecorder()
	app.debugSettings(w, httptest.NewRequest(http.MethodGet, "/api/debug", nil))
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || !got.Enabled || got.Diagnostics == nil || got.Diagnostics.Records != 1 || got.Diagnostics.Bytes <= 0 {
		t.Fatalf("unexpected populated debug stats: %+v %v", got, err)
	}
	debugRevision := got.Revision
	beforeDiag := app.updates.snapshot().Revisions["diagnostics"]
	del := httptest.NewRecorder()
	app.clearModelDiagnostics(del, httptest.NewRequest(http.MethodDelete, "/api/diagnostics", nil))
	if del.Code != http.StatusOK {
		t.Fatalf("DELETE /api/diagnostics = %d %s", del.Code, del.Body.String())
	}
	var cleared debugSettingsResponse
	if err := json.Unmarshal(del.Body.Bytes(), &cleared); err != nil || cleared.Diagnostics == nil || cleared.Diagnostics.Records != 0 || cleared.Diagnostics.Bytes != 0 {
		t.Fatalf("unexpected clear reply: %s (%v)", del.Body, err)
	}
	if app.updates.snapshot().Revisions["diagnostics"] <= beforeDiag {
		t.Fatal("expected diagnostics revision to advance on clear")
	}
	if app.updates.diagnosticChanges(beforeDiag, app.updates.snapshot().Revisions["diagnostics"]) != nil {
		t.Fatal("expected cleared delta cache to force full diagnostic index reload")
	}
	w = httptest.NewRecorder()
	app.debugSettings(w, httptest.NewRequest(http.MethodGet, "/api/debug", nil))
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || got.Revision != debugRevision || got.Diagnostics == nil || got.Diagnostics.Records != 0 || got.Diagnostics.Bytes != 0 {
		t.Fatalf("expected cleared debug stats: %+v %v", got, err)
	}
	var protoCmd workerproto.Command
	if err := json.Unmarshal([]byte(`{"debug":true,"runId":"run"}`), &protoCmd); err != nil || !protoCmd.Debug {
		t.Fatalf("worker debug transport: %+v %v", protoCmd, err)
	}
}

func TestDebugSettingsRequireCurrentWorkspaceRevision(t *testing.T) {
	app, _ := inputQueueFixture(t)
	app.configDir, app.dir = t.TempDir(), t.TempDir()
	if err := os.Chmod(app.configDir, 0700); err != nil {
		t.Fatal(err)
	}
	// A file in place of the diagnostics directory fails Stats even as root.
	blocked := filepath.Join(app.dir, "model-diagnostics")
	if err := os.WriteFile(blocked, nil, 0600); err != nil {
		t.Fatal(err)
	}
	type snapshot struct {
		Enabled  bool   `json:"enabled"`
		Revision string `json:"revision"`
	}
	request := func(method, body string, want int) snapshot {
		t.Helper()
		w := httptest.NewRecorder()
		app.debugSettings(w, httptest.NewRequest(method, "/api/debug", strings.NewReader(body)))
		if w.Code != want {
			t.Fatalf("%s: expected %d, got %d: %s", method, want, w.Code, w.Body)
		}
		var result struct {
			snapshot
			Diagnostics json.RawMessage `json:"diagnostics"`
		}
		if want == http.StatusOK {
			if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil || result.Revision == "" {
				t.Fatalf("missing debug revision: %s (%v)", w.Body, err)
			}
			if string(result.Diagnostics) != "null" {
				t.Fatalf("unavailable counters must not look empty: %s", w.Body)
			}
		}
		return result.snapshot
	}
	before := request(http.MethodGet, "", http.StatusOK)
	request(http.MethodPut, `{"enabled":true}`, http.StatusBadRequest)
	beforeStatus := app.updates.snapshot().Revisions["status"]
	active := request(http.MethodPut, `{"enabled":true,"revision":"`+before.Revision+`"}`, http.StatusOK)
	if !active.Enabled || active.Revision == before.Revision {
		t.Fatalf("expected a new active revision: %+v", active)
	}
	rev := app.updates.snapshot().Revisions["status"]
	if rev <= beforeStatus {
		t.Fatal("successful write must publish status even when counters are unavailable")
	}
	request(http.MethodPut, `{"enabled":false,"revision":"`+before.Revision+`"}`, http.StatusConflict)
	if !app.debugModeEnabled() || app.updates.snapshot().Revisions["status"] != rev || request(http.MethodGet, "", http.StatusOK) != active {
		t.Fatal("a stale write changed the active settings, storage or status stream")
	}
	next := request(http.MethodPut, `{"enabled":false,"revision":"`+active.Revision+`"}`, http.StatusOK)
	reloaded := (&App{configDir: app.configDir}).currentDebugConfig()
	if next.Enabled || next.Revision == active.Revision || request(http.MethodGet, "", http.StatusOK) != next || reloaded.Enabled || reloaded.Revision != next.Revision {
		t.Fatalf("failed to save the current revision: %+v", next)
	}
	beforeDelete := app.updates.snapshot().Revisions["diagnostics"]
	w := httptest.NewRecorder()
	app.clearModelDiagnostics(w, httptest.NewRequest(http.MethodDelete, "/api/diagnostics", nil))
	if w.Code != http.StatusInternalServerError || app.updates.snapshot().Revisions["diagnostics"] != beforeDelete {
		t.Fatalf("a failed clear must not report success: %d %s", w.Code, w.Body)
	}
}

func TestClearDiagnosticsHandlesPostClearStatsFailure(t *testing.T) {
	app, session := inputQueueFixture(t)
	app.configDir, app.dir = t.TempDir(), t.TempDir()
	if err := os.Chmod(app.configDir, 0700); err != nil {
		t.Fatal(err)
	}
	record := modeltrace.Record{
		Scope:     modeltrace.Scope{SessionID: session, RunID: uuid.NewString(), Turn: 1},
		ID:        uuid.NewString(),
		StartedAt: time.Now(),
		Protocol:  "openai-chat",
		Model:     "fixture",
	}
	if err := modeltrace.Save(app.dir, record); err != nil {
		t.Fatal(err)
	}
	app.diagnosticStats = func(string) (modeltrace.StorageStats, error) {
		return modeltrace.StorageStats{Records: 7, Bytes: 4096}, errors.New("unreadable after clear")
	}
	beforeDiag := app.updates.snapshot().Revisions["diagnostics"]
	w := httptest.NewRecorder()
	app.clearModelDiagnostics(w, httptest.NewRequest(http.MethodDelete, "/api/diagnostics", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("DELETE /api/diagnostics after commit must not return 500: %d %s", w.Code, w.Body.String())
	}
	if w.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("clear response must disable caching")
	}
	var reply struct {
		Diagnostics json.RawMessage `json:"diagnostics"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &reply); err != nil || string(reply.Diagnostics) != "null" {
		t.Fatalf("post-clear stats failure must return null diagnostics: %s (%v)", w.Body.String(), err)
	}
	if app.updates.snapshot().Revisions["diagnostics"] <= beforeDiag {
		t.Fatal("expected diagnostics revision to advance when clear succeeded")
	}
	actual, err := modeltrace.Stats(app.dir)
	if err != nil || actual.Records != 0 || actual.Bytes != 0 {
		t.Fatalf("expected saved records to be cleared on disk: %+v %v", actual, err)
	}
}

func TestWorkspaceDebugModeCapturesScheduledRestartCompactionAndDelegatedChild(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	configDir := filepath.Join(t.TempDir(), "workspace")
	stateDir := filepath.Join(configDir, "state")
	if err := os.MkdirAll(stateDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(configDir, 0700); err != nil {
		t.Fatal(err)
	}
	db, err := store.Open(filepath.Join(stateDir, "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	var app *App
	setDebug := func(enabled bool) error {
		get := httptest.NewRecorder()
		app.debugSettings(get, httptest.NewRequest(http.MethodGet, "/api/debug", nil))
		if get.Code != http.StatusOK {
			return fmt.Errorf("GET /api/debug = %d %s", get.Code, get.Body.String())
		}
		var current debugSettingsResponse
		if err := json.Unmarshal(get.Body.Bytes(), &current); err != nil {
			return err
		}
		body, _ := json.Marshal(map[string]any{"enabled": enabled, "revision": current.Revision})
		put := httptest.NewRecorder()
		app.debugSettings(put, httptest.NewRequest(http.MethodPut, "/api/debug", strings.NewReader(string(body))))
		if put.Code != http.StatusOK {
			return fmt.Errorf("PUT /api/debug = %d %s", put.Code, put.Body.String())
		}
		return nil
	}

	var offToOnTurns, onToOffTurns atomic.Int32
	toggleErrs := make(chan error, 4)
	writeSSE := func(w http.ResponseWriter, event any) {
		encoded, _ := json.Marshal(event)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", encoded)
	}
	writeAnswer := func(w http.ResponseWriter, text string) {
		writeSSE(w, map[string]any{"choices": []any{map[string]any{"delta": map[string]string{"content": text}, "finish_reason": "stop"}}})
	}
	writeDelegate := func(w http.ResponseWriter, callID, task string) {
		args, _ := json.Marshal(map[string]string{"task": task})
		writeSSE(w, map[string]any{"choices": []any{map[string]any{"delta": map[string]any{"tool_calls": []any{
			map[string]any{"index": 0, "id": callID, "type": "function", "function": map[string]string{"name": "delegate", "arguments": string(args)}},
		}}, "finish_reason": "tool_calls"}}})
	}

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			Messages []struct {
				Role    string `json:"role"`
				Content string `json:"content"`
			} `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		var user string
		var hasRuntimeNotice bool
		for _, m := range request.Messages {
			if m.Role == "user" {
				if strings.HasPrefix(m.Content, "Runtime event (context data") || strings.HasPrefix(m.Content, "Vista service restart.") {
					hasRuntimeNotice = true
					continue
				}
				user = m.Content
			}
		}
		switch {
		case strings.Contains(user, "Completed execution transcript"):
			writeAnswer(w, "Concise compacted summary.")
		case user == "child-via-server-on":
			writeAnswer(w, "child on report")
		case user == "child-via-server-off":
			writeAnswer(w, "child off report")
		case user == "delegate-off-to-on":
			if offToOnTurns.Add(1) == 1 {
				if err := setDebug(true); err != nil {
					toggleErrs <- err
				}
				writeDelegate(w, "srv-child-on", "child-via-server-on")
				return
			}
			if hasRuntimeNotice {
				writeAnswer(w, "delegate off-to-on done")
				return
			}
			writeAnswer(w, "waiting for child on report")
		case user == "delegate-on-to-off":
			if onToOffTurns.Add(1) == 1 {
				if err := setDebug(false); err != nil {
					toggleErrs <- err
				}
				writeDelegate(w, "srv-child-off", "child-via-server-off")
				return
			}
			if hasRuntimeNotice {
				writeAnswer(w, "delegate on-to-off done")
				return
			}
			writeAnswer(w, "waiting for child off report")
		default:
			writeAnswer(w, "synthetic reply")
		}
	}))
	defer upstream.Close()

	fixtureModel := configuredModel{
		Key: "fixture", ID: "fixture-model", Provider: "openai-chat", ProviderID: "custom",
		Authentication: "none", BaseURL: upstream.URL, InputModalities: []string{"text"},
	}
	catalog := modelCatalog{Default: fixtureModel.Key, Models: []configuredModel{fixtureModel}}
	app = &App{
		ctx:          ctx,
		store:        db,
		configDir:    configDir,
		dir:          stateDir,
		started:      time.Now().Add(-time.Minute),
		memoryConfig: defaultMemoryConfig,
		models:       catalog,
		baseModels:   catalog,
		scheduleWake: make(chan struct{}, 1),
	}
	app.workerLauncher = app.launchInProcessWorker
	defer func() {
		app.stopAll()
		app.background.Wait()
	}()

	waitIdle := func(t *testing.T, sessionID string) {
		t.Helper()
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := db.RunningRunID(ctx, sessionID); errors.Is(err, store.ErrNotFound) {
				return
			}
			time.Sleep(15 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for session %s to finish", sessionID)
	}
	listDiagnosticsAPI := func(t *testing.T, sessionID, runID string) []modeltrace.Summary {
		t.Helper()
		w := httptest.NewRecorder()
		app.session(w, httptest.NewRequest(http.MethodGet, "/api/sessions/"+sessionID+"/runs/"+runID+"/diagnostics", nil))
		if w.Code != http.StatusOK {
			t.Fatalf("GET diagnostics for %s/%s = %d %s", sessionID, runID, w.Code, w.Body.String())
		}
		var list []modeltrace.Summary
		if err := json.Unmarshal(w.Body.Bytes(), &list); err != nil {
			t.Fatalf("decode diagnostics: %v", err)
		}
		return list
	}
	assertRunSucceeded := func(t *testing.T, sessionID, runID string) {
		t.Helper()
		events, err := db.EventsAfter(ctx, sessionID, 0, 200)
		if err != nil {
			t.Fatal(err)
		}
		for _, event := range events {
			if event.Kind != "run_finished" {
				continue
			}
			var payload struct {
				RunID  string `json:"runId"`
				Status string `json:"status"`
			}
			if json.Unmarshal(event.Data, &payload) == nil && payload.RunID == runID && payload.Status == "succeeded" {
				return
			}
		}
		t.Fatalf("run %s in session %s did not succeed", runID, sessionID)
	}
	assertCompactionSucceeded := func(t *testing.T, sessionID, runID string) {
		t.Helper()
		events, err := db.EventsAfter(ctx, sessionID, 0, 200)
		if err != nil {
			t.Fatal(err)
		}
		for _, event := range events {
			if event.Kind != "context_status" {
				continue
			}
			var payload workerproto.CompactionStatus
			if json.Unmarshal(event.Data, &payload) == nil && payload.RunID == runID && payload.Phase == "compacted" {
				return
			}
		}
		t.Fatalf("compaction %s in session %s did not succeed", runID, sessionID)
	}

	t.Run("scheduled run follows workspace debug mode", func(t *testing.T) {
		now := time.Now().UnixMilli()
		item, err := db.SaveSchedule(ctx, store.Schedule{
			Name: "Diag Schedule", Prompt: "run scheduled work", ModelKey: fixtureModel.Key,
			Rule: schedule.Rule{Kind: "interval", Minutes: 60, Timezone: "UTC"},
		}, now)
		if err != nil {
			t.Fatal(err)
		}
		for _, enabled := range []bool{true, false} {
			if err := setDebug(enabled); err != nil {
				t.Fatal(err)
			}
			beforeDiag := app.updates.snapshot().Revisions["diagnostics"]
			if err := db.QueueScheduleNow(ctx, item.ID, uuid.NewString(), time.Now().UnixMilli()); err != nil {
				t.Fatal(err)
			}
			if _, err := app.stepSchedules(); err != nil {
				t.Fatal(err)
			}
			var occ store.ScheduleRun
			deadline := time.Now().Add(10 * time.Second)
			for time.Now().Before(deadline) {
				history, _, err := db.ScheduleHistory(ctx, item.ID, 0)
				if err == nil && len(history) > 0 && history[0].SessionID != "" && history[0].RunID != "" {
					occ = history[0]
					break
				}
				time.Sleep(15 * time.Millisecond)
			}
			if occ.SessionID == "" || occ.RunID == "" {
				t.Fatalf("scheduled run did not bind session/run (enabled=%v)", enabled)
			}
			waitIdle(t, occ.SessionID)
			assertRunSucceeded(t, occ.SessionID, occ.RunID)
			records := listDiagnosticsAPI(t, occ.SessionID, occ.RunID)
			if enabled {
				if len(records) == 0 || records[0].Purpose != "conversation" {
					t.Fatalf("scheduled run with debug on missing diagnostics: %+v", records)
				}
				if app.updates.snapshot().Revisions["diagnostics"] <= beforeDiag {
					t.Fatal("scheduled run diagnostic did not advance diagnostics revision")
				}
			} else if len(records) != 0 {
				t.Fatalf("scheduled run with debug off should omit diagnostics: %+v", records)
			}
		}
	})

	t.Run("eligible restart continuation follows workspace debug mode", func(t *testing.T) {
		sessionID := uuid.NewString()
		if _, err := db.Create(ctx, sessionID, "restart diag"); err != nil {
			t.Fatal(err)
		}
		if err := app.startWorkerUsing(sessionID, app.launchInProcessWorker); err != nil {
			t.Fatal(err)
		}
		for _, enabled := range []bool{true, false} {
			oldRun := uuid.NewString()
			if _, _, err := db.BeginRun(ctx, sessionID, oldRun, uuid.NewString(), "continue after restart"); err != nil {
				t.Fatal(err)
			}
			if err := db.RecoverExecutions(ctx); err != nil {
				t.Fatal(err)
			}
			if err := setDebug(enabled); err != nil {
				t.Fatal(err)
			}
			beforeDiag := app.updates.snapshot().Revisions["diagnostics"]
			app.launchRuntimeContinuation(sessionID)
			waitIdle(t, sessionID)
			events, err := db.EventsAfter(ctx, sessionID, 0, 200)
			if err != nil {
				t.Fatal(err)
			}
			contRunID := ""
			for _, event := range events {
				if event.Kind != "run_started" {
					continue
				}
				var payload struct {
					RunID   string `json:"runId"`
					Runtime bool   `json:"runtime"`
				}
				if json.Unmarshal(event.Data, &payload) == nil && payload.Runtime {
					contRunID = payload.RunID
				}
			}
			if contRunID == "" || contRunID == oldRun {
				t.Fatalf("restart continuation did not start a runtime run (enabled=%v)", enabled)
			}
			assertRunSucceeded(t, sessionID, contRunID)
			records := listDiagnosticsAPI(t, sessionID, contRunID)
			if enabled {
				if len(records) == 0 || records[0].Purpose != "conversation" {
					t.Fatalf("restart continuation with debug on missing diagnostics: %+v", records)
				}
				if app.updates.snapshot().Revisions["diagnostics"] <= beforeDiag {
					t.Fatal("restart continuation diagnostic did not advance diagnostics revision")
				}
			} else if len(records) != 0 {
				t.Fatalf("restart continuation with debug off should omit diagnostics: %+v", records)
			}
		}
	})

	t.Run("compaction follows workspace debug mode", func(t *testing.T) {
		sessionID := uuid.NewString()
		if _, err := db.Create(ctx, sessionID, "compaction diag"); err != nil {
			t.Fatal(err)
		}
		if err := app.startWorkerUsing(sessionID, app.launchInProcessWorker); err != nil {
			t.Fatal(err)
		}
		longReply := strings.Repeat("Detailed technical findings and verification notes for compaction. ", 40)
		for _, enabled := range []bool{true, false} {
			seedRun := uuid.NewString()
			if _, _, err := db.BeginRun(ctx, sessionID, seedRun, uuid.NewString(), "analyze details"); err != nil {
				t.Fatal(err)
			}
			if _, err := db.FinishRun(ctx, sessionID, seedRun, uuid.NewString(), "succeeded", longReply); err != nil {
				t.Fatal(err)
			}
			if err := setDebug(enabled); err != nil {
				t.Fatal(err)
			}
			beforeDiag := app.updates.snapshot().Revisions["diagnostics"]
			w := httptest.NewRecorder()
			app.compactSession(w, httptest.NewRequest(http.MethodPost, "/api/sessions/"+sessionID+"/compact", strings.NewReader(`{}`)), sessionID)
			if w.Code != http.StatusAccepted {
				t.Fatalf("POST compact (enabled=%v) = %d %s", enabled, w.Code, w.Body.String())
			}
			var accepted struct {
				RunID string `json:"runId"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &accepted); err != nil || accepted.RunID == "" {
				t.Fatalf("compact response: %s (%v)", w.Body.String(), err)
			}
			waitIdle(t, sessionID)
			assertCompactionSucceeded(t, sessionID, accepted.RunID)
			records := listDiagnosticsAPI(t, sessionID, accepted.RunID)
			if enabled {
				if len(records) == 0 || records[0].Purpose != "summary" {
					t.Fatalf("compaction with debug on missing summary diagnostics: %+v", records)
				}
				if app.updates.snapshot().Revisions["diagnostics"] <= beforeDiag {
					t.Fatal("compaction diagnostic did not advance diagnostics revision")
				}
			} else if len(records) != 0 {
				t.Fatalf("compaction with debug off should omit diagnostics: %+v", records)
			}
		}
	})

	t.Run("delegated child reflects mid-run PUT /api/debug toggle over worker IPC", func(t *testing.T) {
		sessionID := uuid.NewString()
		if _, err := db.Create(ctx, sessionID, "delegation diag"); err != nil {
			t.Fatal(err)
		}
		if err := app.startWorkerUsing(sessionID, app.launchInProcessWorker); err != nil {
			t.Fatal(err)
		}
		runModel, _, err := app.resolveSelection(ctx, sessionID, selectionInput{})
		if err != nil {
			t.Fatal(err)
		}

		// Off -> On mid-run: parent stays uncaptured, newly delegated child captures.
		if err := setDebug(false); err != nil {
			t.Fatal(err)
		}
		beforeDiag := app.updates.snapshot().Revisions["diagnostics"]
		runOffToOn := uuid.NewString()
		msg1, _, err := db.BeginRun(ctx, sessionID, runOffToOn, uuid.NewString(), "delegate-off-to-on")
		if err != nil {
			t.Fatal(err)
		}
		if err := app.dispatchRun(ctx, sessionID, runOffToOn, msg1, runModel); err != nil {
			t.Fatal(err)
		}
		waitIdle(t, sessionID)
		assertRunSucceeded(t, sessionID, runOffToOn)
		select {
		case err := <-toggleErrs:
			t.Fatalf("mid-run PUT /api/debug failed: %v", err)
		default:
		}
		records1 := listDiagnosticsAPI(t, sessionID, runOffToOn)
		if len(records1) != 1 || records1[0].TaskID != "main/srv-child-on" {
			t.Fatalf("off->on expected only child diagnostic, got %+v", records1)
		}
		if app.updates.snapshot().Revisions["diagnostics"] <= beforeDiag {
			t.Fatal("delegated child diagnostic did not advance diagnostics revision")
		}

		// On -> Off mid-run: parent keeps capturing, newly delegated child omits capture.
		runOnToOff := uuid.NewString()
		msg2, _, err := db.BeginRun(ctx, sessionID, runOnToOff, uuid.NewString(), "delegate-on-to-off")
		if err != nil {
			t.Fatal(err)
		}
		if err := app.dispatchRun(ctx, sessionID, runOnToOff, msg2, runModel); err != nil {
			t.Fatal(err)
		}
		waitIdle(t, sessionID)
		assertRunSucceeded(t, sessionID, runOnToOff)
		select {
		case err := <-toggleErrs:
			t.Fatalf("mid-run PUT /api/debug failed: %v", err)
		default:
		}
		records2 := listDiagnosticsAPI(t, sessionID, runOnToOff)
		var parentCount, childCount int
		for _, rec := range records2 {
			if rec.TaskID == "main" {
				parentCount++
			}
			if rec.TaskID == "main/srv-child-off" {
				childCount++
			}
		}
		if parentCount == 0 || childCount != 0 {
			t.Fatalf("on->off expected parent captured and new child omitted, got parent=%d child=%d (%+v)", parentCount, childCount, records2)
		}
	})
}
