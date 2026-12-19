package modelcatalog

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"vista/internal/configstore"
	"vista/internal/model"
)

func TestSpecializedModelsShareSavedConnection(t *testing.T) {
	const ref = "test-gateway-account"
	source := Configured{Key: "old-chat-anchor", ConnectionID: ref, Provider: "openai-responses", ProviderID: "custom", ID: "chat", BaseURL: "https://example.test/gateway", APIKey: "fixture-key", Authentication: "x-api-key", ProxyID: "saved-proxy", Headers: map[string]string{"X-Fixture-Account": "account-a"}}
	catalog := Catalog{Default: source.Key, Models: []Configured{source}}
	if _, err := catalog.EditGeneration(GenerationEdit{Kind: model.DecisionOutput, Model: "judge-test", Connection: ref}); err == nil {
		t.Fatal("an ambiguous custom connection must use the adapter resolved by model discovery")
	}
	for _, edit := range []GenerationEdit{
		{Kind: model.ImageOutput, Adapter: "openai", Model: "image-test", Connection: ref},
		{Kind: model.VideoOutput, Adapter: "xai", Model: "video-test", Connection: ref},
		{Kind: model.DecisionOutput, Adapter: "openrouter", Model: "judge-test", Connection: ref},
	} {
		var err error
		catalog, err = catalog.EditGeneration(edit)
		if err != nil {
			t.Fatal(err)
		}
	}
	if len(catalog.Models) != 4 || len(catalog.Public()) != 1 {
		t.Fatalf("unexpected specialized/chat count")
	}
	catalog.Models[0].Key = "new-chat-anchor"
	for _, row := range catalog.Models[1:] {
		if row.APIKey != "" || row.BaseURL != "" || row.ProxyID != "" || row.Generation.Connection != ref {
			t.Fatal("binding copied configuration instead of referencing its account")
		}
		target := catalog.GenerationTarget(row)
		if target.Error != "" || target.Connection == nil || target.Connection.APIKey != source.APIKey || target.Connection.ProxyID != source.ProxyID || target.Connection.BaseURL != source.BaseURL || target.Connection.Authentication != source.Authentication {
			t.Fatal("chat anchor change disconnected the saved account or changed its configuration")
		}
	}
	if _, err := catalog.EditGeneration(GenerationEdit{Kind: model.ImageOutput, Adapter: "google", Model: "image-test", Connection: ref}); err == nil {
		t.Fatal("accepted incompatible format")
	}
	catalog.Models[0].Disabled = true
	for _, row := range catalog.Models[1:] {
		if target := catalog.GenerationTarget(row); target.Error == "" || target.Connection != nil {
			t.Fatal("disabled binding silently reused another route")
		}
	}
}

