package modelcatalog

import (
	"fmt"
	"os"
	"strings"
	"testing"

	"vista/internal/configstore"
	modelcfg "vista/internal/model"
	"vista/internal/provider"
)

func TestSelectDefaultReusesAndPrunesDiscoveredPinsWhileKeepingAnchorStable(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	snapshot := provider.CurrentModelCatalog()
	googleIDs := snapshot.TextModelIDs("google")
	if len(googleIDs) < 2 {
		t.Fatalf("expected at least 2 catalog models for google, got %d", len(googleIDs))
	}
	googlePlaceholder := Configured{
		Key:          "google-connection",
		ConnectionID: "google-conn-id",
		Name:         "Google Gemini",
		Provider:     "catalog",
		ProviderID:   "google",
		APIKey:       "fixture-google-key",
	}
	customExplicit := Configured{
		Key:            "custom-explicit",
		ConnectionID:   "custom-conn-id",
		Name:           "Custom Gateway",
		Provider:       "openai-chat",
		ProviderID:     "custom",
		BaseURL:        "https://gateway.example.test/v1",
		Authentication: "bearer",
		APIKey:         "fixture-custom-key",
		ID:             "explicit-model",
	}
	raw := Catalog{
		Default: customExplicit.Key,
		Models:  []Configured{googlePlaceholder, customExplicit},
	}

	buildLive := func(current Catalog) (Catalog, string, string, string, string) {
		t.Helper()
		live, err := projectSavedCatalog(dir, current, snapshot)
		if err != nil {
			t.Fatalf("projectSavedCatalog: %v", err)
		}
		var g1Key, g2Key string
		for _, m := range live.Models {
			if m.ConnectionID == googlePlaceholder.ConnectionID && m.Available() {
				if m.ID == googleIDs[0] {
					g1Key = m.Key
				} else if m.ID == googleIDs[1] {
					g2Key = m.Key
				}
			}
		}
		if g1Key == "" || g2Key == "" {
			t.Fatalf("missing expanded google models: g1=%q g2=%q", g1Key, g2Key)
		}
		template := customExplicit.DiscoveryTemplate()
		d1 := template.WithInventoryModel(InventoryModel{ID: "discovered-one", status: "active", discoverySource: "provider"})
		d2 := template.WithInventoryModel(InventoryModel{ID: "discovered-two", status: "active", discoverySource: "provider"})
		live.Models = append(live.Models, d1, d2)
		return live, g1Key, g2Key, d1.Key, d2.Key
	}

	// 1. Selecting a catalog-expanded default appends one discovered pin while
	//    keeping the ConnectionOnly() anchor key intact.
	live, g1Key, g2Key, d1Key, d2Key := buildLive(raw)
	updated, err := SelectDefault(raw, live, g1Key)
	if err != nil {
		t.Fatalf("SelectDefault(google #1): %v", err)
	}
	if SavedEntryCount(updated) != 3 || updated.Default != g1Key || updated.Models[0].Key != googlePlaceholder.Key || !updated.Models[0].ConnectionOnly() {
		t.Fatalf("unexpected state after google #1: saved=%d default=%q anchor=%+v", SavedEntryCount(updated), updated.Default, updated.Models[0])
	}
	if _, err := Save(dir, updated); err != nil {
		t.Fatalf("Save after google #1: %v", err)
	}
	reloaded, err := Load(dir)
	if err != nil {
		t.Fatalf("Load after google #1: %v", err)
	}
	if resolved, key, err := reloaded.Resolve(""); err != nil || key != g1Key || resolved.ID != googleIDs[0] {
		t.Fatalf("reloaded default mismatch: key=%q id=%q err=%v", key, resolved.ID, err)
	}

	// 2. Switching to another discovered model on the same connection reuses the pin in place.
	live, _, g2Key, d1Key, d2Key = buildLive(updated)
	updated, err = SelectDefault(updated, live, g2Key)
	if err != nil {
		t.Fatalf("SelectDefault(google #2): %v", err)
	}
	if SavedEntryCount(updated) != 3 || updated.Default != g2Key || updated.Models[0].Key != googlePlaceholder.Key || updated.Models[2].ID != googleIDs[1] {
		t.Fatalf("second google switch accumulated rows or mutated anchor: saved=%d default=%q models=%+v", SavedEntryCount(updated), updated.Default, updated.Models)
	}

	// 3. Switching to a discovered model on another connection prunes Google's stale pin
	//    so total saved entries remain bounded at N + 1.
	live, _, _, d1Key, d2Key = buildLive(updated)
	updated, err = SelectDefault(updated, live, d1Key)
	if err != nil {
		t.Fatalf("SelectDefault(custom discovered #1): %v", err)
	}
	if SavedEntryCount(updated) != 3 || updated.Default != d1Key || updated.Models[0].Key != googlePlaceholder.Key {
		t.Fatalf("switching across connections leaked prior pin: saved=%d default=%q models=%+v", SavedEntryCount(updated), updated.Default, updated.Models)
	}

	// 4. Switching to another discovered model on that same custom connection reuses the pin in place.
	live, _, _, _, d2Key = buildLive(updated)
	updated, err = SelectDefault(updated, live, d2Key)
	if err != nil {
		t.Fatalf("SelectDefault(custom discovered #2): %v", err)
	}
	if SavedEntryCount(updated) != 3 || updated.Default != d2Key {
		t.Fatalf("switching between discovered pins leaked a row: saved=%d default=%q", SavedEntryCount(updated), updated.Default)
	}

	// 5. Switching away from the discovered pin to the explicit row prunes the stale pin.
	live, _, _, _, _ = buildLive(updated)
	updated, err = SelectDefault(updated, live, customExplicit.Key)
	if err != nil {
		t.Fatalf("SelectDefault(custom explicit): %v", err)
	}
	if SavedEntryCount(updated) != 2 || updated.Default != customExplicit.Key {
		t.Fatalf("stale discovered pin was not pruned: saved=%d default=%q", SavedEntryCount(updated), updated.Default)
	}
}

