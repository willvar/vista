package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"vista/internal/configstore"
	"vista/internal/store"
)

func TestLegacyArchivedWorkspaceRemainsAccessible(t *testing.T) {
	const id = "a86841e1-5873-4dc4-a937-239be5fe59a4"
	const sessionID = "b86841e1-5873-4dc4-a937-239be5fe59a4"
	const registry = `[{"id":"default","name":"","archived":false},{"id":"` + id + `","name":"Research","archived":true}]`
	ctx := t.Context()
	app := &App{ctx: ctx, configDir: t.TempDir()}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.Chmod(app.configDir, 0700))
	must(configstore.Write(app.configDir, configstore.Workspaces, []byte(registry)))
	p, err := openWorkspaces(app)
	must(err)
	t.Cleanup(p.close)
	must(p.createDirectory(p.configDir(id)))
	state := filepath.Join(p.configDir(id), "state")
	must(os.MkdirAll(state, 0700))
	st, err := store.Open(filepath.Join(state, "vista.db"))
	must(err)
	_, err = st.Create(ctx, sessionID, "Existing history")
	must(err)
	must(st.SetOpen(ctx, sessionID, false)) // No Worker needed for history.
	must(st.Close())

	call := func(method, path, body string, want int) *httptest.ResponseRecorder {
		t.Helper()
		w := httptest.NewRecorder()
		p.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(body)))
		if w.Code != want {
			t.Fatalf("%s %s: got %d, want %d (%s)", method, path, w.Code, want, w.Body)
		}
		return w
	}
	w := call(http.MethodGet, "/api/workspaces", "", http.StatusOK)
	var items []workspaceEntry
	must(json.Unmarshal(w.Body.Bytes(), &items))
	if len(items) != 2 || items[1].ID != id || items[1].Name != "Research" || strings.Contains(w.Body.String(), `"archived"`) {
		t.Fatalf("unexpected registry body: %s", w.Body)
	}
	base := "/workspaces/" + id
	legacy := "/profiles/" + id
	if got := call(http.MethodGet, "/api/profiles", "", http.StatusOK); got.Body.String() != w.Body.String() {
		t.Fatal("legacy registry route disagrees with the workspace registry")
	}
	if got := call(http.MethodGet, legacy+"/sessions/"+sessionID+"?history=1", "", http.StatusFound); got.Header().Get("Location") != base+"/sessions/"+sessionID+"?history=1" {
		t.Fatalf("legacy bookmark changed target: %s", got.Header().Get("Location"))
	}
	call(http.MethodGet, base+"/", "", http.StatusOK)
	if p.apps[id] != nil {
		t.Fatal("list and document reads must not open the workspace")
	}
	w = call(http.MethodGet, base+"/api/sessions", "", http.StatusOK)
	if got := call(http.MethodGet, legacy+"/api/sessions", "", http.StatusOK); got.Body.String() != w.Body.String() {
		t.Fatal("legacy API path does not see the same history")
	}
	var sessions []store.Session
	must(json.Unmarshal(w.Body.Bytes(), &sessions))
	if len(sessions) != 1 || sessions[0].ID != sessionID || sessions[0].Title != "Existing history" || sessions[0].Open {
		t.Fatalf("prior history or its lifecycle changed: %+v", sessions)
	}
	before := p.apps[id]
	for _, request := range []string{`{"archived":true}`, `{"archived":false}`, `{"name":"Other","archived":true}`} {
		call(http.MethodPatch, "/api/workspaces/"+id, request, http.StatusBadRequest)
	}
	if p.apps[id] != before || before.app.ctx.Err() != nil {
		t.Fatal("obsolete archive request stopped the workspace")
	}
	saved, _, err := configstore.Read(app.configDir, configstore.Workspaces)
	must(err)
	if string(saved) != registry {
		t.Fatal("reading the legacy registry or rejecting a request rewrote it")
	}
	call(http.MethodPatch, "/api/workspaces/"+id, `{"name":"Writing"}`, http.StatusOK)
	saved, _, err = configstore.Read(app.configDir, configstore.Workspaces)
	must(err)
	if strings.Contains(string(saved), `"archived"`) || !strings.Contains(string(saved), `"name":"Writing"`) {
		t.Fatalf("rename did not write the simplified registry: %s", saved)
	}
}

