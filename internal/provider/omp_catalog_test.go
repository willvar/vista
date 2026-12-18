package provider

import (
	"encoding/json"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"

	"vista/internal/testcatalog"
)

func TestMain(m *testing.M) {
	if err := testcatalog.LoadBaseline(LoadOMPCatalog); err != nil {
		panic(err)
	}
	os.Exit(m.Run())
}

func TestOMPCatalogRetainsSizeAndCountValidation(t *testing.T) {
	for _, count := range []int{0, CurrentOMPCatalog().data.ModelCount + 1, 20001} {
		t.Run(strconv.Itoa(count), func(t *testing.T) {
			file := CurrentOMPCatalog().data
			file.ModelCount = count
			data, err := json.Marshal(file)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := decodeOMPCatalog(data); err == nil {
				t.Fatal("invalid declared model count was accepted")
			}
			if err := validateCatalogModels(file.Providers, count); err == nil {
				t.Fatal("invalid normalized model count was accepted")
			}
		})
	}
	if _, err := decodeOMPCatalog([]byte(strings.Repeat(" ", maxOMPCatalogBytes+1))); err == nil || !strings.Contains(err.Error(), "exceeds 8 MiB") {
		t.Fatalf("encoded catalog size budget was lost: %v", err)
	}
}

func TestLoadedOMPCatalogSnapshotIsProviderAware(t *testing.T) {
	if revision := OMPCatalogRevision(); revision != "602b6c812fa9ef774f359f1e399a09d30ee2eaca" {
		t.Fatalf("OMP snapshot revision: %q", revision)
	}
	model, ok := OMPModelMetadata("opencode", "gpt-6.1-sol")
	if !ok || model.Name != "GPT-6.1 Sol" || model.API != "openai-responses" || model.ContextWindow != 1050000 {
		t.Fatalf("OpenCode alias metadata: %+v, ok=%v", model, ok)
	}
	if got := ModelReasoningOptionsFor("opencode", "gpt-6.1-sol"); len(got) != 0 {
		t.Fatalf("OMP-only model exposed unverified efforts: %v", got)
	}
	model.Input[0] = "mutated"
	again, _ := OMPModelMetadata("opencode", "gpt-6.1-sol")
	if again.Input[0] == "mutated" {
		t.Fatal("OMP metadata returned shared input slice")
	}
	unknown, ok := OMPModelMetadata("opencode", "big-pickle")
	if !ok {
		t.Fatalf("missing OMP model metadata: %+v, ok=%v", unknown, ok)
	}
}

func TestOMPCatalogSuppliesZenModelsWithVistaRoutes(t *testing.T) {
	responses, err := ResolveCatalogModel("opencode", "gpt-6.1-sol")
	if err != nil || responses.Protocol != "openai-responses" || responses.BaseURL != "https://opencode.ai/zen/v1" || responses.ContextLimit != 1050000 {
		t.Fatalf("OMP-only Responses route: %+v, err=%v", responses, err)
	}
	entry, err := ResolveCatalogModel("opencode-go", "longcat-2.5-preview-free")
	if err != nil {
		t.Fatal(err)
	}
	if entry.Protocol != "openai-chat" || entry.BaseURL != "https://opencode.ai/zen/go/v1" || entry.Status != "active" || entry.ContextLimit != 1000000 {
		t.Fatalf("OMP-only Zen route: %+v", entry)
	}
	if options := ModelReasoningOptionsFor("opencode-go", "longcat-2.5-preview-free"); len(options) != 0 {
		t.Fatalf("dial-less OMP model exposed an effort ladder: %v", options)
	}
	if _, err := ResolveCatalogModel("opencode-go", "retired-model"); err == nil {
		t.Fatal("unlisted retired model was accepted")
	}
}

