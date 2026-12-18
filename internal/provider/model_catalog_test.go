package provider

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"

	modelcfg "vista/internal/model"
	"vista/internal/testcatalog"
)

func TestMain(m *testing.M) {
	if err := testcatalog.LoadBaseline(LoadModelCatalog); err != nil {
		panic(err)
	}
	os.Exit(m.Run())
}

func TestModelCatalogRetainsSizeAndCountValidation(t *testing.T) {
	for _, count := range []int{0, CurrentModelCatalog().data.ModelCount + 1, 25001} {
		t.Run(strconv.Itoa(count), func(t *testing.T) {
			file := CurrentModelCatalog().data
			file.ModelCount = count
			data, err := json.Marshal(file)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := decodeModelCatalog(data); err == nil {
				t.Fatal("invalid declared model count was accepted")
			}
			if err := validateCatalogModels(file.Providers, count); err == nil {
				t.Fatal("invalid normalized model count was accepted")
			}
		})
	}
	if _, err := decodeModelCatalog([]byte(strings.Repeat(" ", maxModelCatalogBytes+1))); err == nil || !strings.Contains(err.Error(), "exceeds 12 MiB") {
		t.Fatalf("encoded catalog size budget was lost: %v", err)
	}
}

func TestLoadedModelCatalogSnapshotIsProviderAware(t *testing.T) {
	if revision := ModelCatalogRevision(); len(revision) != 64 {
		t.Fatalf("model catalog revision: %q", revision)
	}
	model, ok := CatalogModelMetadata("opencode", "gpt-5.4")
	if !ok || model.API != "openai-responses" || model.ContextWindow <= 0 {
		t.Fatalf("OpenCode metadata: %+v, ok=%v", model, ok)
	}
	model.Input[0] = "mutated"
	again, _ := CatalogModelMetadata("opencode", "gpt-5.4")
	if again.Input[0] == "mutated" {
		t.Fatal("catalog metadata returned shared input slice")
	}
	unknown, ok := CatalogModelMetadata("opencode", "big-pickle")
	if !ok {
		t.Fatalf("missing OpenCode model metadata: %+v, ok=%v", unknown, ok)
	}
}

func TestModelCatalogSuppliesZenModelsWithVistaRoutes(t *testing.T) {
	responses, err := ResolveCatalogModel("opencode", "gpt-5.4")
	if err != nil || responses.Protocol != "openai-responses" || responses.BaseURL != "https://opencode.ai/zen/v1" || responses.ContextLimit <= 0 {
		t.Fatalf("Zen Responses route: %+v, err=%v", responses, err)
	}
	if _, err := ResolveCatalogModel("opencode-go", "retired-model"); err == nil {
		t.Fatal("unlisted retired model was accepted")
	}
}

func TestCatalogModelIDsAreSorted(t *testing.T) {
	ids := CatalogModelIDs("opencode")
	if len(ids) == 0 || !slices.IsSorted(ids) {
		t.Fatalf("OpenCode IDs are not sorted: %v", ids)
	}
	if !slices.Contains(ids, "gpt-5.4") {
		t.Fatalf("OpenCode IDs omit gpt-5.4: %v", ids)
	}
}

func TestProviderlessMetadataUsesOneDeterministicRow(t *testing.T) {
	limits := ModelLimitsFor("", "gpt-5.4")
	if limits.Context <= 0 || limits.Output <= 0 {
		t.Fatalf("providerless limits: %+v", limits)
	}
	if got := ModelDisplayNameFor("", "gpt-5.4"); got == "" {
		t.Fatalf("providerless display name was empty")
	}
	if got := ModelInputModalitiesFor("", "gpt-5.4"); !slices.Contains(got, "text") {
		t.Fatalf("providerless modalities: %v", got)
	}
	if got := ModelReasoningOptionsFor("", "vista-private-model"); len(got) != 0 || ModelDisplayNameFor("", "vista-private-model") != "" {
		t.Fatalf("unknown providerless model received guessed metadata: efforts=%v name=%q", got, ModelDisplayNameFor("", "vista-private-model"))
	}
}