func TestSelectDefaultReusesCopilotPinWhileKeepingAnchor(t *testing.T) {
	placeholder := Configured{
		Key:          "copilot-connection",
		ConnectionID: "copilot-conn-id",
		Name:         "GitHub Copilot",
		Provider:     "catalog",
		ProviderID:   "github-copilot",
		BaseURL:      "https://api.githubcopilot.com",
		APIKey:       "fixture-copilot-token",
	}
	toolsTrue := true
	toolsFalse := false
	template := placeholder.DiscoveryTemplate()
	claude := template.WithInventoryModel(InventoryModel{
		ID: "claude-sonnet-4", protocol: "anthropic", Tools: &toolsTrue, Context: 200000, status: "active", discoverySource: "github-copilot",
	})
	gpt := template.WithInventoryModel(InventoryModel{
		ID: "gpt-5", protocol: "openai-responses", Tools: &toolsFalse, Context: 128000, status: "active", discoverySource: "github-copilot",
	})
	raw := Catalog{Models: []Configured{placeholder}}
	live := Catalog{Models: []Configured{claude, gpt}}

	first, err := SelectDefault(raw, live, claude.Key)
	if err != nil {
		t.Fatalf("SelectDefault(claude): %v", err)
	}
	if len(first.Models) != 2 || first.Models[0].Key != placeholder.Key || !first.Models[0].ConnectionOnly() || first.Models[1].Provider != "anthropic" || first.Models[1].BaseURL != "https://api.githubcopilot.com/v1" || first.Models[1].Context != 200000 {
		t.Fatalf("unexpected copilot claude pin: %+v", first.Models)
	}
	if err := Validate(first); err != nil {
		t.Fatalf("Validate(claude pin): %v", err)
	}

	second, err := SelectDefault(first, live, gpt.Key)
	if err != nil {
		t.Fatalf("SelectDefault(gpt): %v", err)
	}
	if len(second.Models) != 2 || second.Models[0].Key != placeholder.Key || second.Models[1].Key != gpt.Key || second.Models[1].Provider != "openai-responses" || second.Models[1].BaseURL != "https://api.githubcopilot.com" || second.Models[1].Context != 128000 || second.Models[1].Tools == nil || *second.Models[1].Tools {
		t.Fatalf("unexpected copilot gpt pin: %+v", second.Models)
	}
	if err := Validate(second); err != nil {
		t.Fatalf("Validate(gpt pin): %v", err)
	}
}

