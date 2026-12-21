package modelcatalog

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	modelcfg "vista/internal/model"
	"vista/internal/provider"
)

func TestBuiltInSetupsRequireImplementedRoutes(t *testing.T) {
	for _, setup := range ProviderSetups() {
		if setup.GenerationOnly || setup.ID == "custom" || LocalProvider(setup.ID) {
			continue
		}
		if _, err := provider.LookupCatalogProvider(setup.ID); err != nil {
			t.Fatalf("built-in provider has no implemented route: %s", setup.ID)
		}
	}
	for _, id := range []string{"databricks", "snowflake-cortex", "cloudflare-workers-ai", "cloudflare-ai-gateway", "azure-cognitive-services", "gitlab", "qvac", "sap-ai-core", "watsonx", "atomic-chat", "lynkr", "privatemode-ai"} {
		if _, ok := setupFor(id); ok {
			t.Fatalf("ineligible provider has a built-in entry: %s", id)
		}
		if _, err := ChangeConnection(context.Background(), Catalog{}, false, http.MethodPost, ConnectionInput{Provider: "catalog", ProviderID: id, APIKey: "test-key"}); err == nil {
			t.Fatalf("ineligible built-in entry is still accepted: %s", id)
		}
	}
	byID := map[string]ProviderSetup{}
	for _, setup := range ProviderSetups() {
		byID[setup.ID] = setup
	}
	for _, id := range []string{"custom", "openai", "zai", "ollama"} {
		if _, ok := byID[id]; !ok {
			t.Fatalf("curated provider missing: %s", id)
		}
	}
	for id, wantName := range map[string]string{"kilo": "Kilo Gateway", "cohere": "Cohere", "siliconflow": "SiliconFlow", "nvidia": "Nvidia"} {
		setup, ok := byID[id]
		if !ok || setup.Name != wantName {
			t.Fatalf("auto-derived provider setup mismatch for %s: ok=%v %+v", id, ok, setup)
		}
	}
	for _, emptyID := range []string{"ai21", "v0"} {
		if _, ok := byID[emptyID]; ok {
			t.Fatalf("empty-catalog standard provider should not appear in default setups: %s", emptyID)
		}
		retained := false
		for _, setup := range ProviderSetupsFor(Configured{Provider: "catalog", ProviderID: emptyID}) {
			if setup.ID == emptyID {
				retained = true
				break
			}
		}
		if !retained {
			t.Fatalf("saved standard provider was omitted from ProviderSetupsFor: %s", emptyID)
		}
	}
}