func TestDeleteWorkspaceClosesOnlyIdleTargetAndPublishesRegistry(t *testing.T) {
	ctx := t.Context()
	app := &App{ctx: ctx, configDir: t.TempDir()}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.Chmod(app.configDir, 0700))
	p, err := openWorkspaces(app)
	must(err)
	app.workspaces = p
	t.Cleanup(p.close)
	call := func(method, path, body string, want int) *httptest.ResponseRecorder {
		t.Helper()
		w := httptest.NewRecorder()
		p.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(body)))
		if w.Code != want {
			t.Fatalf("%s %s = %d, want %d: %s", method, path, w.Code, want, w.Body)
		}
		return w
	}
	newWorkspace := func(name string) workspaceEntry {
		t.Helper()
		w := call(http.MethodPost, workspaceRegistry, `{"name":"`+name+`"}`, http.StatusCreated)
		var entry workspaceEntry
		must(json.Unmarshal(w.Body.Bytes(), &entry))
		return entry
	}
	target, sibling := newWorkspace("Scratch"), newWorkspace("Keep")
	const confirm = `{"confirm":"delete-workspace"}`
	path := workspaceRegistry + "/" + target.ID
	base := workspacePrefix + target.ID
	call(http.MethodDelete, path, "{}", http.StatusBadRequest)
	call(http.MethodDelete, workspaceRegistry+"/default", confirm, http.StatusConflict)
	crossOrigin := httptest.NewRequest(http.MethodDelete, path, strings.NewReader(confirm))
	crossOrigin.Header.Set("Sec-Fetch-Site", "cross-site")
	denied := httptest.NewRecorder()
	p.ServeHTTP(denied, crossOrigin)
	if denied.Code != http.StatusForbidden {
		t.Fatalf("cross-origin deletion status = %d", denied.Code)
	}
	call(http.MethodGet, base+"/api/sessions", "", http.StatusOK)
	appForID := p.apps[target.ID].app
	const sessionID = "session-to-delete"
	_, err = appForID.store.Create(ctx, sessionID, "Must not outlive the workspace")
	must(err)
	_, _, err = appForID.store.BeginRun(ctx, sessionID, "run-in-progress", "prompt", "Work is running")
	must(err)
	busy := call(http.MethodDelete, path, confirm, http.StatusConflict)
	if appForID.ctx.Err() != nil || !strings.Contains(busy.Body.String(), `"workspace_busy"`) {
		t.Fatal("deletion interrupted running work")
	}
	_, err = appForID.store.FinishRun(ctx, sessionID, "run-in-progress", "answer", "succeeded", "Done")
	must(err)

	// A managed file reference must never make deletion follow an external path.
	outside := filepath.Join(t.TempDir(), "keep.txt")
	must(os.WriteFile(outside, []byte("outside Vista"), 0600))
	_ = os.Symlink(outside, filepath.Join(p.configDir(target.ID), "external-link")) // May be unavailable on Windows.
	before := app.updates.snapshot()
	call(http.MethodDelete, path, confirm, http.StatusNoContent)
	if appForID.ctx.Err() == nil || p.apps[target.ID] != nil {
		t.Fatal("deleted runtime was not drained")
	}
	if _, err := os.Stat(p.configDir(target.ID)); !os.IsNotExist(err) {
		t.Fatalf("target data still present: %v", err)
	}
	_, err = os.Stat(p.configDir(sibling.ID))
	must(err)
	_, err = os.Stat(outside)
	must(err)
	call(http.MethodGet, base+"/api/sessions", "", http.StatusNotFound)
	call(http.MethodGet, base+"/api/events", "", http.StatusGone)
	if got := call(http.MethodGet, base+"/", "", http.StatusFound); got.Header().Get("Location") != "/" {
		t.Fatal("deleted bookmark did not recover")
	}

	want := []workspaceEntry{{ID: defaultWorkspace}, sibling}
	point, err := app.stateUpdateScoped(ctx, "localhost", before, map[string]bool{"workspaces": true}, nil)
	must(err)
	if !slices.Equal(point.Workspaces, want) || point.Revisions["workspaces"] != before.Revisions["workspaces"]+1 || point.Revisions[legacyWorkspaceTopic] != point.Revisions["workspaces"] {
		t.Fatalf("wrong committed workspace event: %#v", point)
	}
	if point.Activity != nil {
		t.Fatal("a registry-only snapshot should not read execution activity")
	}
	offscreen, err := app.stateUpdateScoped(ctx, "localhost", before, map[string]bool{}, nil)
	must(err)
	if offscreen.Workspaces != nil || offscreen.Revisions["workspaces"] != point.Revisions["workspaces"] {
		t.Fatal("unsubscribed views should get only the revision")
	}
	reopened, err := openWorkspaces(app)
	must(err)
	if !slices.Equal(reopened.snapshot(), want) {
		t.Fatal("deleted workspace survived registry reload")
	}
}

