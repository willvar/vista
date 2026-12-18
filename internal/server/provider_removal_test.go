package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"reflect"
	"slices"
	"testing"

	"vista/internal/configstore"
	"vista/internal/model"
	"vista/internal/modelcatalog"
	"vista/internal/provider"
	"vista/internal/store"
)

func TestProviderRemovalResetsSelections(t *testing.T) {
	useExplicitReasoningCatalog(t)
	for _, tc := range []struct {
		name, method string
		status       int
	}{
		{"disable", http.MethodPatch, http.StatusOK},
		{"delete", http.MethodDelete, http.StatusNoContent},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			a := directoryTestApp(t) // No background discovery or execution.
			dbPath := filepath.Join(t.TempDir(), "sessions.db")
			db, err := store.Open(dbPath)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = db.Close() })
			a.store = db
			primary := configuredModel{Key: "primary", ConnectionID: "primary-account", Name: "Primary", ID: "gpt-6-luna",
				Provider: "openai-responses", ProviderID: "custom", BaseURL: "https://gateway.example.test/v1",
				Authentication: "bearer", APIKey: "primary-fixture-key", Headers: map[string]string{"X-Account": "primary-fixture-header"}}
			backup := primary
			backup.Key, backup.ConnectionID, backup.Name, backup.ID = "backup-anchor", "backup-account", "Backup", ""
			backup.APIKey, backup.Headers = "backup-fixture-key", map[string]string{"X-Account": "backup-fixture-header"}
			raw := modelCatalog{Default: primary.Key, Models: []configuredModel{primary, backup}}
			for _, binding := range []modelcatalog.GenerationEdit{
				{Kind: model.ImageOutput, Adapter: "openai", Model: "fixture-image", Connection: primary.ConnectionID},
				{Kind: model.VideoOutput, Adapter: "xai", Model: "fixture-video", Connection: backup.ConnectionID},
			} {
				raw, err = raw.EditGeneration(binding)
				if err != nil {
					t.Fatal(err)
				}
			}
			a.baseModels, err = modelcatalog.Save(a.configDir, raw)
			if err != nil {
				t.Fatal(err)
			}
			a.rebuildModelsLocked()

			request := func(method, path string, body map[string]any, status int) *httptest.ResponseRecorder {
				t.Helper()
				var payload []byte
				if body != nil {
					payload, err = json.Marshal(body)
					if err != nil {
						t.Fatal(err)
					}
				}
				w := httptest.NewRecorder()
				a.handler().ServeHTTP(w, httptest.NewRequest(method, path, bytes.NewReader(payload)).WithContext(ctx))
				if w.Code != status {
					t.Fatalf("%s %s: got %d, want %d: %s", method, path, w.Code, status, w.Body)
				}
				return w
			}
			getSession := func(id string) store.Session {
				t.Helper()
				session, err := db.Get(ctx, id)
				if err != nil {
					t.Fatal(err)
				}
				return session
			}
			const (
				openID        = "00000000-0000-4000-8000-000000000001"
				archivedID    = "00000000-0000-4000-8000-000000000002"
				independentID = "00000000-0000-4000-8000-000000000003"
			)
			choose := func(id, key string) {
				t.Helper()
				if _, err := db.Create(ctx, id, id); err != nil {
					t.Fatal(err)
				}
				request(http.MethodPatch, "/api/sessions/"+id+"/selection", map[string]any{"modelOverrideKey": key}, http.StatusOK)
			}
			choose(openID, primary.Key)
			choose(archivedID, primary.Key)
			if err := db.SetOpen(ctx, archivedID, false); err != nil {
				t.Fatal(err)
			}
			if _, _, err := db.BeginRun(ctx, openID, "run", "prompt", "earlier input", primary.Key); err != nil {
				t.Fatal(err)
			}
			if _, err := db.FinishRun(ctx, openID, "run", "reply", "succeeded", "earlier reply"); err != nil {
				t.Fatal(err)
			}
			if _, _, err := db.BeginRun(ctx, openID, "current-run", "current-prompt", "current input", primary.Key); err != nil {
				t.Fatal(err)
			}
			queued, _, err := db.QueueInput(ctx, openID, "queued", "later input", primary.Key, "high")
			if err != nil {
				t.Fatal(err)
			}
			beforeOpen, beforeArchived := getSession(openID), getSession(archivedID)
			if beforeOpen.ModelKey != primary.Key || beforeOpen.ModelOverrideKey != primary.Key || beforeArchived.ModelOverrideKey != primary.Key || beforeArchived.Open {
				t.Fatalf("invalid fixture: open=%+v archived=%+v", beforeOpen, beforeArchived)
			}

			const providerPath = "/api/provider-config"
			impactPath := providerPath + "/impact?key=" + url.QueryEscape(primary.Key)
			mutate := func(revision, replacement string, clears bool, status int) *httptest.ResponseRecorder {
				t.Helper()
				body := map[string]any{"key": primary.Key, "revision": revision, "expectedReplacement": replacement, "expectedClearsDefault": clears}
				if tc.method == http.MethodPatch {
					body["disabled"] = true
				}
				return request(tc.method, providerPath, body, status)
			}
			settingsBytes := func() []byte {
				t.Helper()
				data, exists, err := configstore.Read(a.configDir, configstore.Models)
				if err != nil || !exists {
					t.Fatalf("read saved settings: exists=%t, err=%v", exists, err)
				}
				return data
			}
			assertQueueUnchanged := func() {
				t.Helper()
				input, err := db.NextQueuedInput(ctx, openID)
				if err != nil || input == nil || *input != queued {
					t.Fatalf("queue changed: %+v, err=%v; want %+v", input, err, queued)
				}
			}
			beforeSettings := settingsBytes()
			assertNoWrites := func(before stateCheckpoint) {
				t.Helper()
				if !bytes.Equal(settingsBytes(), beforeSettings) || !maps.Equal(a.updates.snapshot().Revisions, before.Revisions) ||
					!reflect.DeepEqual(getSession(openID), beforeOpen) || !reflect.DeepEqual(getSession(archivedID), beforeArchived) {
					t.Fatal("preview or rejected removal changed settings, selections, or published revisions")
				}
				assertQueueUnchanged()
			}

			before := a.updates.snapshot()
			revision := assertProviderRemovalImpact(t, request(http.MethodGet, impactPath, nil, http.StatusOK), true, nil)
			assertProviderSettingsError(t, mutate(revision, "", false, http.StatusConflict), http.StatusConflict, "settings_conflict")
			assertNoWrites(before)

			// Discovery alone makes the other account viable. Neither the model
			// choice nor the default was persisted by the preview.
			source, ok := customSourceFor(a.baseModels.Models[1])
			if !ok {
				t.Fatal("missing backup discovery source")
			}
			a.customInventories = map[string][]modelcatalog.InventoryModel{source.identity(): {{ID: primary.ID}}}
			a.rebuildModelsLocked()
			live := a.modelsSnapshot()
			i := slices.IndexFunc(live.Models, func(row configuredModel) bool { return row.ConnectionID == backup.ConnectionID && row.Available() })
			if i < 0 || live.Models[i].Key == backup.Key {
				t.Fatal("backup is not discovery-only")
			}
			backupKey := live.Models[i].Key
			choose(independentID, backupKey)
			independent := getSession(independentID)
			before = a.updates.snapshot()
			previewRevision := assertProviderRemovalImpact(t, request(http.MethodGet, impactPath, nil, http.StatusOK), false,
				map[string]string{"key": backupKey, "id": primary.ID, "name": backup.Name, "modelName": "GPT-6 Luna"})
			if previewRevision != revision {
				t.Fatal("inventory refresh changed the settings revision")
			}
			assertProviderSettingsError(t, mutate(previewRevision, primary.Key, false, http.StatusConflict), http.StatusConflict, "settings_conflict")
			assertNoWrites(before)
			mutate(previewRevision, backupKey, false, tc.status)

			assertReset := func(archivedOpen bool) {
				t.Helper()
				for _, old := range []store.Session{beforeOpen, beforeArchived} {
					s := getSession(old.ID)
					if s.Open != (old.Open || archivedOpen) || s.ModelOverrideKey != "" || s.ManualModelKey != "" ||
						s.ModelOverrideRevision != old.ModelOverrideRevision+1 || s.ModelKey != old.ModelKey {
						t.Fatalf("selection not cleared independently of history: got %+v; was %+v", s, old)
					}
				}
				if !reflect.DeepEqual(getSession(independentID), independent) {
					t.Fatal("removing one account changed the other account's selection")
				}
				assertQueueUnchanged()
				c := a.modelsSnapshot()
				bindings := c.GenerationSettings()
				if c.Default != backupKey || len(bindings) != 1 || bindings[0].Kind != model.VideoOutput || bindings[0].Connection != backup.ConnectionID {
					t.Fatalf("wrong default or dedicated media bindings: default=%q bindings=%+v", c.Default, bindings)
				}
			}
			assertReset(false)
			if point := a.updates.snapshot(); point.Revisions["sessions"] <= before.Revisions["sessions"] || point.Revisions["models"] <= before.Revisions["models"] {
				t.Fatal("accepted reset did not publish new session and model revisions")
			}

			// Reload without discovery to prove the replacement was made durable.
			configDir := a.configDir
			loaded, err := modelcatalog.Load(configDir)
			if err != nil {
				t.Fatal(err)
			}
			if err := db.Close(); err != nil {
				t.Fatal(err)
			}
			reopened, err := store.Open(dbPath)
			if err != nil {
				t.Fatal(err)
			}
			db = reopened
			a = &App{configDir: configDir, store: db, baseModels: loaded}
			a.rebuildModelsLocked()
			assertReset(false)
			if _, key, err := a.modelsSnapshot().Resolve(backupKey); err != nil || key != backupKey {
				t.Fatalf("persisted fallback cannot be resolved: key=%q err=%v", key, err)
			}
			if err := db.SetOpen(ctx, archivedID, true); err != nil {
				t.Fatal(err)
			}
			if tc.method == http.MethodPatch {
				if _, _, err := a.modelsSnapshot().ResolveEnabled(primary.Key); err == nil {
					t.Fatal("disabled model was available after reload")
				}
				request(http.MethodPatch, providerPath, map[string]any{"key": primary.Key, "disabled": false,
					"revision": a.modelSettingsVersion(a.modelRevision)}, http.StatusOK)
				if _, _, err := a.modelsSnapshot().ResolveEnabled(primary.Key); err != nil {
					t.Fatalf("re-enabled model is unavailable: %v", err)
				}
			} else if slices.ContainsFunc(loaded.Models, func(row configuredModel) bool { return row.ConnectionID == primary.ConnectionID }) {
				t.Fatal("deleted connection survived reload")
			}
			assertReset(true)
		})
	}
}