func TestCatalogProviderSetupLifecycle(t *testing.T) {
	for _, setup := range ProviderSetups() {
		if setup.GenerationOnly || automaticSetup(setup.ID) {
			continue
		}
		t.Run(setup.ID, func(t *testing.T) {
			input := ConnectionInput{Provider: "catalog", ProviderID: setup.ID, APIKey: "test-key", CredentialMode: "apiKey"}
			switch setup.ID {
			case "openai-codex":
				input.APIKey, input.CredentialMode = "", "oauth"
			case "azure":
				if len(setup.Models) == 0 {
					t.Fatal("Azure deployment has no model mappings")
				}
				input.IDs = []string{setup.Models[0].ID}
				input.ResourceName, input.DeploymentID = "test-resource", "production-deployment"
			case "amazon-bedrock":
				input.Region = "us-east-1"
			case "google-vertex":
				input.Project, input.Location = "test-project", "us-central1"
				input.APIKey, input.CredentialMode = "", "default"
			}
			ctx := context.Background()
			raw, err := ChangeConnection(ctx, Catalog{}, false, http.MethodPost, input)
			if err != nil {
				t.Fatal(err)
			}
			if len(raw.Models) != 1 {
				t.Fatal("connection serialized the model inventory")
			}
			dir := t.TempDir()
			if err := os.Chmod(dir, 0700); err != nil {
				t.Fatal(err)
			}
			resolved, err := Save(dir, raw)
			if err != nil {
				t.Fatalf("connection is not executable: %v", err)
			}
			if catalogInventorySetup(setup.ID) && (len(setup.Models) != 0 || len(resolved.Models) < 2) {
				t.Fatal("provider still requires setup selection or did not expose its inventory")
			}
			key := raw.Default
			if setup.ID != "azure" {
				if !raw.Models[0].ConnectionOnly() || raw.Default != "" || len(resolved.Public()) == 0 {
					t.Fatal("connection requires a concrete model or has no projected inventory")
				}
				key = resolved.Public()[0].Key
			}
			model, _, err := resolved.Resolve(key)
			if err != nil || model.Provider == "catalog" {
				t.Fatalf("route was not resolved: %s, %v", model.Provider, err)
			}
			if setup.ID == "azure" && (model.WireID != input.DeploymentID || model.ID != input.IDs[0] || !model.AzureNative) {
				t.Fatalf("Azure lost its model/deployment mapping: %+v", model)
			}
			anchor := raw.Models[0]
			if !Editable(anchor) || SetupID(anchor) != setup.ID {
				t.Fatal("saved connection cannot be edited")
			}
			input.Key, input.Name, input.APIKey = anchor.Key, "Renamed", ""
			edited, err := ChangeConnection(ctx, raw, true, http.MethodPut, input)
			if err != nil || edited.Models[0].APIKey != anchor.APIKey || edited.Models[0].ConnectionID != anchor.ConnectionID || edited.Models[0].Key != anchor.Key {
				t.Fatalf("edit lost credential or identity: %v", err)
			}
			if _, err := Save(dir, edited); err != nil {
				t.Fatal(err)
			}
			loaded, err := Load(dir)
			if err != nil || loaded.Default != raw.Default || loaded.Models[0].Name != "Renamed" {
				t.Fatalf("reload lost the edit: %v", err)
			}
			if len(loaded.Models) != len(resolved.Models) {
				t.Fatal("inventory changed after rename and reload")
			}
			for index, model := range loaded.Models {
				if model.Key != resolved.Models[index].Key || model.Name != "Renamed" {
					t.Fatal("inventory lost a model identity or the connection rename")
				}
			}
			removed, err := ChangeConnection(ctx, edited, true, http.MethodDelete, ConnectionInput{Key: anchor.Key})
			if err != nil || len(removed.Models) != 0 || removed.Default != "" {
				t.Fatalf("disconnect failed: %v", err)
			}
		})
	}
}

func TestSetupCredentialsStayWithinDestinationAndMode(t *testing.T) {
	ctx := context.Background()
	input := ConnectionInput{Provider: "catalog", ProviderID: "google-vertex", CredentialMode: "accessToken", AccessToken: "saved-token", Project: "first-project", Location: "us-central1", IDs: []string{"gemini-3.5-flash"}}
	raw, err := ChangeConnection(ctx, Catalog{}, false, http.MethodPost, input)
	if err != nil {
		t.Fatal(err)
	}
	input.Key, input.AccessToken, input.Project = raw.Models[0].Key, "", "second-project"
	if _, err := ChangeConnection(ctx, raw, true, http.MethodPut, input); err == nil {
		t.Fatal("reused token across project boundary")
	}
	input.Project = "first-project"
	edited, err := ChangeConnection(ctx, raw, true, http.MethodPut, input)
	if err != nil || edited.Models[0].AccessToken != "saved-token" {
		t.Fatalf("same-project edit lost its token: %v", err)
	}
	input.CredentialMode = "default"
	edited, err = ChangeConnection(ctx, edited, true, http.MethodPut, input)
	if err != nil || edited.Models[0].AccessToken != "" || edited.Models[0].APIKey != "" {
		t.Fatalf("switch to ADC retained explicit credentials: %v", err)
	}
	input.ProviderID = "deepseek"
	if _, err := ChangeConnection(ctx, raw, true, http.MethodPut, input); err == nil {
		t.Fatal("changed an existing connection's provider type")
	}
}

func TestLocalSetupSavesWithoutDependingOnDiscovery(t *testing.T) {
	var probes int
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		probes++
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer upstream.Close()
	input := ConnectionInput{Provider: "catalog", ProviderID: "vllm", BaseURL: upstream.URL + "/v1", CredentialMode: "default"}
	raw, err := ChangeConnection(context.Background(), Catalog{}, false, http.MethodPost, input)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	_ = os.Chmod(dir, 0700)
	if _, err := Save(dir, raw); err != nil {
		t.Fatal(err)
	}
	loaded, err := Load(dir)
	if err != nil || len(loaded.Models) != 1 || !loaded.Models[0].ConnectionOnly() || loaded.Models[0].APIKey != "" || len(loaded.Public()) != 0 || probes != 0 {
		t.Fatalf("local connection depends on model discovery: %v", err)
	}
}