func TestWorkspaceDeleteRecoveryUsesPersistedRegistry(t *testing.T) {
	const restore = "8e7e5dbd-da9d-41a0-bdfb-97253b525f63"
	const purge = "a86841e1-5873-4dc4-a937-239be5fe59a4"
	app := &App{ctx: t.Context(), configDir: t.TempDir()}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.Chmod(app.configDir, 0700))
	registry := `[{"id":"default","name":""},{"id":"` + restore + `","name":"Restore"}]`
	must(configstore.Write(app.configDir, configstore.Workspaces, []byte(registry)))
	directory := filepath.Join(app.configDir, workspaceDataDirectory)
	for _, id := range []string{restore, purge} {
		staged := filepath.Join(directory, workspaceDeletePrefix+id)
		must(os.MkdirAll(staged, 0700))
		must(os.WriteFile(filepath.Join(staged, "history"), []byte(id), 0600))
	}
	p, err := openWorkspaces(app)
	must(err)
	got, err := os.ReadFile(filepath.Join(p.configDir(restore), "history"))
	must(err)
	if string(got) != restore {
		t.Fatal("registered workspace was not restored intact")
	}
	if _, err := os.Stat(filepath.Join(directory, workspaceDeletePrefix+purge)); !os.IsNotExist(err) {
		t.Fatalf("unregistered deletion not purged: %v", err)
	}
}

func TestWorkspaceIconPersistsAndKeepsNamesIndependent(t *testing.T) {
	app := &App{ctx: t.Context(), configDir: t.TempDir()}
	if err := os.Chmod(app.configDir, 0700); err != nil {
		t.Fatal(err)
	}
	p, err := openWorkspaces(app)
	if err != nil {
		t.Fatal(err)
	}
	app.workspaces = p
	call := func(method, path, body string, want int) workspaceEntry {
		t.Helper()
		w := httptest.NewRecorder()
		p.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(body)))
		if w.Code != want {
			t.Fatalf("%s %s = %d, want %d: %s", method, path, w.Code, want, w.Body)
		}
		var entry workspaceEntry
		if want < 300 {
			if err := json.Unmarshal(w.Body.Bytes(), &entry); err != nil {
				t.Fatal(err)
			}
		}
		return entry
	}
	defaultPath := workspaceRegistry + "/default"
	if got := call(http.MethodGet, defaultPath, "", 200); got != (workspaceEntry{ID: defaultWorkspace}) {
		t.Fatalf("legacy default entry changed: %#v", got)
	}
	call(http.MethodPost, workspaceRegistry, `{"icon":"home"}`, 400)
	created := call(http.MethodPost, workspaceRegistry, `{"name":"Research","icon":"rocket"}`, 201)
	if created.Icon != "rocket" {
		t.Fatalf("creation did not retain its chosen icon: %#v", created)
	}
	path := workspaceRegistry + "/" + created.ID
	before := app.updates.snapshot()
	if got := call(http.MethodPatch, path, `{"icon":"flask"}`, 200); got.Name != "Research" || got.Icon != "flask" {
		t.Fatalf("icon-only patch lost metadata: %#v", got)
	}
	point, err := app.stateUpdateScoped(t.Context(), "localhost", before, map[string]bool{"workspaces": true}, nil)
	if err != nil || len(point.Workspaces) != 2 || point.Workspaces[1].Icon != "flask" {
		t.Fatalf("no committed icon in shared state: %#v, %v", point.Workspaces, err)
	}
	if got := call(http.MethodPatch, legacyWorkspaceRegistry+"/"+created.ID, `{"name":"Experiments"}`, 200); got.Name != "Experiments" || got.Icon != "flask" {
		t.Fatalf("rename clobbered icon: %#v", got)
	}
	for _, body := range []string{`{}`, `{"icon":"https://example.test/a.png"}`, `{"icon":"unknown"}`, `{"icon":42}`} {
		call(http.MethodPatch, path, body, 400)
	}
	call(http.MethodGet, workspaceRegistry+"/missing", "", 404)
	call(http.MethodPatch, defaultPath, `{"icon":"home"}`, 200)
	fresh, err := openWorkspaces(app)
	if err != nil {
		t.Fatal(err)
	}
	if got, ok := fresh.entry(created.ID); !ok || got.Name != "Experiments" || got.Icon != "flask" {
		t.Fatalf("saved workspace metadata changed on reload: %#v", got)
	}
	if got, _ := fresh.entry(defaultWorkspace); got.Icon != "home" || got.Name != "" {
		t.Fatalf("default icon did not persist separately: %#v", got)
	}
	if got := call(http.MethodPatch, path, `{"icon":""}`, 200); got.Name != "Experiments" || got.Icon != "" {
		t.Fatalf("reset did not restore the default glyph: %#v", got)
	}
	if len(p.apps) != 0 {
		t.Fatal("reading or editing an icon opened a workspace runtime")
	}
}
