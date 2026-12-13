package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"vista/internal/modelcatalog"

	"vista/internal/store"
)

func selectionApp(t *testing.T) *App {
	t.Helper()
	useExplicitReasoningCatalog(t)
	stateDir := t.TempDir()
	s, err := store.Open(filepath.Join(stateDir, "selection.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return &App{ctx: t.Context(), dir: stateDir, store: s, models: modelCatalog{Default: "manual-luna", Models: []configuredModel{{Key: "manual-luna", ID: "gpt-6-luna", Provider: "openai-responses", ProviderID: "openai", BaseURL: "https://models.example/v1", Context: 128000}}}}
}

func TestModelSelectionPreferencesAPI(t *testing.T) {
	a := selectionApp(t)
	call := func(method, body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		a.preferences(w, httptest.NewRequest(method, "/api/preferences", strings.NewReader(body)))
		return w
	}
	initial := call(http.MethodGet, "")
	if initial.Code != 200 {
		t.Fatal(initial.Body.String())
	}
	var prefs store.Preferences
	if err := json.Unmarshal(initial.Body.Bytes(), &prefs); err != nil {
		t.Fatal(err)
	}
	if prefs.UserID == "" {
		t.Fatalf("bad initial preferences: %+v", prefs)
	}
	if w := call(http.MethodPatch, `{"manualModelKey":"manual-luna","reasoningByModelId":{"gpt-6-luna":"low"}}`); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	if w := call(http.MethodPatch, `{"reasoningByModelId":{"other-id":"high"}}`); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	current := call(http.MethodGet, "")
	if err := json.Unmarshal(current.Body.Bytes(), &prefs); err != nil {
		t.Fatal(err)
	}
	if prefs.ManualModelKey != "manual-luna" || prefs.ReasoningByModelID["gpt-6-luna"] != "low" {
		t.Fatalf("preferences overwritten: %+v", prefs)
	}
	for _, body := range []string{`{"lastMode":"other"}`, `{"lastTier":"slow"}`, `{"unknown":true}`, `{"followUpBehavior":"now"}`, `{} {}`} {
		if w := call(http.MethodPatch, body); w.Code != 400 {
			t.Fatalf("invalid preference accepted: %s", body)
		}
	}
}

func TestModelSelectionNewSessionFollowsRememberedDefault(t *testing.T) {
	a := selectionApp(t)
	ctx := context.Background()
	key := "manual-luna"
	if _, err := a.store.PatchPreferences(ctx, store.PreferencesPatch{ManualModelKey: &key, ReasoningByModelID: map[string]string{"gpt-6-luna": "low"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := a.store.Create(ctx, "session", "new"); err != nil {
		t.Fatal(err)
	}
	session, err := a.initializeSessionSelection(ctx, "session")
	if err != nil {
		t.Fatal(err)
	}
	if session.ManualModelKey != key || session.ManualReasoningEffort != "" {
		t.Fatalf("new session lost user memory: %+v", session)
	}
	if model, _, err := a.resolveSelection(ctx, "session", selectionInput{}); err != nil || model.ReasoningEffort != "low" {
		t.Fatalf("legacy default not used: %q %v", model.ReasoningEffort, err)
	}
	w := httptest.NewRecorder()
	a.sessionSelection(w, httptest.NewRequest(http.MethodPatch, "/api/sessions/session/selection", strings.NewReader(`{"manualReasoningEffort":"high"}`)), "session")
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	prefs, _ := a.store.Preferences(ctx)
	if prefs.ManualModelKey != key || prefs.ReasoningByModelID["gpt-6-luna"] != "low" {
		t.Fatal("opening or changing a session implicitly overwrote user preferences")
	}
}

func TestModelSelectionRestoresDefaultModelAndValidEffort(t *testing.T) {
	a := selectionApp(t)
	ctx := context.Background()
	oldKey := "removed-connection"
	if _, err := a.store.PatchPreferences(ctx, store.PreferencesPatch{ManualModelKey: &oldKey, ReasoningByModelID: map[string]string{"gpt-6-luna": "removed-effort"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := a.store.Create(ctx, "session", "new"); err != nil {
		t.Fatal(err)
	}
	firstEffort := modelcatalog.ReasoningOptionsFor("openai", "gpt-6-luna")[0]
	session, err := a.initializeSessionSelection(ctx, "session")
	if err != nil {
		t.Fatal(err)
	}
	if session.ManualModelKey != a.models.Default || session.ManualReasoningEffort != "" {
		t.Fatalf("stale preferences did not fall back: %+v", session)
	}
	// Saved session state can outlive a change in supported effort options.
	invalid := "removed-effort"
	if _, err := a.store.PatchSessionSelection(ctx, "session", store.SessionSelectionPatch{ManualReasoningEffort: &invalid}); err != nil {
		t.Fatal(err)
	}
	model, key, err := a.resolveSelection(ctx, "session", selectionInput{})
	if err != nil {
		t.Fatal(err)
	}
	if key != a.models.Default || model.ReasoningEffort != firstEffort {
		t.Fatalf("restored session effort did not fall back: key=%s effort=%s", key, model.ReasoningEffort)
	}
	if _, _, err := a.resolveSelection(ctx, "session", selectionInput{ReasoningEffort: &invalid}); err == nil {
		t.Fatal("explicit invalid effort was silently accepted")
	}
}

func TestConversationModelOverrideIsScopedAndPreservesActiveAndQueuedWork(t *testing.T) {
	a := selectionApp(t)
	ctx := t.Context()
	a.models.Models = append(a.models.Models,
		configuredModel{Key: "second", ID: "gpt-6-astra", Provider: "openai-chat", ProviderID: "openai", BaseURL: "https://models.example/v1"},
		configuredModel{Key: "disabled", ID: "gpt-6-astra", Provider: "openai-chat", ProviderID: "openai", Disabled: true})
	for _, id := range []string{"one", "two"} {
		if _, err := a.store.Create(ctx, id, id); err != nil {
			t.Fatal(err)
		}
	}
	patch := func(id, body string, status int) store.Session {
		t.Helper()
		w := httptest.NewRecorder()
		a.sessionSelection(w, httptest.NewRequest(http.MethodPatch, "/", strings.NewReader(body)), id)
		if w.Code != status {
			t.Fatalf("%s = %d: %s", body, w.Code, w.Body.String())
		}
		var session store.Session
		if status == http.StatusOK {
			if err := json.Unmarshal(w.Body.Bytes(), &session); err != nil {
				t.Fatal(err)
			}
		}
		return session
	}
	for _, key := range []string{"missing", "disabled"} {
		patch("one", `{"modelOverrideKey":"`+key+`"}`, http.StatusBadRequest)
	}
	if _, _, err := a.store.BeginRun(ctx, "one", "before", "first", "start", "manual-luna"); err != nil {
		t.Fatal(err)
	}
	chosen := patch("one", `{"modelOverrideKey":"second"}`, http.StatusOK)
	if chosen.ModelOverrideKey != "second" || chosen.ModelOverrideRevision != 1 || chosen.ModelKey != "manual-luna" || chosen.ManualModelKey != "second" {
		t.Fatalf("override changed the active run or failed to save: %+v", chosen)
	}
	if _, _, err := a.store.QueueInput(ctx, "one", "queued", "later", "second"); err != nil {
		t.Fatal(err)
	}
	patch("one", `{"modelOverrideKey":""}`, http.StatusConflict)
	point, err := a.store.Checkpoint(ctx, "one")
	if err != nil || point.Session.ModelOverrideKey != "second" || point.Session.ModelOverrideRevision != 1 || !point.Session.Executing {
		t.Fatalf("checkpoint changed after conflict: %+v %v", point, err)
	}
	untouched, err := a.store.Get(ctx, "two")
	if err != nil || untouched.ModelOverrideKey != "" || untouched.ModelOverrideRevision != 0 || a.models.Default != "manual-luna" {
		t.Fatalf("override affected outside its session: %+v %v", untouched, err)
	}
	patch("two", `{"modelOverrideKey":"second"}`, http.StatusOK)
	cleared := patch("two", `{"modelOverrideKey":""}`, http.StatusOK)
	if cleared.ModelOverrideKey != "" || cleared.ModelOverrideRevision != 2 || cleared.ManualModelKey != "manual-luna" {
		t.Fatalf("did not restore follow-default: %+v", cleared)
	}
}

func TestReasoningDefaultsFollowByConnectionUntilOverridden(t *testing.T) {
	a := selectionApp(t)
	ctx := t.Context()
	other := a.models.Models[0]
	other.Key, other.ProviderID = "second", "custom"
	a.models.Models = append(a.models.Models, other)
	if _, err := a.store.Create(ctx, "chat", "new"); err != nil {
		t.Fatal(err)
	}
	patch := func(body string, status int) {
		t.Helper()
		w := httptest.NewRecorder()
		a.preferences(w, httptest.NewRequest(http.MethodPatch, "/api/preferences", strings.NewReader(body)))
		if w.Code != status {
			t.Fatalf("%s: %d %s", body, w.Code, w.Body.String())
		}
	}
	resolve := func(key string, override *string, want, saved string) {
		t.Helper()
		model, _, err := a.resolveSelection(ctx, "chat", selectionInput{ModelKey: key, ReasoningEffort: override})
		if err != nil || model.ReasoningChoice != want {
			t.Fatalf("%s resolved %q, want %q: %v", key, model.ReasoningChoice, want, err)
		}
		item, err := a.store.Get(ctx, "chat")
		if err != nil || item.ManualReasoningEffort != saved {
			t.Fatalf("%s saved %q, want %q: %v", key, item.ManualReasoningEffort, saved, err)
		}
	}
	before := a.updates.snapshot()
	patch(`{"reasoningByModelKey":{"second":"low","manual-luna":"high"}}`, 200)
	point, err := a.stateUpdate(ctx, "localhost", before)
	if err != nil || point.Models == nil || point.Sessions != nil || len(point.Models.Models) != 2 || point.Models.Models[0].DefaultReasoningEffort != "high" || point.Models.Models[1].DefaultReasoningEffort != "low" {
		t.Fatalf("missing connection-specific defaults: %+v %v", point.Models, err)
	}
	patch(`{"reasoningByModelKey":{"missing":"low"}}`, 400)
	patch(`{"reasoningByModelKey":{"manual-luna":"low","second":"invalid"}}`, 400)
	resolve("manual-luna", nil, "high", "")
	resolve("second", nil, "low", "")
	patch(`{"reasoningByModelKey":{"second":"high"}}`, 200)
	resolve("second", nil, "high", "")
	resolve("second", new("default"), "default", "default")
	patch(`{"reasoningByModelKey":{"second":"low"}}`, 200)
	resolve("second", nil, "default", "default")
	resolve("second", new(""), "low", "")
	resolve("second", new("high"), "high", "high")
	resolve("manual-luna", nil, "high", "")
	resolve("second", nil, "low", "")
}
