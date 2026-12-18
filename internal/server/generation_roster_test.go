package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"vista/internal/configstore"
	"vista/internal/model"
	"vista/internal/modelcatalog"
	"vista/internal/provider"
)

func generationTestCatalog(source configuredModel, modelID string) modelCatalog {
	return modelCatalog{Models: []configuredModel{
		source,
		{Key: "generation-decision", Provider: "generation", ProviderID: "openai", ID: modelID, Generation: &model.GenerationBinding{Kind: model.DecisionOutput, Connection: source.ConnectionID}},
	}}
}

func TestGenerationPendingTracksCatalogWithoutClearingEarly(t *testing.T) {
	base := generationTestCatalog(configuredModel{
		Key: "source", ConnectionID: "openai-connection", Name: "OpenAI", Provider: "catalog", ProviderID: "openai", ID: "gpt-6-luna", APIKey: "fixture-key",
	}, "retired-decision")
	options := generationOptions(base, nil, model.DecisionOutput)
	if slices.ContainsFunc(options, func(option generationOption) bool { return option.Model == "retired-decision" }) {
		t.Fatal("test fixture unexpectedly offered its retired model")
	}
	if pending := generationPendingPurposes(base, nil, options, false); !slices.Equal(pending, []string{model.DecisionOutput}) {
		t.Fatalf("unloaded catalog treated a missing saved binding as confirmed: %v", pending)
	}
	if pending := generationPendingPurposes(base, nil, options, true); len(pending) != 0 {
		t.Fatalf("loaded catalog did not confirm the missing binding: %v", pending)
	}
	base.Models[0].Disabled = true
	if pending := generationPendingPurposes(base, nil, options, false); len(pending) != 0 {
		t.Fatalf("a disabled connection left its saved binding pending: %v", pending)
	}
}

func TestGenerationPendingWaitsForCustomInventory(t *testing.T) {
	base := generationTestCatalog(configuredModel{
		Key: "source", ConnectionID: "custom-connection", Name: "Custom", Provider: "openai-chat", ProviderID: "custom", ID: "carrier", BaseURL: "https://example.test/v1", APIKey: "fixture-key",
	}, "retired-decision")
	options := generationOptions(base, nil, model.DecisionOutput)
	source, ok := customSourceFor(base.Models[0])
	if !ok {
		t.Fatal("custom generation source was not recognized")
	}
	if pending := generationPendingPurposes(base, nil, options, true); !slices.Equal(pending, []string{model.DecisionOutput}) {
		t.Fatalf("missing inventory was treated as confirmed unavailable: %v", pending)
	}
	inventories := map[string][]modelcatalog.InventoryModel{source.identity(): {}}
	if pending := generationPendingPurposes(base, inventories, options, true); len(pending) != 0 {
		t.Fatalf("successful empty inventory did not confirm the saved binding unavailable: %v", pending)
	}
}

func TestGenerationPendingKeepsAvailableSavedModel(t *testing.T) {
	base := generationTestCatalog(configuredModel{
		Key: "source", ConnectionID: "openai-connection", Name: "OpenAI", Provider: "catalog", ProviderID: "openai", ID: "gpt-6-luna", APIKey: "fixture-key",
	}, "gpt-6-luna")
	options := generationOptions(base, nil, model.DecisionOutput)
	if !slices.ContainsFunc(options, func(option generationOption) bool {
		return option.Kind == model.DecisionOutput && option.Connection == "openai-connection" && option.Model == "gpt-6-luna"
	}) {
		t.Fatal("fixture did not expose the saved decision model")
	}
	if pending := generationPendingPurposes(base, nil, options, true); len(pending) != 0 {
		t.Fatalf("available saved model was marked pending: %v", pending)
	}
}

func TestGenerationRosterReportsPendingSavedPurposeWithoutClearing(t *testing.T) {
	original := provider.CurrentModelCatalog()
	t.Cleanup(original.Activate)
	if err := provider.LoadModelCatalog(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	app := directoryTestApp(t)
	raw := []byte(`{"default":"source","models":[{"key":"source","connectionId":"openai-connection","name":"OpenAI","provider":"catalog","providerId":"openai","id":"gpt-6-luna","apiKey":"fixture-key"},{"key":"generation-decision","provider":"generation","providerId":"openai","id":"retired-decision","generation":{"kind":"decision","connection":"openai-connection"}}]}`)
	if err := configstore.Write(app.configDir, configstore.Models, raw); err != nil {
		t.Fatal(err)
	}
	resolved, err := modelcatalog.Load(app.configDir)
	if err != nil {
		t.Fatal(err)
	}
	app.baseModels, app.models = resolved, resolved
	response := httptest.NewRecorder()
	app.generationRosterAPI(response, httptest.NewRequest(http.MethodGet, "/api/generation-roster", nil))
	if response.Code != http.StatusOK || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("roster response: %d %s", response.Code, response.Body.String())
	}
	var roster generationRoster
	if err := json.Unmarshal(response.Body.Bytes(), &roster); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(roster.Pending, []string{model.DecisionOutput}) ||
		slices.ContainsFunc(roster.Options, func(option generationOption) bool { return option.Model == "retired-decision" }) {
		t.Fatalf("unloaded roster did not preserve saved selection as pending: %+v", roster)
	}
	stored, exists, err := modelcatalog.Read(app.configDir)
	if err != nil || !exists || len(stored.GenerationSettings()) != 1 {
		t.Fatalf("reading candidates changed saved settings: %v %v %+v", err, exists, stored.GenerationSettings())
	}
}