func TestCustomMetadataPrefersExplicitReasoningControlsWithoutMerging(t *testing.T) {
	original := CurrentModelCatalog()
	t.Cleanup(original.Activate)
	dev := testModelsDevCatalog(t, `{
		"openai":{"id":"openai","models":{
			"gpt-5":{"id":"gpt-5","name":"GPT-5 OpenAI","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"limit":{"context":400000,"output":128000}},
			"gpt-4.1":{"id":"gpt-4.1","name":"GPT-4.1","reasoning":false,"modalities":{"input":["text"],"output":["text"]},"limit":{"context":1000000,"output":32768}}
		}},
		"opencode":{"id":"opencode","models":{
			"gpt-5":{"id":"gpt-5","name":"GPT-5 Zen","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"limit":{"context":400000,"output":128000},"reasoning_options":[{"type":"effort","values":["minimal","low","medium","high"]}]}
		}},
		"z-third-party":{"id":"z-third-party","models":{
			"gpt-4.1":{"id":"gpt-4.1","name":"GPT-4.1 Noisy","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"reasoning_options":[{"type":"effort","values":["high"]}]}
		}}
	}`)
	data, err := json.Marshal(modelCatalogFileFromModelsDev(dev, "", nil, ""))
	if err != nil {
		t.Fatal(err)
	}
	catalog, err := decodeModelCatalog(data)
	if err != nil {
		t.Fatal(err)
	}
	catalog.Activate()

	for _, providerID := range []string{"", "custom"} {
		row, ok := catalogModelForMetadata(providerID, "gpt-5")
		if !ok || row.Name != "GPT-5 Zen" || len(row.ReasoningOptions) != 1 || !slices.Equal(row.ReasoningOptions[0].Values, []string{"minimal", "low", "medium", "high"}) {
			t.Fatalf("%q gpt-5 row = %+v, ok=%v", providerID, row, ok)
		}
		nonReasoning, ok := catalogModelForMetadata(providerID, "gpt-4.1")
		if !ok || nonReasoning.Reasoning || len(nonReasoning.ReasoningOptions) != 0 || nonReasoning.Name != "GPT-4.1" {
			t.Fatalf("%q gpt-4.1 was overridden by noisy provider: %+v", providerID, nonReasoning)
		}
	}
	// Provider-scoped lookup still stays strictly on openai.
	scoped, ok := catalogModelForMetadata("openai", "gpt-5")
	if !ok || len(scoped.ReasoningOptions) != 0 {
		t.Fatalf("scoped openai lookup leaked another provider: %+v", scoped)
	}
}

func TestLegacyOMPCatalogMigrationExtractsModelsDevAndNormalizesOpencode(t *testing.T) {
	original := CurrentModelCatalog()
	t.Cleanup(original.Activate)

	// Simulate an older persisted omp-models.json whose modelsDev section
	// stored opencode rows under "opencode-zen" and also contained OMP-only rows.
	dev := testModelsDevCatalog(t, modelsDevTestSource)
	dev.Providers["opencode-zen"] = dev.Providers["opencode"]
	delete(dev.Providers, "opencode")
	if specialized, ok := dev.Specialized["opencode"]; ok {
		dev.Specialized["opencode-zen"] = specialized
		delete(dev.Specialized, "opencode")
	}
	rev, err := dev.revision()
	if err != nil {
		t.Fatal(err)
	}
	dev.Revision = rev

	legacyPayload := map[string]any{
		"source":     "oh-my-pi",
		"revision":   strings.Repeat("a", 40),
		"modelCount": 1,
		"updatedAt":  "2026-10-17T15:00:00Z",
		"providers": map[string]any{
			"openai": map[string]any{
				"omp-only-legacy-model": map[string]any{
					"name": "OMP Only", "api": "openai-responses", "input": []string{"text"},
				},
			},
		},
		"modelsDev": dev,
	}
	dir := t.TempDir()
	raw, err := json.Marshal(legacyPayload)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "omp-models.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}
	if !HasModelCatalogFile(dir) {
		t.Fatal("HasModelCatalogFile did not detect legacy omp-models.json")
	}
	if err := LoadModelCatalog(dir); err != nil {
		t.Fatalf("LoadModelCatalog failed on legacy omp-models.json: %v", err)
	}
	if _, ok := CatalogModelMetadata("openai", "omp-only-legacy-model"); ok {
		t.Fatal("OMP-only row leaked from legacy omp-models.json")
	}
	if row, ok := CatalogModelMetadata("opencode", "gpt-6.1-sol"); !ok || row.Name != "New Sol name" {
		t.Fatalf("legacy opencode-zen row was not normalized to opencode: %+v, ok=%v", row, ok)
	}
	if CurrentModelCatalog().Info().UpdatedAt != "2026-10-17T15:00:00Z" {
		t.Fatalf("updatedAt was not preserved: %+v", CurrentModelCatalog().Info())
	}

	// Legacy omp-models.json without modelsDev activates an empty catalog cleanly.
	noDevDir := t.TempDir()
	delete(legacyPayload, "modelsDev")
	rawNoDev, _ := json.Marshal(legacyPayload)
	if err := os.WriteFile(filepath.Join(noDevDir, "omp-models.json"), rawNoDev, 0600); err != nil {
		t.Fatal(err)
	}
	if err := LoadModelCatalog(noDevDir); err != nil {
		t.Fatalf("legacy OMP-only file should activate empty catalog cleanly: %v", err)
	}
	if info := CurrentModelCatalog().Info(); info != (ModelCatalogInfo{}) {
		t.Fatalf("expected empty catalog when legacy file lacks modelsDev: %+v", info)
	}

	// Tampered modelsDev digest inside legacy omp-models.json is still rejected.
	dev.Revision = strings.Repeat("0", 64)
	legacyPayload["modelsDev"] = dev
	tampered, _ := json.Marshal(legacyPayload)
	if _, err := decodeModelCatalog(tampered); err == nil {
		t.Fatal("tampered legacy modelsDev digest was accepted")
	}
}