func TestMediaServiceConnectionAndLegacyBinding(t *testing.T) {
	ctx := t.Context()
	raw, err := ChangeConnection(ctx, Catalog{}, false, http.MethodPost, ConnectionInput{Provider: "generation", ProviderID: "fal", APIKey: "fixture-key"})
	if err != nil {
		t.Fatal(err)
	}
	conn := raw.Models[0]
	if raw.Default != "" || len(raw.Public()) != 0 || !Editable(conn) {
		t.Fatal("media-only service was not correctly registered")
	}
	if _, err := raw.EditGeneration(GenerationEdit{Kind: model.ImageOutput, Model: "fixture-image", Connection: conn.ConnectionID}); err != nil {
		t.Fatal(err)
	}
	if _, err := raw.EditGeneration(GenerationEdit{Kind: model.ImageOutput, Model: "fixture-image", Adapter: "fal"}); err == nil {
		t.Fatal("allowed a binding without a saved connection")
	}

	legacy := Catalog{Models: []Configured{
		{Key: "generation-image", Provider: "generation", ProviderID: "xai", ID: "test-image", BaseURL: "https://example.test/v1", APIKey: "legacy-fixture", Generation: &model.GenerationBinding{Kind: model.ImageOutput}},
		{Key: "generation-video", Provider: "generation", ProviderID: "xai", ID: "test-video", BaseURL: "https://example.test/v1", APIKey: "legacy-fixture", Generation: &model.GenerationBinding{Kind: model.VideoOutput}},
	}}
	dir := t.TempDir()
	if err = os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(legacy)
	if err != nil {
		t.Fatal(err)
	}
	if err = configstore.Write(dir, configstore.Models, data); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(filepath.Join(dir, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	loaded, err := Load(dir)
	if err != nil {
		t.Fatal(err)
	}
	after, err := os.ReadFile(filepath.Join(dir, "config.json"))
	if err != nil || string(before) != string(after) {
		t.Fatal("startup rewrote the settings")
	}
	if len(loaded.Models) != 3 || !loaded.Models[2].generationOnly() || len(loaded.Public()) != 0 {
		t.Fatal("legacy media credentials were not consolidated into one saved connection")
	}
	for _, binding := range loaded.Models[:2] {
		target := loaded.GenerationTarget(binding)
		if target.Error != "" || target.Connection == nil || target.Connection.APIKey != "legacy-fixture" || target.Connection.BaseURL != "https://example.test/v1" {
			t.Fatal("legacy binding lost its configured destination or credentials")
		}
	}
	edited, err := ChangeConnection(ctx, loaded, true, http.MethodPut, ConnectionInput{Provider: "generation", ProviderID: "xai", Key: loaded.Models[2].Key, BaseURL: "https://example.test/v1", Name: "Renamed"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = Save(dir, edited); err != nil {
		t.Fatal(err)
	}
	again, err := Load(dir)
	if err != nil || len(again.Models) != 3 || again.Models[2].APIKey != "legacy-fixture" || again.Models[2].Name != "Renamed" {
		t.Fatal("saving the shared account broke its legacy bindings")
	}
}

func TestComfyUIWorkflowValidationSizeAndOptionsRetention(t *testing.T) {
	ctx := t.Context()
	raw, err := ChangeConnection(ctx, Catalog{}, false, http.MethodPost, ConnectionInput{Provider: "generation", ProviderID: "comfy", BaseURL: "http://127.0.0.1:8188"})
	if err != nil {
		t.Fatal(err)
	}
	connID := raw.Models[0].ConnectionID

	for _, tc := range []struct {
		name    string
		options string
		wantErr string
	}{
		{"ui format json", `{"workflow":{"last_node_id":9,"nodes":[{"id":6}],"links":[]},"promptNode":"6","outputNode":"9"}`, "API Format"},
		{"missing prompt node", `{"workflow":{"9":{"inputs":{}}},"promptNode":"6","outputNode":"9"}`, "prompt node"},
		{"missing prompt field", `{"workflow":{"6":{"inputs":{"t5xxl":""}},"9":{"inputs":{}}},"promptNode":"6","outputNode":"9"}`, `no editable "text"`},
		{"linked prompt field", `{"workflow":{"6":{"inputs":{"text":["1",0]}},"9":{"inputs":{}}},"promptNode":"6","outputNode":"9"}`, `no editable "text"`},
		{"missing output node", `{"workflow":{"6":{"inputs":{"text":""}}},"promptNode":"6","outputNode":"9"}`, "output node"},
		{"missing image field", `{"workflow":{"6":{"inputs":{"text":""}},"7":{"inputs":{"other":""}},"9":{"inputs":{}}},"promptNode":"6","imageNode":"7","outputNode":"9"}`, `no editable "image"`},
	} {
		if _, err := raw.EditGeneration(GenerationEdit{Kind: model.VideoOutput, Adapter: "comfy", Model: "workflow", Connection: connID, Options: json.RawMessage(tc.options)}); err == nil || !strings.Contains(err.Error(), tc.wantErr) {
			t.Fatalf("%s: expected error containing %q, got %v", tc.name, tc.wantErr, err)
		}
	}

	// Valid large workflow (~96 KiB) with custom fields and randomizeSeed=false persists through configstore.
	pad := strings.Repeat("x", 90<<10)
	largeWorkflow := `{"6":{"class_type":"CLIPTextEncodeFlux","inputs":{"t5xxl":"","note":"` + pad + `"}},"7":{"class_type":"LoadImage","inputs":{"ref_image":""}},"9":{"class_type":"SaveVideo","inputs":{}}}`
	saved, err := raw.EditGeneration(GenerationEdit{
		Kind:       model.VideoOutput,
		Adapter:    "comfy",
		Model:      "workflow",
		Connection: connID,
		Options:    json.RawMessage(`{"workflow":` + largeWorkflow + `,"promptNode":"6","promptField":"t5xxl","imageNode":"7","imageField":"ref_image","outputNode":"9","randomizeSeed":false}`),
	})
	if err != nil {
		t.Fatalf("large valid workflow rejected: %v", err)
	}
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := Save(dir, saved); err != nil {
		t.Fatalf("Save large workflow failed: %v", err)
	}
	reloaded, err := Load(dir)
	if err != nil {
		t.Fatalf("Load large workflow failed: %v", err)
	}
	public := reloaded.GenerationSettings()
	if len(public) != 1 || !public[0].HasWorkflow || strings.Contains(string(public[0].Options), `"workflow"`) {
		t.Fatalf("public generation settings should strip workflow JSON while setting hasWorkflow: %+v", public)
	}
	if !strings.Contains(string(public[0].Options), `"promptField":"t5xxl"`) || !strings.Contains(string(public[0].Options), `"randomizeSeed":false`) {
		t.Fatalf("public generation settings lost custom fields: %s", public[0].Options)
	}

	// Updating fields without re-uploading preserves the saved workflow and re-validates against it.
	updated, err := reloaded.EditGeneration(GenerationEdit{
		Kind:       model.VideoOutput,
		Adapter:    "comfy",
		Model:      "workflow",
		Connection: connID,
		Options:    json.RawMessage(`{"promptNode":"6","promptField":"t5xxl","imageNode":"7","imageField":"ref_image","outputNode":"9","randomizeSeed":true}`),
	})
	if err != nil {
		t.Fatalf("updating options while retaining workflow failed: %v", err)
	}
	if !strings.Contains(string(updated.GenerationSettings()[0].Options), `"randomizeSeed":true`) {
		t.Fatalf("updated randomizeSeed not retained: %s", updated.GenerationSettings()[0].Options)
	}

	// Oversized workflow (> 128 KiB) is rejected.
	tooBig := `{"6":{"inputs":{"text":"` + strings.Repeat("y", 130<<10) + `"}},"9":{"inputs":{}}}`
	if _, err := raw.EditGeneration(GenerationEdit{
		Kind:       model.ImageOutput,
		Adapter:    "comfy",
		Model:      "workflow",
		Connection: connID,
		Options:    json.RawMessage(`{"workflow":` + tooBig + `,"promptNode":"6","outputNode":"9"}`),
	}); err == nil || !strings.Contains(err.Error(), "128 KiB") {
		t.Fatalf("expected >128 KiB rejection, got %v", err)
	}
}