func TestSavedModelEntryAndSizeLimits(t *testing.T) {
	if MaxModelSettingsBytes != configstore.MaxModelsBytes {
		t.Fatalf("MaxModelSettingsBytes = %d, configstore.MaxModelsBytes = %d", MaxModelSettingsBytes, configstore.MaxModelsBytes)
	}
	if configstore.MaxModelsBytes != 512<<10 {
		t.Fatalf("configstore.MaxModelsBytes = %d, want %d", configstore.MaxModelsBytes, 512<<10)
	}
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	models := make([]Configured, 0, MaxSavedModelEntries+maxGenerationBindings)
	for i := 0; i < MaxSavedModelEntries; i++ {
		models = append(models, Configured{
			Key:            fmt.Sprintf("custom-%03d", i),
			ConnectionID:   fmt.Sprintf("conn-%03d", i),
			Name:           fmt.Sprintf("Gateway %03d", i),
			Provider:       "openai-chat",
			ProviderID:     "custom",
			BaseURL:        fmt.Sprintf("https://gateway-%03d.example.test/v1/chat/completions/prefix", i),
			Authentication: "bearer",
			APIKey:         fmt.Sprintf("fixture-secret-key-%03d-%s", i, strings.Repeat("a", 80)),
			ID:             fmt.Sprintf("model-%03d", i),
			Disabled:       i > 0,
		})
	}
	models = append(models,
		Configured{Key: "generation-image", Provider: generationProvider, ProviderID: "openai", ID: "img", Generation: &modelcfg.GenerationBinding{Kind: modelcfg.ImageOutput, Connection: "conn-000"}},
		Configured{Key: "generation-video", Provider: generationProvider, ProviderID: "xai", ID: "vid", Generation: &modelcfg.GenerationBinding{Kind: modelcfg.VideoOutput, Connection: "conn-000"}},
		Configured{Key: "generation-decision", Provider: generationProvider, ProviderID: "openai", ID: "dec", Generation: &modelcfg.GenerationBinding{Kind: modelcfg.DecisionOutput, Connection: "conn-000"}},
	)
	full := Catalog{Default: "custom-000", Models: models}
	if SavedEntryCount(full) != MaxSavedModelEntries {
		t.Fatalf("SavedEntryCount = %d, want %d", SavedEntryCount(full), MaxSavedModelEntries)
	}
	if err := Validate(full); err != nil {
		t.Fatalf("Validate at MaxSavedModelEntries failed: %v", err)
	}
	if err := ValidateForSave(dir, full); err != nil {
		t.Fatalf("ValidateForSave at MaxSavedModelEntries failed: %v", err)
	}
	if _, err := Save(dir, full); err != nil {
		t.Fatalf("Save at MaxSavedModelEntries (>32 KiB) failed: %v", err)
	}
	readBack, exists, err := Read(dir)
	if err != nil || !exists || SavedEntryCount(readBack) != MaxSavedModelEntries || len(readBack.Models) != MaxSavedModelEntries+maxGenerationBindings {
		t.Fatalf("Read back full catalog: exists=%t saved=%d total=%d err=%v", exists, SavedEntryCount(readBack), len(readBack.Models), err)
	}

	overflow := full
	overflow.Models = append(append([]Configured(nil), full.Models...), Configured{
		Key:            "custom-overflow",
		ConnectionID:   "conn-overflow",
		Name:           "Overflow",
		Provider:       "openai-chat",
		ProviderID:     "custom",
		BaseURL:        "https://overflow.example.test/v1",
		Authentication: "bearer",
		APIKey:         "fixture-secret",
		ID:             "model-overflow",
	})
	if err := Validate(overflow); err == nil || !strings.Contains(err.Error(), fmt.Sprintf("at most %d", MaxSavedModelEntries)) {
		t.Fatalf("expected overflow validation error for %d entries, got %v", MaxSavedModelEntries, err)
	}

	oversized := Catalog{Default: "big-000", Models: make([]Configured, 0, MaxSavedModelEntries)}
	bigKey := strings.Repeat("k", 4096)
	for i := 0; i < MaxSavedModelEntries; i++ {
		oversized.Models = append(oversized.Models, Configured{
			Key:            fmt.Sprintf("big-%03d", i),
			ConnectionID:   fmt.Sprintf("big-conn-%03d", i),
			Name:           fmt.Sprintf("Big %03d", i),
			Provider:       "openai-chat",
			ProviderID:     "custom",
			BaseURL:        "https://big.example.test/v1",
			Authentication: "bearer",
			APIKey:         bigKey,
			ID:             fmt.Sprintf("model-%03d", i),
		})
	}
	if err := Validate(oversized); err != nil {
		t.Fatalf("oversized catalog should pass structural validation before byte limit check: %v", err)
	}
	if err := ValidateForSave(dir, oversized); err == nil || !strings.Contains(err.Error(), "512 KiB") {
		t.Fatalf("expected 512 KiB ValidateForSave error, got %v", err)
	}
	if _, err := Save(dir, oversized); err == nil || !strings.Contains(err.Error(), "512 KiB") {
		t.Fatalf("expected 512 KiB size error, got %v", err)
	}
	stillSaved, exists, err := Read(dir)
	if err != nil || !exists || stillSaved.Default != full.Default || SavedEntryCount(stillSaved) != MaxSavedModelEntries {
		t.Fatalf("rejected oversized save altered existing catalog: exists=%t default=%q saved=%d err=%v", exists, stillSaved.Default, SavedEntryCount(stillSaved), err)
	}
}
