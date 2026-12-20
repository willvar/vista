package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"vista/internal/modeltrace"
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
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || got.Enabled || got.Diagnostics.Records != 0 || got.Diagnostics.RetentionDays != modeltrace.RetentionDays {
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
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || !got.Enabled || got.Diagnostics.Records != 1 || got.Diagnostics.Bytes <= 0 {
		t.Fatalf("unexpected populated debug stats: %+v %v", got, err)
	}
	beforeDiag := app.updates.snapshot().Revisions["diagnostics"]
	del := httptest.NewRecorder()
	app.clearModelDiagnostics(del, httptest.NewRequest(http.MethodDelete, "/api/diagnostics", nil))
	if del.Code != http.StatusOK {
		t.Fatalf("DELETE /api/diagnostics = %d %s", del.Code, del.Body.String())
	}
	if app.updates.snapshot().Revisions["diagnostics"] <= beforeDiag {
		t.Fatal("expected diagnostics revision to advance on clear")
	}
	if app.updates.diagnosticChanges(beforeDiag, app.updates.snapshot().Revisions["diagnostics"]) != nil {
		t.Fatal("expected cleared delta cache to force full diagnostic index reload")
	}
	w = httptest.NewRecorder()
	app.debugSettings(w, httptest.NewRequest(http.MethodGet, "/api/debug", nil))
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || got.Diagnostics.Records != 0 || got.Diagnostics.Bytes != 0 {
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
		var result snapshot
		if want == http.StatusOK {
			if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil || result.Revision == "" {
				t.Fatalf("missing debug revision: %s (%v)", w.Body, err)
			}
		}
		return result
	}
	before := request(http.MethodGet, "", http.StatusOK)
	request(http.MethodPut, `{"enabled":true}`, http.StatusBadRequest)
	active := request(http.MethodPut, `{"enabled":true,"revision":"`+before.Revision+`"}`, http.StatusOK)
	if !active.Enabled || active.Revision == before.Revision {
		t.Fatalf("expected a new active revision: %+v", active)
	}
	rev := app.updates.snapshot().Revisions["status"]
	request(http.MethodPut, `{"enabled":false,"revision":"`+before.Revision+`"}`, http.StatusConflict)
	if !app.debugModeEnabled() || app.updates.snapshot().Revisions["status"] != rev || request(http.MethodGet, "", http.StatusOK) != active {
		t.Fatal("a stale write changed the active settings, storage or status stream")
	}
	next := request(http.MethodPut, `{"enabled":false,"revision":"`+active.Revision+`"}`, http.StatusOK)
	if next.Enabled || next.Revision == active.Revision || request(http.MethodGet, "", http.StatusOK) != next {
		t.Fatalf("failed to save the current revision: %+v", next)
	}
}