func TestCopilotSetupUsesAccountInventory(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/models" || r.Header.Get("Authorization") != "Bearer copilot-token" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		_, _ = w.Write([]byte(`{"data":[{"id":"new-copilot-model","model_picker_enabled":true,"supported_endpoints":["/v1/messages"],"capabilities":{"limits":{"max_prompt_tokens":100000,"max_output_tokens":4096},"supports":{"tool_calls":true}}}]}`))
	}))
	defer upstream.Close()
	input := ConnectionInput{Provider: "catalog", ProviderID: "github-copilot", BaseURL: upstream.URL, APIKey: "copilot-token", PromptCaching: &modelcfg.PromptCaching{Format: "none"}}
	input.IDs = []string{"new-copilot-model"}
	raw, err := ChangeConnection(context.Background(), Catalog{}, false, http.MethodPost, input)
	if err != nil {
		t.Fatal(err)
	}
	model := raw.Models[0]
	if model.Provider != "anthropic" || model.ID != "new-copilot-model" || !Editable(model) || model.BaseURL != upstream.URL+"/v1" {
		t.Fatal("Copilot did not use the advertised route")
	}
	input.Key, input.APIKey, input.Name, input.PromptCaching = model.Key, "", "Renamed Copilot", nil
	edited, err := ChangeConnection(context.Background(), raw, true, http.MethodPut, input)
	if err != nil {
		t.Fatalf("edit failed to reuse credential at the same root: %v", err)
	}
	if edited.Models[0].PromptCaching == nil || edited.Models[0].PromptCaching.Format != "none" || edited.Models[0].Name != "Renamed Copilot" {
		t.Fatal("Copilot rename dropped the explicitly disabled cache policy")
	}
	input.PromptCaching = &modelcfg.PromptCaching{Format: "anthropic"}
	overridden, err := ChangeConnection(context.Background(), edited, true, http.MethodPut, input)
	if err != nil || overridden.Models[0].PromptCaching.Format != "anthropic" {
		t.Fatalf("explicit cache policy override was ignored: %v", err)
	}
	other := model
	other.ConnectionID = "other-account"
	if CopilotSourceID(model) == CopilotSourceID(other) {
		t.Fatal("Copilot sources merged separate connections")
	}
	models, err := DiscoverModels(context.Background(), model)
	if err != nil || models[0].ConnectionID != model.ConnectionID || models[0].Name != model.Name {
		t.Fatalf("discovery lost connection identity: %v", err)
	}
	model.Name = "Renamed Copilot"
	renamed, err := DiscoverModels(context.Background(), model)
	if err != nil || renamed[0].Key != models[0].Key {
		t.Fatalf("rename changed a session's selected model key: %v", err)
	}
}

func TestSetupLeavesAdvancedFileConfigurationUneditable(t *testing.T) {
	for _, model := range []Configured{
		{Provider: "catalog", ProviderID: "anthropic", BaseURL: "https://private-gateway.example/v1"},
		{Provider: "catalog", ProviderID: "alibaba", Region: "cn-hongkong"},
	} {
		if Editable(model) {
			t.Fatalf("form would drop advanced configuration for %s", model.ProviderID)
		}
	}
}

func TestVertexSetupSelectsModelsCompatibleWithAuthentication(t *testing.T) {
	for _, mode := range []string{"apiKey", "default", "accessToken"} {
		t.Run(mode, func(t *testing.T) {
			input := ConnectionInput{Provider: "catalog", ProviderID: "google-vertex", CredentialMode: mode}
			switch mode {
			case "apiKey":
				input.APIKey = "express-key"
			case "default":
				input.Project = "project"
			case "accessToken":
				input.Project = "project"
				input.AccessToken = "token"
			}
			raw, err := ChangeConnection(context.Background(), Catalog{}, false, http.MethodPost, input)
			if err != nil {
				t.Fatal(err)
			}
			dir := t.TempDir()
			_ = os.Chmod(dir, 0700)
			catalog, err := Save(dir, raw)
			if err != nil {
				t.Fatal(err)
			}
			protocols := map[string]bool{}
			for _, entry := range catalog.Models {
				if entry.ConnectionOnly() {
					continue
				}
				model, _, err := catalog.Resolve(entry.Key)
				if err != nil {
					t.Fatal(err)
				}
				protocols[model.Provider] = true
				if mode == "apiKey" && (model.Provider != "vertex-gemini" || !model.VertexAPIKey) {
					t.Fatalf("incompatible model exposed in express mode: %s", entry.ID)
				}
			}
			if len(catalog.Models) < 2 {
				t.Fatal("missing inventory")
			}
			if mode != "apiKey" && (!protocols["vertex-gemini"] || !protocols["vertex-anthropic"] || !protocols["openai-chat"]) {
				t.Fatalf("Vertex connection is missing a model family: %v", protocols)
			}
		})
	}
}