func TestBedrockRegionalSiblingFallbackSuppliesMissingReasoningControls(t *testing.T) {
	original := CurrentModelCatalog()
	t.Cleanup(original.Activate)
	dev := testModelsDevCatalog(t, `{
		"amazon-bedrock":{"id":"amazon-bedrock","models":{
			"anthropic.claude-sonnet-4-6":{"id":"anthropic.claude-sonnet-4-6","name":"Claude Sonnet 4.6","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"limit":{"context":200000,"output":64000},"reasoning_options":[{"type":"toggle"},{"type":"effort","values":["low","medium","high","max"]}]},
			"eu.anthropic.claude-sonnet-4-6":{"id":"eu.anthropic.claude-sonnet-4-6","name":"Claude Sonnet 4.6 EU","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"limit":{"context":200000,"output":64000}},
			"apac.anthropic.claude-sonnet-4-6":{"id":"apac.anthropic.claude-sonnet-4-6","name":"Claude Sonnet 4.6 APAC","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"limit":{"context":200000,"output":64000}},
			"in.anthropic.claude-sonnet-4-6":{"id":"in.anthropic.claude-sonnet-4-6","name":"Claude Sonnet 4.6 IN","reasoning":false,"modalities":{"input":["text"],"output":["text"]},"limit":{"context":200000,"output":64000}}
		}}
	}`)
	data, _ := json.Marshal(modelCatalogFileFromModelsDev(dev, "", nil, ""))
	catalog, err := decodeModelCatalog(data)
	if err != nil {
		t.Fatal(err)
	}
	catalog.Activate()

	for _, id := range []string{"eu.anthropic.claude-sonnet-4-6", "apac.anthropic.claude-sonnet-4-6"} {
		model := modelcfg.Model{Provider: "bedrock", ProviderID: "amazon-bedrock", ID: id, OutputLimit: 64000}
		got := SessionReasoningOptions(model)
		want := []string{"off", "on", "low", "medium", "high", "max"}
		if !slices.Equal(got, want) {
			t.Fatalf("%s controls = %v, want %v", id, got, want)
		}
	}
	// A non-reasoning row must never inherit reasoning controls from a sibling.
	nonReasoning := modelcfg.Model{Provider: "bedrock", ProviderID: "amazon-bedrock", ID: "in.anthropic.claude-sonnet-4-6", OutputLimit: 64000}
	if got := SessionReasoningOptions(nonReasoning); len(got) != 0 {
		t.Fatalf("non-reasoning regional model inherited controls: %v", got)
	}
}
