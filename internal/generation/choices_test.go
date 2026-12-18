package generation

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"slices"
	"strings"
	"testing"

	"vista/internal/model"
	"vista/internal/provider"
)

func writeModelCatalogFixture(t *testing.T, providers map[string]map[string]provider.CatalogModel, specialized map[string]map[string]provider.OutputMetadata, media map[string]map[string]provider.OutputMetadata) string {
	t.Helper()
	provJSON, err := json.Marshal(providers)
	if err != nil {
		t.Fatal(err)
	}
	revHash := sha256.Sum256(provJSON)
	revision := hex.EncodeToString(revHash[:])
	if len(specialized) > 0 {
		specJSON, err := json.Marshal(specialized)
		if err != nil {
			t.Fatal(err)
		}
		combined := sha256.Sum256(append([]byte(revision), specJSON...))
		revision = hex.EncodeToString(combined[:])
	}
	count := 0
	for _, models := range providers {
		count += len(models)
	}
	payload := map[string]any{
		"source":      "models.dev",
		"schema":      2,
		"revision":    revision,
		"modelCount":  count,
		"providers":   providers,
		"specialized": specialized,
		"media":       media,
	}
	data, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := os.WriteFile(provider.ModelCatalogPath(dir), data, 0600); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestDeclaredChoicesUseCatalogNamesOrModelIDs(t *testing.T) {
	original := provider.CurrentModelCatalog()
	t.Cleanup(original.Activate)
	dir := writeModelCatalogFixture(t,
		map[string]map[string]provider.CatalogModel{
			"openai": {
				"gpt-5.4": {Name: "GPT-5.4", API: "openai-responses", Input: []string{"text"}, Output: []string{"text"}},
			},
		},
		map[string]map[string]provider.OutputMetadata{
			"openai": {
				"gpt-image-1.5": {ID: "gpt-image-1.5", Name: "gpt-image-1.5", Kind: "image", Input: []string{"text"}, Output: []string{"image"}},
				"gpt-image-2":   {ID: "gpt-image-2", Name: "Upstream Image 2", Kind: "image", Input: []string{"text"}, Output: []string{"image"}},
			},
			"openrouter": {
				"gpt-image-2": {ID: "gpt-image-2", Name: "gpt-image-2", Kind: "image", Input: []string{"text"}, Output: []string{"image"}},
			},
		},
		nil,
	)
	if err := provider.LoadModelCatalog(dir); err != nil {
		t.Fatal(err)
	}
	choices := Choices("openai-codex", model.ImageOutput)
	if len(choices) != 2 || choices[0].ID != "gpt-image-1.5" || choices[0].Name != "gpt-image-1.5" || choices[1].ID != "gpt-image-2" || choices[1].Name != "Upstream Image 2" {
		t.Fatalf("Codex must reuse catalog names without inheriting OpenAI-only declarations: %+v", choices)
	}
	for _, adapter := range []string{"litellm", "openrouter"} {
		rows := Choices(adapter, model.ImageOutput)
		if i := slices.IndexFunc(rows, func(m provider.OutputMetadata) bool { return m.ID == "gpt-image-2" }); i < 0 || rows[i].Name != rows[i].ID {
			t.Errorf("%s must show the ID when its own catalog has no display name: %+v", adapter, rows)
		}
	}
}

func TestBuiltinChoicesRequireACompatibleTransport(t *testing.T) {
	original := provider.CurrentModelCatalog()
	t.Cleanup(original.Activate)
	dir := writeModelCatalogFixture(t,
		map[string]map[string]provider.CatalogModel{
			"openai": {
				"gpt-5.4": {Name: "GPT-5.4", API: "openai-responses", Input: []string{"text"}, Output: []string{"text"}},
			},
		},
		map[string]map[string]provider.OutputMetadata{
			"google": {
				"gemini-omni-flash-preview":      {ID: "gemini-omni-flash-preview", Name: "Gemini Omni", Kind: "video", Input: []string{"text"}, Output: []string{"video"}},
				"veo-3.1-fast-generate-preview":  {ID: "veo-3.1-fast-generate-preview", Name: "Veo Fast", Kind: "video", Input: []string{"text"}, Output: []string{"video"}},
			},
			"openai": {
				"gpt-image-1": {ID: "gpt-image-1", Name: "Retired image model", Kind: "image", Input: []string{"text"}, Output: []string{"image"}},
			},
		},
		map[string]map[string]provider.OutputMetadata{
			"openrouter": {
				"black-forest-labs/flux-video-upscale": {ID: "black-forest-labs/flux-video-upscale", Name: "Needs an existing video", Kind: "video", Input: []string{"text"}, Output: []string{"video"}},
				"google/veo-3.1-fast":                  {ID: "google/veo-3.1-fast", Name: "OpenRouter Veo", Kind: "video", Input: []string{"text"}, Output: []string{"video"}},
			},
		},
	)
	if err := provider.LoadModelCatalog(dir); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ adapter, kind, excluded, included string }{
		{"google", model.VideoOutput, "gemini-omni-flash-preview", "veo-3.1-fast-generate-preview"},
		{"openrouter", model.VideoOutput, "black-forest-labs/flux-video-upscale", "google/veo-3.1-fast"},
		{"openai", model.ImageOutput, "gpt-image-1", "gpt-image-2"},
	} {
		rows := Choices(tc.adapter, tc.kind)
		if slices.ContainsFunc(rows, func(m provider.OutputMetadata) bool { return m.ID == tc.excluded }) ||
			!slices.ContainsFunc(rows, func(m provider.OutputMetadata) bool { return m.ID == tc.included }) {
			t.Errorf("incompatible %s choices: %+v", tc.adapter, rows)
		}
	}
}

func TestClawRouterDecisionUsesDiscoveredName(t *testing.T) {
	var catalog wire
	payload := strings.Replace(clawRouterCatalogFixture, `"upstream":"gpt-6-luna"`, `"upstream":"gpt-6-luna","displayName":"Gateway Luna"`, 1)
	dec := json.NewDecoder(strings.NewReader(payload))
	dec.UseNumber()
	if err := dec.Decode(&catalog); err != nil {
		t.Fatal(err)
	}
	rows := clawRouterChoices(catalog, "fixture-key")
	if !slices.ContainsFunc(rows, func(row provider.OutputMetadata) bool {
		return row.Kind == model.DecisionOutput && row.ID == "openai/gpt-6-luna" && row.Name == "Gateway Luna"
	}) {
		t.Fatalf("decision choice did not use the advertised name: %+v", rows)
	}
}