func assertProviderRemovalImpact(t *testing.T, w *httptest.ResponseRecorder, clears bool, replacement map[string]string) string {
	t.Helper()
	var impact struct {
		SettingsRevision string          `json:"settingsRevision"`
		Replacement      json.RawMessage `json:"replacement"`
		Purposes         []string        `json:"purposes"`
		ClearsDefault    *bool           `json:"clearsDefault"`
	}
	decoder := json.NewDecoder(w.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&impact); err != nil || w.Header().Get("Cache-Control") != "no-store" || impact.SettingsRevision == "" ||
		impact.ClearsDefault == nil || *impact.ClearsDefault != clears || !slices.Equal(impact.Purposes, []string{model.ImageOutput}) {
		t.Fatalf("unexpected impact: %+v, err=%v", impact, err)
	}
	if replacement == nil {
		if len(impact.Replacement) != 0 {
			t.Fatalf("unexpected replacement: %s", impact.Replacement)
		}
	} else {
		var actual map[string]string
		if err := json.Unmarshal(impact.Replacement, &actual); err != nil || !maps.Equal(actual, replacement) {
			t.Fatalf("replacement must contain only the expected labels: got %s, want %v, err=%v", impact.Replacement, replacement, err)
		}
	}
	return impact.SettingsRevision
}