func TestVertexAuthenticationChangeLeavesModelChoiceUnavailable(t *testing.T) {
	ctx := context.Background()
	input := ConnectionInput{Provider: "catalog", ProviderID: "google-vertex", Project: "test-project", Location: "us-central1", CredentialMode: "default"}
	var claude string
	for _, id := range provider.CatalogTextModelIDs(input.ProviderID) {
		if strings.HasPrefix(id, "claude-") {
			claude = id
			break
		}
	}
	if claude == "" {
		t.Fatal("fixture lacks a Claude model")
	}
	input.IDs = []string{claude}
	raw, err := ChangeConnection(ctx, Catalog{}, false, http.MethodPost, input)
	if err != nil {
		t.Fatal(err)
	}
	original := raw.Models[0]
	input.IDs = nil
	input.Key, input.CredentialMode, input.APIKey = original.Key, "apiKey", "express-key"
	updated, err := ChangeConnection(ctx, raw, true, http.MethodPut, input)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	_ = os.Chmod(dir, 0700)
	loaded, err := Save(dir, updated)
	if err != nil || updated.Models[0].ConnectionID != original.ConnectionID || loaded.Default != original.Key || len(loaded.Public()) == 0 {
		t.Fatalf("connection or saved choice lost: %v", err)
	}
	if _, _, err := loaded.ResolveEnabled(loaded.Default); err == nil {
		t.Fatal("unsupported model still executable")
	}
}

func TestCustomProviderClearManualModelsRestoresAutomaticDiscovery(t *testing.T) {
	ctx := context.Background()
	input := ConnectionInput{
		Provider: "openai-chat", ProviderID: "custom", Name: "Custom Gateway",
		BaseURL: "http://127.0.0.1:1/v1", CredentialMode: "bearer", APIKey: "secret",
		IDs: []string{"manual-a", "manual-b"},
	}
	raw, err := ChangeConnection(ctx, Catalog{}, false, http.MethodPost, input)
	if err != nil {
		t.Fatal(err)
	}
	if len(raw.Models) != 2 || raw.Models[0].ID != "manual-a" || raw.Models[1].ID != "manual-b" {
		t.Fatalf("unexpected initial manual models: %+v", raw.Models)
	}
	connID := raw.Models[0].ConnectionID
	edit := input
	edit.Key = raw.Models[0].Key
	edit.IDs = nil
	// Without ClearManualModels, an edit that omits IDs preserves existing manual models.
	kept, err := ChangeConnection(ctx, raw, true, http.MethodPut, edit)
	if err != nil {
		t.Fatal(err)
	}
	if len(kept.Models) != 2 || kept.Models[0].ConnectionID != connID || kept.Models[0].ID != "manual-a" {
		t.Fatalf("expected existing manual models to stay intact without ClearManualModels: %+v", kept.Models)
	}
	// With ClearManualModels, editing back to automatic discovery clears manual IDs into a standalone connection.
	edit.ClearManualModels = true
	cleared, err := ChangeConnection(ctx, kept, true, http.MethodPut, edit)
	if err != nil {
		t.Fatal(err)
	}
	if len(cleared.Models) != 1 || cleared.Models[0].ConnectionID != connID || cleared.Models[0].ID != "" {
		t.Fatalf("expected standalone automatic connection after ClearManualModels, got %+v", cleared.Models)
	}
	if cleared.Default != "" {
		t.Fatalf("expected removed manual default to clear, got %q", cleared.Default)
	}
}

