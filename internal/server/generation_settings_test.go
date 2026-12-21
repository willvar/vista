package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"vista/internal/configstore"
	"vista/internal/modelcatalog"
)

func TestModelSettingsComfyWorkflowCapacity(t *testing.T) {
	const workflowLimit = 128 << 10
	const optionsLimit = 160 << 10
	const requestLimit = 192 << 10
	app := directoryTestApp(t)
	base, err := modelcatalog.Save(app.configDir, modelCatalog{Default: "chat", Models: []configuredModel{
		{Key: "chat", Provider: "openai-chat", ProviderID: "custom", ID: "chat", Authentication: "bearer", APIKey: "fixture-key", BaseURL: "https://chat.example.test/v1"},
		{Key: "comfy", ConnectionID: "comfy-fixture", Provider: "generation", ProviderID: "comfy", BaseURL: "http://127.0.0.1:8188"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	app.baseModels, app.models = base, base
	request := func(method, body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		app.modelSettings(w, httptest.NewRequest(method, "/api/model-config", strings.NewReader(body)))
		return w
	}
	readSettings := func(w *httptest.ResponseRecorder, bindings int) string {
		t.Helper()
		if w.Code != http.StatusOK {
			t.Fatalf("model settings status = %d: %s", w.Code, w.Body)
		}
		var settings struct {
			Default, SettingsRevision string
			Models                    []modelSetting
			Generation                []modelcatalog.GenerationSetting
		}
		if err := json.Unmarshal(w.Body.Bytes(), &settings); err != nil {
			t.Fatal(err)
		}
		if settings.Default != "chat" || settings.SettingsRevision == "" || len(settings.Models) != 2 || len(settings.Generation) != bindings {
			t.Fatalf("unexpected model settings: default=%q revision=%q models=%d bindings=%d", settings.Default, settings.SettingsRevision, len(settings.Models), len(settings.Generation))
		}
		for _, binding := range settings.Generation {
			if !binding.HasWorkflow || !bytes.Contains(binding.Options, []byte(`"promptNode":"6"`)) || bytes.Contains(binding.Options, []byte(`"workflow"`)) {
				t.Fatalf("%s response must expose workflow mappings, not the graph", binding.Kind)
			}
		}
		return settings.SettingsRevision
	}
	workflow := func(output string, size int) string {
		const prefix = `{"6":{"class_type":"CLIPTextEncode","inputs":{"text":"猫 <reference>& `
		suffix := `"}},"9":{"class_type":"` + output + `","inputs":{"filename_prefix":"fixture"}}}`
		return prefix + strings.Repeat("x", size-len(prefix)-len(suffix)) + suffix
	}
	patch := func(revision, kind, graph string) string {
		options := `"promptNode":"6","outputNode":"9"`
		if graph != "" {
			options += `,"randomizeSeed":false,"workflow":` + graph
		} else {
			options += `,"randomizeSeed":true`
		}
		return fmt.Sprintf(`{"revision":%q,"generation":{"kind":%q,"model":"workflow","connection":"comfy-fixture","options":{%s}}}`, revision, kind, options)
	}

	image, video := workflow("SaveImage", workflowLimit), workflow("SaveVideo", workflowLimit)
	revision := readSettings(request(http.MethodGet, ""), 0)
	body := patch(revision, "image", image)
	// The body limit applies even to otherwise valid JSON with trailing whitespace.
	body += strings.Repeat(" ", requestLimit-len(body))
	revision = readSettings(request(http.MethodPatch, body), 1)
	revision = readSettings(request(http.MethodPatch, patch(revision, "video", video)), 2)
	// Editing settings without uploading again must not expand the saved workflow.
	revision = readSettings(request(http.MethodPatch, patch(revision, "image", "")), 2)

	readModels := func() []byte {
		t.Helper()
		data, exists, err := configstore.Read(app.configDir, configstore.Models)
		if err != nil || !exists {
			t.Fatalf("models section: exists=%t err=%v", exists, err)
		}
		return data
	}
	before := readModels()
	body = patch(revision, "image", image)
	baseOptions := fmt.Sprintf(`{"promptNode":"6","outputNode":"9","randomizeSeed":false,"workflow":%s}`, image)
	oversizedOptions := baseOptions[:len(baseOptions)-1] + strings.Repeat(" ", optionsLimit+1-len(baseOptions)) + `}`
	oversizedOptionsPatch := fmt.Sprintf(`{"revision":%q,"generation":{"kind":"image","model":"workflow","connection":"comfy-fixture","options":%s}}`, revision, oversizedOptions)
	for _, tt := range []struct {
		name, body, errorText string
	}{
		{"workflow limit", patch(revision, "image", workflow("SaveImage", workflowLimit+1)), "ComfyUI API workflow exceeds the 128 KiB limit"},
		{"options limit", oversizedOptionsPatch, "invalid generation binding"},
		{"request limit", body + strings.Repeat(" ", requestLimit+1-len(body)), "invalid model settings request"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			w := request(http.MethodPatch, tt.body)
			if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), tt.errorText) {
				t.Fatalf("PATCH status = %d, want %d and %q: %s", w.Code, http.StatusBadRequest, tt.errorText, w.Body)
			}
		})
	}
	if !bytes.Equal(before, readModels()) || readSettings(request(http.MethodGet, ""), 2) != revision {
		t.Fatal("rejected edits changed the saved models section or revision")
	}
	loaded, err := modelcatalog.Load(app.configDir)
	if err != nil {
		t.Fatalf("reload model settings: %v", err)
	}
	if loaded.Default != "chat" || len(loaded.Models) != 4 {
		t.Fatalf("reload lost normal model settings: default=%q model count=%d", loaded.Default, len(loaded.Models))
	}
	want := map[string]string{"image": image, "video": video}
	wantRandomize := map[string]bool{"image": true, "video": false}
	for _, row := range loaded.Models {
		if row.Generation == nil {
			continue
		}
		var options struct {
			Workflow      json.RawMessage `json:"workflow"`
			RandomizeSeed *bool           `json:"randomizeSeed"`
		}
		if err := json.Unmarshal(row.Generation.Options, &options); err != nil {
			t.Fatal(err)
		}
		if len(options.Workflow) != workflowLimit || string(options.Workflow) != want[row.Generation.Kind] {
			t.Errorf("reloaded %s workflow changed: got %d bytes, want the original %d", row.Generation.Kind, len(options.Workflow), workflowLimit)
		}
		if options.RandomizeSeed == nil || *options.RandomizeSeed != wantRandomize[row.Generation.Kind] {
			t.Errorf("reloaded %s randomizeSeed = %v, want %t", row.Generation.Kind, options.RandomizeSeed, wantRandomize[row.Generation.Kind])
		}
		delete(want, row.Generation.Kind)
	}
	if len(want) != 0 {
		t.Fatal("reload lost one or more workflows")
	}
}