func assertProviderSettingsError(t *testing.T, w *httptest.ResponseRecorder, status int, code string) {
	t.Helper()
	var detail struct {
		Code string `json:"code"`
	}
	if w.Code != status || json.Unmarshal(w.Body.Bytes(), &detail) != nil || detail.Code != code {
		t.Fatalf("expected HTTP %d code %q, got %d: %s", status, code, w.Code, w.Body)
	}
}

func TestLastUsableProviderCanBeDisabledOrRemoved(t *testing.T) {
	useExplicitReasoningCatalog(t)
	for _, method := range []string{http.MethodPatch, http.MethodDelete} {
		t.Run(method, func(t *testing.T) {
			ctx := t.Context()
			a := directoryTestApp(t)
			db, err := store.Open(filepath.Join(t.TempDir(), "sessions.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			a.store = db
			chat := configuredModel{Key: "chat", ConnectionID: "chat-account", Name: "Chat", ID: "gpt-6-luna",
				Provider: "openai-responses", ProviderID: "custom", BaseURL: "https://gateway.example.test/v1",
				Authentication: "bearer", APIKey: "chat-fixture-key"}
			hidden := chat
			hidden.Key, hidden.ConnectionID, hidden.Name, hidden.ID = "hidden", "hidden-account", "Hidden", "not-in-catalog"
			a.baseModels, err = modelcatalog.Save(a.configDir, modelCatalog{Default: chat.Key, Models: []configuredModel{hidden, chat}})
			if err != nil {
				t.Fatal(err)
			}
			a.rebuildModelsLocked()
			if _, err := db.Create(ctx, "chat", "Trial"); err != nil {
				t.Fatal(err)
			}
			call := func(method, path string, body map[string]any, status int) *httptest.ResponseRecorder {
				t.Helper()
				data, _ := json.Marshal(body)
				w := httptest.NewRecorder()
				a.handler().ServeHTTP(w, httptest.NewRequest(method, path, bytes.NewReader(data)).WithContext(ctx))
				if w.Code != status {
					t.Fatalf("%s %s: got %d, want %d: %s", method, path, w.Code, status, w.Body)
				}
				return w
			}
			const path = "/api/provider-config"
			var impact providerRemovalImpact
			if err := json.Unmarshal(call(http.MethodGet, path+"/impact?key=chat", nil, 200).Body.Bytes(), &impact); err != nil || !impact.ClearsDefault || impact.Replacement != nil {
				t.Fatalf("unexpected impact: %+v (%v)", impact, err)
			}
			body := map[string]any{"key": chat.Key, "revision": impact.SettingsRevision, "expectedReplacement": "", "expectedClearsDefault": true}
			status := http.StatusNoContent
			if method == http.MethodPatch {
				body["disabled"], status = true, http.StatusOK
			}
			call(method, path, body, status)

			saved, exists, err := modelcatalog.Read(a.configDir)
			if err != nil || !exists || saved.Default != "" || len(saved.Models) == 0 || saved.Models[0].Key != hidden.Key {
				t.Fatalf("last model removal must clear the default but keep the other connection: %v", err)
			}
			if method == http.MethodPatch && (len(saved.Models) != 2 || !saved.Models[1].Disabled) {
				t.Fatal("disabling must keep the saved connection")
			}
			if method == http.MethodDelete && len(saved.Models) != 1 {
				t.Fatal("removed connection survived")
			}
			if s, err := a.publicModelsSnapshot(ctx); err != nil || s.ConversationDefault != "" {
				t.Fatalf("an unavailable model became the conversation default: %+v (%v)", s, err)
			}
			if _, _, err := a.resolveSelection(ctx, "chat", selectionInput{}); err == nil {
				t.Fatal("conversation started without a usable model")
			}

			if method == http.MethodPatch {
				call(http.MethodPatch, path, map[string]any{"key": chat.Key, "revision": a.modelSettingsVersion(a.modelRevision), "disabled": false}, 200)
				if s, err := a.publicModelsSnapshot(ctx); err != nil || s.ConversationDefault != chat.Key {
					t.Fatalf("the first selectable model did not become the implicit default: %+v (%v)", s, err)
				}
				if _, key, err := a.resolveSelection(ctx, "chat", selectionInput{}); err != nil || key != chat.Key {
					t.Fatalf("conversation did not resume with the first selectable model: key=%q (%v)", key, err)
				}
			}
		})
	}
}

func TestDisableProviderSucceedsAtSavedEntryLimit(t *testing.T) {
	fillDisabled := func(count int) []configuredModel {
		rows := make([]configuredModel, 0, count)
		for i := 0; i < count; i++ {
			rows = append(rows, configuredModel{
				Key:            fmt.Sprintf("disabled-%03d", i),
				ConnectionID:   fmt.Sprintf("disabled-conn-%03d", i),
				Name:           fmt.Sprintf("Disabled %03d", i),
				Provider:       "openai-chat",
				ProviderID:     "custom",
				BaseURL:        fmt.Sprintf("https://disabled-%03d.example.test/v1", i),
				Authentication: "bearer",
				APIKey:         "disabled-fixture-key",
				ID:             "not-in-catalog",
				Disabled:       true,
			})
		}
		return rows
	}

	t.Run("catalog replacement swaps default pin at entry limit", func(t *testing.T) {
		ctx := t.Context()
		a := directoryTestApp(t)
		googleIDs := provider.CurrentModelCatalog().TextModelIDs("google")
		openaiIDs := provider.CurrentModelCatalog().TextModelIDs("openai")
		if len(googleIDs) == 0 || len(openaiIDs) == 0 {
			t.Fatalf("embedded catalog missing google/openai models: google=%d openai=%d", len(googleIDs), len(openaiIDs))
		}
		primaryConn := configuredModel{
			Key:          "primary-conn",
			ConnectionID: "primary-conn-id",
			Name:         "Primary OpenAI",
			Provider:     "catalog",
			ProviderID:   "openai",
			APIKey:       "primary-fixture-key",
		}
		googleConn := configuredModel{
			Key:          "google-conn",
			ConnectionID: "google-conn-id",
			Name:         "Google Gemini",
			Provider:     "catalog",
			ProviderID:   "google",
			APIKey:       "google-fixture-key",
		}
		// 125 disabled rows + primary anchor + google anchor = 127; selecting a discovered
		// primary default brings saved entries to MaxSavedModelEntries (128).
		models := append([]configuredModel{primaryConn, googleConn}, fillDisabled(modelcatalog.MaxSavedModelEntries-3)...)
		var err error
		a.baseModels, err = modelcatalog.Save(a.configDir, modelCatalog{Models: models})
		if err != nil {
			t.Fatal(err)
		}
		a.rebuildModelsLocked()
		var primaryDiscovered string
		for _, m := range a.modelsSnapshot().Models {
			if m.ConnectionID == primaryConn.ConnectionID && m.Available() {
				primaryDiscovered = m.Key
				break
			}
		}
		if primaryDiscovered == "" {
			t.Fatal("missing catalog-expanded model for primary")
		}
		if err := a.selectDefaultModel(ctx, primaryDiscovered); err != nil {
			t.Fatalf("select primary default: %v", err)
		}
		beforeDisable, _, err := modelcatalog.Read(a.configDir)
		if err != nil || modelcatalog.SavedEntryCount(beforeDisable) != modelcatalog.MaxSavedModelEntries {
			t.Fatalf("expected %d saved entries before disable, got %d (err=%v)", modelcatalog.MaxSavedModelEntries, modelcatalog.SavedEntryCount(beforeDisable), err)
		}

		w := httptest.NewRecorder()
		a.handler().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/provider-config/impact?key=primary-conn", nil).WithContext(ctx))
		if w.Code != http.StatusOK {
			t.Fatalf("impact status %d: %s", w.Code, w.Body)
		}
		var impact providerRemovalImpact
		if err := json.Unmarshal(w.Body.Bytes(), &impact); err != nil || impact.ClearsDefault || impact.Replacement == nil {
			t.Fatalf("unexpected impact: %+v (%v)", impact, err)
		}

		body, _ := json.Marshal(map[string]any{
			"key":                   primaryConn.Key,
			"disabled":              true,
			"revision":              impact.SettingsRevision,
			"expectedReplacement":   impact.Replacement.Key,
			"expectedClearsDefault": false,
		})
		w = httptest.NewRecorder()
		a.handler().ServeHTTP(w, httptest.NewRequest(http.MethodPatch, "/api/provider-config", bytes.NewReader(body)).WithContext(ctx))
		if w.Code != http.StatusOK {
			t.Fatalf("disabling primary at entry limit failed: status=%d body=%s", w.Code, w.Body)
		}

		saved, exists, err := modelcatalog.Read(a.configDir)
		if err != nil || !exists {
			t.Fatalf("read saved config: exists=%t err=%v", exists, err)
		}
		if modelcatalog.SavedEntryCount(saved) != modelcatalog.MaxSavedModelEntries {
			t.Fatalf("saved entry count grew: got %d, want %d", modelcatalog.SavedEntryCount(saved), modelcatalog.MaxSavedModelEntries)
		}
		if saved.Default != impact.Replacement.Key {
			t.Fatalf("replacement default was not durably persisted: got %q, want %q", saved.Default, impact.Replacement.Key)
		}
		if !saved.Models[0].Disabled || saved.Models[1].Key != googleConn.Key || !saved.Models[1].ConnectionOnly() {
			t.Fatalf("anchor rows unexpectedly altered: primary=%+v google=%+v", saved.Models[0], saved.Models[1])
		}
		reloaded, err := modelcatalog.Load(a.configDir)
		if err != nil {
			t.Fatal(err)
		}
		if _, key, err := reloaded.Resolve(""); err != nil || key != impact.Replacement.Key {
			t.Fatalf("reloaded default failed: key=%q want=%q err=%v", key, impact.Replacement.Key, err)
		}
	})

	t.Run("overflowing legacy replacement falls back to implicit default", func(t *testing.T) {
		useExplicitReasoningCatalog(t)
		ctx := t.Context()
		a := directoryTestApp(t)
		primary := configuredModel{
			Key:            "primary",
			ConnectionID:   "primary-conn",
			Name:           "Primary",
			Provider:       "openai-responses",
			ProviderID:     "custom",
			BaseURL:        "https://primary.example.test/v1",
			Authentication: "bearer",
			APIKey:         "primary-fixture-key",
			ID:             "gpt-6-luna",
		}
		legacy := configuredModel{
			Key:            "legacy-explicit",
			ConnectionID:   "legacy-conn",
			Name:           "Legacy Gateway",
			Provider:       "openai-responses",
			ProviderID:     "custom",
			BaseURL:        "https://legacy.example.test/v1",
			Authentication: "bearer",
			APIKey:         "legacy-fixture-key",
			ID:             "not-in-catalog",
		}
		models := append([]configuredModel{primary, legacy}, fillDisabled(modelcatalog.MaxSavedModelEntries-2)...)
		var err error
		a.baseModels, err = modelcatalog.Save(a.configDir, modelCatalog{Default: primary.Key, Models: models})
		if err != nil {
			t.Fatal(err)
		}
		source, ok := customSourceFor(a.baseModels.Models[1])
		if !ok {
			t.Fatal("missing legacy discovery source")
		}
		a.customInventories = map[string][]modelcatalog.InventoryModel{source.identity(): {{ID: "gpt-6-luna"}}}
		a.rebuildModelsLocked()

		w := httptest.NewRecorder()
		a.handler().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/provider-config/impact?key=primary", nil).WithContext(ctx))
		if w.Code != http.StatusOK {
			t.Fatalf("impact status %d: %s", w.Code, w.Body)
		}
		var impact providerRemovalImpact
		if err := json.Unmarshal(w.Body.Bytes(), &impact); err != nil || impact.ClearsDefault || impact.Replacement == nil || impact.Replacement.ID != "gpt-6-luna" {
			t.Fatalf("unexpected impact: %+v (%v)", impact, err)
		}

		body, _ := json.Marshal(map[string]any{
			"key":                   primary.Key,
			"disabled":              true,
			"revision":              impact.SettingsRevision,
			"expectedReplacement":   impact.Replacement.Key,
			"expectedClearsDefault": false,
		})
		w = httptest.NewRecorder()
		a.handler().ServeHTTP(w, httptest.NewRequest(http.MethodPatch, "/api/provider-config", bytes.NewReader(body)).WithContext(ctx))
		if w.Code != http.StatusOK {
			t.Fatalf("disabling primary with overflowing legacy replacement failed: status=%d body=%s", w.Code, w.Body)
		}

		saved, exists, err := modelcatalog.Read(a.configDir)
		if err != nil || !exists {
			t.Fatalf("read saved config: exists=%t err=%v", exists, err)
		}
		if modelcatalog.SavedEntryCount(saved) != modelcatalog.MaxSavedModelEntries || !saved.Models[0].Disabled || saved.Default != "" {
			t.Fatalf("unexpected saved state after overflow fallback: count=%d disabled=%t default=%q", modelcatalog.SavedEntryCount(saved), saved.Models[0].Disabled, saved.Default)
		}
		if live := a.modelsSnapshot(); live.Default != impact.Replacement.Key {
			t.Fatalf("implicit default did not fall back to discovered replacement: got %q, want %q", live.Default, impact.Replacement.Key)
		}
	})
}