func TestCustomProviderPreservesAndPromotesDiscoveredDefaultPins(t *testing.T) {
	ctx := context.Background()
	input := ConnectionInput{
		Provider: "openai-chat", ProviderID: "custom", Name: "Custom Gateway",
		BaseURL: "http://127.0.0.1:1/v1", CredentialMode: "bearer", APIKey: "secret",
	}
	raw, err := ChangeConnection(ctx, Catalog{}, false, http.MethodPost, input)
	if err != nil {
		t.Fatal(err)
	}
	anchor := raw.Models[0]
	discovered := anchor.DiscoveryTemplate().WithInventoryModel(InventoryModel{ID: "discovered-model", status: "active", discoverySource: "provider"})
	pinned, err := SelectDefault(raw, Catalog{Models: []Configured{discovered}}, discovered.Key)
	if err != nil {
		t.Fatalf("SelectDefault(discovered): %v", err)
	}
	if len(pinned.Models) != 2 || IsDiscoveredDefaultPin(pinned.Models[0]) || !IsDiscoveredDefaultPin(pinned.Models[1]) {
		t.Fatalf("unexpected pin classification: %+v", pinned.Models)
	}

	// Renaming an auto-discovered connection with ClearManualModels keeps its anchor and active discovered default pin.
	edit := input
	edit.Key, edit.Name, edit.APIKey, edit.ClearManualModels = anchor.Key, "Renamed Gateway", "", true
	renamed, err := ChangeConnection(ctx, pinned, true, http.MethodPut, edit)
	if err != nil {
		t.Fatalf("rename auto-discovered connection: %v", err)
	}
	if len(renamed.Models) != 2 || renamed.Models[0].Key != anchor.Key || renamed.Models[0].ID != "" || renamed.Models[1].Key != discovered.Key || !IsDiscoveredDefaultPin(renamed.Models[1]) || renamed.Default != discovered.Key {
		t.Fatalf("auto-discovered edit lost anchor or default pin: default=%q models=%+v", renamed.Default, renamed.Models)
	}

	// Adding a different manual model retains the active discovered default pin alongside manual IDs.
	edit.ClearManualModels = false
	edit.IDs = []string{"manual-a"}
	mixed, err := ChangeConnection(ctx, renamed, true, http.MethodPut, edit)
	if err != nil {
		t.Fatalf("add manual model alongside discovered default: %v", err)
	}
	if len(mixed.Models) != 2 || mixed.Models[0].ID != "manual-a" || IsDiscoveredDefaultPin(mixed.Models[0]) || mixed.Models[1].Key != discovered.Key || !IsDiscoveredDefaultPin(mixed.Models[1]) || mixed.Default != discovered.Key {
		t.Fatalf("mixed connection lost manual row or discovered pin: default=%q models=%+v", mixed.Default, mixed.Models)
	}

	// Editing a mixed connection back to automatic discovery clears manual IDs, restores an anchor, and preserves the active discovered default pin.
	edit.Key, edit.IDs, edit.ClearManualModels = mixed.Models[0].Key, nil, true
	backToAuto, err := ChangeConnection(ctx, mixed, true, http.MethodPut, edit)
	if err != nil {
		t.Fatalf("clear manual models on mixed connection: %v", err)
	}
	if len(backToAuto.Models) != 2 || backToAuto.Models[0].ID != "" || IsDiscoveredDefaultPin(backToAuto.Models[0]) || backToAuto.Models[1].Key != discovered.Key || !IsDiscoveredDefaultPin(backToAuto.Models[1]) || backToAuto.Default != discovered.Key {
		t.Fatalf("mixed -> auto edit lost anchor or discovered pin: default=%q models=%+v", backToAuto.Default, backToAuto.Models)
	}

	// Explicitly saving the discovered model ID as manual promotes it to a non-pin manual key and preserves the default choice.
	edit.Key, edit.IDs, edit.ClearManualModels = backToAuto.Models[0].Key, []string{"manual-b", "discovered-model"}, false
	promoted, err := ChangeConnection(ctx, backToAuto, true, http.MethodPut, edit)
	if err != nil {
		t.Fatalf("promote discovered pin ID to manual model: %v", err)
	}
	if len(promoted.Models) != 2 || promoted.Models[0].ID != "manual-b" || promoted.Models[1].ID != "discovered-model" {
		t.Fatalf("unexpected promoted manual models: %+v", promoted.Models)
	}
	if IsDiscoveredDefaultPin(promoted.Models[1]) || promoted.Models[1].Key == discovered.Key {
		t.Fatalf("explicit manual ID kept discovered pin key: %+v", promoted.Models[1])
	}
	if promoted.Default != promoted.Models[1].Key {
		t.Fatalf("expected default to migrate to promoted manual key %q, got %q", promoted.Models[1].Key, promoted.Default)
	}
}