func TestOMPModelIDsAreSortedAndAliasPaidZen(t *testing.T) {
	ids := OMPModelIDs("opencode")
	if len(ids) == 0 || !slices.IsSorted(ids) {
		t.Fatalf("OMP Zen IDs are not sorted: %v", ids)
	}
	if !slices.Contains(ids, "gpt-6.1-sol") {
		t.Fatalf("OMP Zen IDs omit gpt-6.1-sol: %v", ids)
	}
}

func TestProviderlessMetadataUsesOneDeterministicOMPRow(t *testing.T) {
	if got := ModelReasoningOptionsFor("", "gpt-6-luna"); len(got) != 0 {
		t.Fatalf("providerless OMP row exposed unverified efforts: %v", got)
	}
	limits := ModelLimitsFor("", "gpt-6-luna")
	if limits.Context != 1050000 || limits.Output != 128000 {
		t.Fatalf("providerless OMP limits: %+v", limits)
	}
	if got := ModelDisplayNameFor("", "gpt-6-luna"); got != "GPT-6 Luna" {
		t.Fatalf("providerless OMP name: %q", got)
	}
	if got := ModelInputModalitiesFor("", "gpt-6-luna"); !slices.Equal(got, []string{"text", "image"}) {
		t.Fatalf("providerless OMP modalities: %v", got)
	}
	if got := ModelReasoningOptionsFor("", "vista-private-model"); len(got) != 0 || ModelDisplayNameFor("", "vista-private-model") != "" {
		t.Fatalf("unknown providerless model received guessed metadata: efforts=%v name=%q", got, ModelDisplayNameFor("", "vista-private-model"))
	}
}

func TestCustomMetadataPrefersExplicitReasoningControlsWithoutMerging(t *testing.T) {
	original := CurrentOMPCatalog()
	t.Cleanup(original.Activate)
	file := ompCatalogFile{
		Source: "oh-my-pi", Revision: "fixture", ModelCount: 3,
		Providers: map[string]map[string]OMPModel{
			"openai": {
				"gpt-5":   {Name: "GPT-5 OpenAI", API: "openai-responses", Reasoning: true, Input: []string{"text"}, ContextWindow: 400000, MaxTokens: 128000},
				"gpt-4.1": {Name: "GPT-4.1", API: "openai-responses", Reasoning: false, Input: []string{"text"}, ContextWindow: 1000000, MaxTokens: 32768},
			},
			"z-third-party": {
				"gpt-4.1": {Name: "GPT-4.1 Noisy", API: "openai-completions", Reasoning: true, Input: []string{"text"}},
			},
		},
	}
	file.ModelsDev = testModelsDevCatalog(t, `{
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
	data, err := json.Marshal(file)
	if err != nil {
		t.Fatal(err)
	}
	catalog, err := decodeOMPCatalog(data)
	if err != nil {
		t.Fatal(err)
	}
	catalog.Activate()

	for _, providerID := range []string{"", "custom"} {
		row, ok := ompModelForMetadata(providerID, "gpt-5")
		if !ok || row.Name != "GPT-5 Zen" || len(row.ReasoningOptions) != 1 || !slices.Equal(row.ReasoningOptions[0].Values, []string{"minimal", "low", "medium", "high"}) {
			t.Fatalf("%q gpt-5 row = %+v, ok=%v", providerID, row, ok)
		}
		nonReasoning, ok := ompModelForMetadata(providerID, "gpt-4.1")
		if !ok || nonReasoning.Reasoning || len(nonReasoning.ReasoningOptions) != 0 || nonReasoning.Name != "GPT-4.1" {
			t.Fatalf("%q gpt-4.1 was overridden by noisy provider: %+v", providerID, nonReasoning)
		}
	}
	// Provider-scoped lookup still stays strictly on openai.
	scoped, ok := ompModelForMetadata("openai", "gpt-5")
	if !ok || len(scoped.ReasoningOptions) != 0 {
		t.Fatalf("scoped openai lookup leaked another provider: %+v", scoped)
	}
}
