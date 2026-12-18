package provider

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"testing"

	modelcfg "vista/internal/model"
	"vista/internal/testcatalog"
)

func useExplicitReasoningCatalog(t *testing.T) {
	t.Helper()
	original := CurrentModelCatalog()
	t.Cleanup(original.Activate)
	testcatalog.Install(t, LoadModelCatalog)
}

func TestExplicitReasoningControlsReachWire(t *testing.T) {
	useExplicitReasoningCatalog(t)
	cases := []struct {
		provider, protocol, id, choice string
		want                           string
		absent                         []string
	}{
		{"anthropic", "anthropic", "claude-haiku-4-5", "budget:8192", `{"thinking":{"type":"enabled","budget_tokens":8192}}`, []string{"reasoning_effort", "output_config"}},
		{"google", "gemini", "gemini-2.5-flash", "budget:24576", `{"generationConfig":{"thinkingConfig":{"thinkingBudget":24576}}}`, []string{"reasoning_effort"}},
		{"google", "gemini", "gemini-2.5-flash", "off", `{"generationConfig":{"thinkingConfig":{"thinkingBudget":0}}}`, []string{"reasoning_effort"}},
		{"google", "gemini", "gemini-2.5-flash", "on", `{"generationConfig":{"thinkingConfig":{"thinkingBudget":-1}}}`, []string{"reasoning_effort"}},
		{"minimax", "openai-chat", "MiniMax-M3", "off", `{"thinking":{"type":"disabled"}}`, []string{"reasoning_effort", "thinking_budget"}},
		{"minimax", "openai-chat", "MiniMax-M3", "on", `{"thinking":{"type":"adaptive"}}`, []string{"reasoning_effort", "thinking_budget"}},
		{"minimax", "anthropic", "MiniMax-M3", "off", `{"thinking":{"type":"disabled"}}`, []string{"reasoning_effort", "output_config"}},
		{"minimax", "anthropic", "MiniMax-M3", "on", `{"thinking":{"type":"adaptive"}}`, []string{"reasoning_effort", "output_config"}},
		{"opencode-go", "anthropic", "qwen3.7-plus", "budget:8192", `{"thinking":{"type":"enabled","budget_tokens":8192}}`, []string{"reasoning_effort"}},
	}
	for _, tc := range cases {
		t.Run(tc.provider+"/"+tc.id+"/"+tc.choice, func(t *testing.T) {
			var captured map[string]any
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if err := json.NewDecoder(r.Body).Decode(&captured); err != nil {
					t.Error(err)
				}
				http.Error(w, "fixture ends after request encoding", http.StatusBadRequest)
			}))
			defer upstream.Close()
			model := modelcfg.Model{Provider: tc.protocol, ProviderID: tc.provider, ID: tc.id, BaseURL: upstream.URL, APIKey: "fixture", OutputLimit: 65536}
			if err := ApplyReasoningEffort(&model, tc.choice); err != nil {
				t.Fatal(err)
			}
			if got := ModelReasoningEffort(model); got != tc.choice {
				t.Fatalf("display choice=%s, want %s", got, tc.choice)
			}
			_, _ = ModelTurn(context.Background(), model, []ChatMessage{{Role: "user", Content: "hello"}}, nil)
			if captured == nil {
				t.Fatal("request did not reach the simulated provider")
			}
			var want map[string]any
			_ = json.Unmarshal([]byte(tc.want), &want)
			assertRequestSubset(t, captured, want)
			for _, field := range tc.absent {
				if _, exists := captured[field]; exists {
					t.Errorf("unexpected %s in %v", field, captured)
				}
			}
		})
	}
}

func TestReasoningBudgetsUsePublishedBoundsAndTransportLimits(t *testing.T) {
	useExplicitReasoningCatalog(t)
	for _, tc := range []struct {
		provider, protocol, id, invalid string
		wantMax                         string
	}{
		{"google", "gemini", "gemini-2.5-flash", "budget:32768", "budget:24576"},
		{"anthropic", "anthropic", "claude-haiku-4-5", "budget:32768", "budget:16000"},
	} {
		model := modelcfg.Model{Provider: tc.protocol, ProviderID: tc.provider, ID: tc.id, OutputLimit: 65536}
		choices := SessionReasoningOptions(model)
		if choices[len(choices)-1] != tc.wantMax {
			t.Fatalf("%s maximum=%v", tc.id, choices)
		}
		if err := ApplyReasoningEffort(&model, tc.invalid); err == nil {
			t.Fatalf("%s accepted %s", tc.id, tc.invalid)
		}
	}
	model := modelcfg.Model{Provider: "anthropic", ProviderID: "anthropic", ID: "claude-haiku-4-5", OutputLimit: 1000}
	if choices := SessionReasoningOptions(model); len(choices) != 0 {
		t.Fatalf("budget presets exceed the request's output limit: %v", choices)
	}
}

func TestModelsDevReasoningDecodePreservesControlsAndExplicitDefaults(t *testing.T) {
	source := rewriteModelsDevSource(t, modelsDevTestSource, func(rows map[string]map[string]modelsDevModel) {
		row := rows["opencode"]["deepseek-v4.1-flash-free"]
		minimum, maximum := 0, 24576
		row.ReasoningOptions = []ReasoningOption{{Type: "effort", Values: []string{"none", "", "low", "max", "persistent"}}, {Type: "toggle"}, {Type: "budget_tokens", Min: &minimum, Max: &maximum}}
		rows["opencode"][row.ID] = row
		row = rows["opencode"]["big-pickle"]
		row.ReasoningOptions = []ReasoningOption{{Type: "effort", Values: []string{"persistent"}}, {Type: "toggle"}}
		rows["opencode"][row.ID] = row
	})
	// A null entry is the source's explicit provider-default option.
	source = strings.Replace(source, `"values":["none","","low","max","persistent"]`, `"values":["none",null,"low","max","persistent"]`, 1)
	catalog := testModelsDevCatalog(t, source)
	row := catalog.Providers["opencode"]["deepseek-v4.1-flash-free"]
	if len(row.ReasoningOptions) != 3 || !slices.Equal(row.ReasoningOptions[0].Values, []string{"none", "default", "low", "max"}) || *row.ReasoningOptions[2].Min != 0 || *row.ReasoningOptions[2].Max != 24576 {
		t.Fatalf("lost published controls: %+v", row.ReasoningOptions)
	}
	row = catalog.Providers["opencode"]["big-pickle"]
	if !row.Reasoning || row.Thinking != nil || len(row.ReasoningOptions) != 1 || row.ReasoningOptions[0].Type != "toggle" {
		t.Fatalf("unsupported efforts suppressed the model or its other controls: %+v", row)
	}
	for _, options := range [][]ReasoningOption{
		{{Type: "budget_tokens", Min: new(100), Max: new(99)}},
		{{Type: "budget_tokens", Min: new(-2)}},
		{{Type: "toggle"}, {Type: "toggle"}},
	} {
		if err := validateReasoningOptions(options); err == nil {
			t.Fatalf("invalid controls accepted: %+v", options)
		}
	}
}

func TestLegacyModelsDevCacheRefreshesControlsDespiteSavedETag(t *testing.T) {
	current := testModelsDevCatalog(t, modelsDevTestSource)
	current.Schema = 0
	current.ETags = map[string]string{modelsDevCatalogURL: `"old-shape"`}
	client := &http.Client{Transport: catalogTestTransport(func(r *http.Request) (*http.Response, error) {
		if r.Header.Get("If-None-Match") != "" {
			t.Error("legacy cache reused an ETag for incompletely parsed metadata")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(modelsDevTestSource)), Header: http.Header{}}, nil
	})}
	next, _, err := downloadModelsDevCatalog(context.Background(), client, modelsDevCatalogURL, current)
	if err != nil || next.Schema != modelsDevSchema {
		t.Fatalf("legacy cache was not refreshed: %v", err)
	}
}

func TestReasoningControlsSurviveSaveAndReload(t *testing.T) {
	useExplicitReasoningCatalog(t)
	before, _ := CatalogModelMetadata("google", "gemini-2.5-flash")
	dir := t.TempDir()
	if err := CurrentModelCatalog().Save(dir); err != nil {
		t.Fatal(err)
	}
	if err := LoadModelCatalog(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	if err := LoadModelCatalog(dir); err != nil {
		t.Fatal(err)
	}
	after, _ := CatalogModelMetadata("google", "gemini-2.5-flash")
	if !reflect.DeepEqual(before.ReasoningOptions, after.ReasoningOptions) || *after.ReasoningOptions[1].Min != 0 || *after.ReasoningOptions[1].Max != 24576 {
		t.Fatalf("lost persisted controls: %+v", after.ReasoningOptions)
	}
	*after.ReasoningOptions[1].Max = 1
	fresh, _ := CatalogModelMetadata("google", "gemini-2.5-flash")
	if *fresh.ReasoningOptions[1].Max != 24576 {
		t.Fatal("returned reasoning bounds mutated the installed snapshot")
	}
}

func TestDefaultReasoningClearsPreviousRequestControls(t *testing.T) {
	original := CurrentModelCatalog()
	t.Cleanup(original.Activate)
	dev := testModelsDevCatalog(t, strings.Replace(modelsDevTestSource, `"low","high","max"`, `"max","low",null,"none"`, 1))
	data, _ := json.Marshal(modelCatalogFileFromModelsDev(dev, "", nil, ""))
	catalog, err := decodeModelCatalog(data)
	if err != nil {
		t.Fatal(err)
	}
	catalog.Activate()
	model := modelcfg.Model{Provider: "openai-chat", ProviderID: "opencode", ID: "deepseek-v4.1-flash-free"}
	if got := SessionReasoningOptions(model); !slices.Equal(got, []string{"default", "none", "low", "max"}) {
		t.Fatalf("default disrupted highest reasoning choice: %v", got)
	}
	if err := ApplyReasoningEffort(&model, "none"); err != nil || model.ReasoningEffort != "none" {
		t.Fatalf("explicit none did not reach the wire setting: %v", err)
	}
	model.Effort, model.ThinkingLevel = "high", "high"
	model.Thinking = &modelcfg.ThinkingOption{Type: "adaptive"}
	model.EnableThinking, model.ThinkingBudget = new(true), new(8192)
	model.OpenRouter = &modelcfg.OpenRouterOptions{Reasoning: &modelcfg.OpenRouterReasoning{Effort: "high"}}
	if err := ApplyReasoningEffort(&model, "default"); err != nil {
		t.Fatal(err)
	}
	if ModelReasoningEffort(model) != "default" || model.ChatReasoningOverride || model.Thinking != nil || model.EnableThinking != nil || model.ThinkingBudget != nil || model.OpenRouter.Reasoning != nil || model.ReasoningEffort != "" || model.Effort != "" || model.ThinkingLevel != "" {
		t.Fatal("provider default retained previous request reasoning settings")
	}
}

func TestSection4DeduplicatesRedundantDisableControls(t *testing.T) {
	original := CurrentModelCatalog()
	t.Cleanup(original.Activate)
	dev := testModelsDevCatalog(t, `{
		"google":{"id":"google","models":{
			"gemini-2.5-flash":{"id":"gemini-2.5-flash","name":"Gemini 2.5 Flash","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"limit":{"context":1048576,"output":65536},"reasoning_options":[{"type":"toggle"},{"type":"budget_tokens","min":0,"max":24576}]},
			"gemini-budget-only":{"id":"gemini-budget-only","name":"Budget Only","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"limit":{"context":1048576,"output":65536},"reasoning_options":[{"type":"budget_tokens","min":0,"max":24576}]}
		}},
		"alibaba":{"id":"alibaba","models":{
			"qwen3.8-max":{"id":"qwen3.8-max","name":"Qwen 3.8 Max","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"limit":{"context":256000,"output":65536},"reasoning_options":[{"type":"toggle"},{"type":"budget_tokens","min":0,"max":262144},{"type":"effort","values":["none","off","low","high"]}]}
		}},
		"openrouter":{"id":"openrouter","models":{
			"test/toggle-and-none":{"id":"test/toggle-and-none","name":"Toggle And None","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"reasoning_options":[{"type":"toggle"},{"type":"effort","values":["none","off","low","high"]}]}
		}},
		"merge-gateway":{"id":"merge-gateway","models":{
			"test/no-toggle-transport":{"id":"test/no-toggle-transport","name":"No Toggle Transport","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"reasoning_options":[{"type":"toggle"},{"type":"effort","values":["none","low","high"]}]}
		}}
	}`)
	data, _ := json.Marshal(modelCatalogFileFromModelsDev(dev, "", nil, ""))
	catalog, err := decodeModelCatalog(data)
	if err != nil {
		t.Fatal(err)
	}
	catalog.Activate()

	// Gemini 2.5 Flash: toggle emits "off"/"on", so redundant "budget:0" is omitted.
	gem := modelcfg.Model{Provider: "gemini", ProviderID: "google", ID: "gemini-2.5-flash", OutputLimit: 65536}
	gemOpts := SessionReasoningOptions(gem)
	if slices.Contains(gemOpts, "budget:0") || !slices.Contains(gemOpts, "off") || !slices.Contains(gemOpts, "budget:1024") {
		t.Fatalf("gemini-2.5-flash retained duplicate budget:0 or lost controls: %v", gemOpts)
	}
	if err := ApplyReasoningEffort(&gem, "off"); err != nil || gem.ThinkingBudget == nil || *gem.ThinkingBudget != 0 {
		t.Fatalf("gemini-2.5-flash off did not set thinkingBudget=0: %+v err=%v", gem, err)
	}

	// Without toggle, budget:0 remains available as the only disable path.
	gemBudgetOnly := modelcfg.Model{Provider: "gemini", ProviderID: "google", ID: "gemini-budget-only", OutputLimit: 65536}
	if opts := SessionReasoningOptions(gemBudgetOnly); !slices.Contains(opts, "budget:0") {
		t.Fatalf("budget-only model lost budget:0: %v", opts)
	}

	// Alibaba with toggle + budget(min:0) + effort(none,off,low,high):
	// single "off", no "budget:0", no "none", no duplicate "off"; "off" sets enable_thinking=false.
	ali := modelcfg.Model{Provider: "openai-chat", ProviderID: "alibaba", ID: "qwen3.8-max", OutputLimit: 65536}
	aliOpts := SessionReasoningOptions(ali)
	if slices.Contains(aliOpts, "budget:0") || slices.Contains(aliOpts, "none") {
		t.Fatalf("alibaba retained redundant disable choices: %v", aliOpts)
	}
	offCount := 0
	for _, opt := range aliOpts {
		if opt == "off" {
			offCount++
		}
	}
	if offCount != 1 {
		t.Fatalf("expected exactly one off choice on alibaba, got %v", aliOpts)
	}
	if err := ApplyReasoningEffort(&ali, "off"); err != nil || ali.EnableThinking == nil || *ali.EnableThinking {
		t.Fatalf("alibaba off did not apply toggle disable: %+v err=%v", ali, err)
	}

	// OpenRouter with toggle + effort(none,off,low,high): single "off" routes through toggle.
	or := modelcfg.Model{Provider: "openai-chat", ProviderID: "openrouter", ID: "test/toggle-and-none"}
	orOpts := SessionReasoningOptions(or)
	if !slices.Equal(orOpts, []string{"off", "on", "low", "high"}) {
		t.Fatalf("openrouter toggle+effort choices = %v, want [off on low high]", orOpts)
	}
	if err := ApplyReasoningEffort(&or, "off"); err != nil || or.OpenRouter == nil || or.OpenRouter.Reasoning == nil || or.OpenRouter.Reasoning.Enabled == nil || *or.OpenRouter.Reasoning.Enabled {
		t.Fatalf("openrouter off did not apply toggle disable: %+v err=%v", or, err)
	}

	// Provider without toggle transport keeps effort "none".
	mg := modelcfg.Model{Provider: "openai-chat", ProviderID: "merge-gateway", ID: "test/no-toggle-transport"}
	if opts := SessionReasoningOptions(mg); !slices.Equal(opts, []string{"none", "low", "high"}) {
		t.Fatalf("non-toggle transport dropped effort none: %v", opts)
	}
}

func TestModelsDevControlsApplyByModel(t *testing.T) {
	original := CurrentModelCatalog()
	t.Cleanup(original.Activate)
	dev := testModelsDevCatalog(t, `{"fixture":{"id":"fixture","models":{
		"native":{"id":"native","name":"Native","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"reasoning_options":[{"type":"effort","values":["low","high"]}]},
		"empty":{"id":"empty","name":"Empty","reasoning":true,"modalities":{"input":["text"],"output":["text"]}},
		"disabled":{"id":"disabled","name":"Disabled","reasoning":false,"modalities":{"input":["text"],"output":["text"]}}
	}}}`)
	data, err := json.Marshal(modelCatalogFileFromModelsDev(dev, "", nil, ""))
	if err != nil {
		t.Fatal(err)
	}
	catalog, err := decodeModelCatalog(data)
	if err != nil {
		t.Fatal(err)
	}
	catalog.Activate()
	check := func(t *testing.T) {
		t.Helper()
		for _, tc := range []struct {
			id   string
			want []string
			wire string
		}{
			{"native", []string{"low", "high"}, "high"},
			{"empty", nil, ""},
			{"disabled", nil, ""},
			{"native-free", nil, ""},
		} {
			for _, providerID := range []string{"fixture", "custom", ""} {
				model := modelcfg.Model{Provider: "openai-chat", ProviderID: providerID, ID: tc.id}
				want := tc.want
				if providerID != "fixture" && len(want) > 0 {
					want = append([]string{"default"}, want...)
				}
				if got := SessionReasoningOptions(model); !slices.Equal(got, want) {
					t.Errorf("%s/%s controls=%v, want %v", providerID, tc.id, got, want)
				}
				err := ApplyReasoningEffort(&model, "high")
				if tc.wire == "" {
					if err == nil {
						t.Errorf("%s/%s filled a missing models.dev control", providerID, tc.id)
					}
				} else if err != nil || model.ReasoningEffort != tc.wire {
					t.Errorf("%s/%s wire effort=%s, want %s, error=%v", providerID, tc.id, model.ReasoningEffort, tc.wire, err)
				}
			}
		}
	}
	t.Run("active", check)
	dir := t.TempDir()
	if err := catalog.Save(dir); err != nil {
		t.Fatal(err)
	}
	original.Activate()
	if err := LoadModelCatalog(dir); err != nil {
		t.Fatal(err)
	}
	t.Run("reloaded", check)
}

func TestDiscoveredReasoningLevelsReachProviderLiterally(t *testing.T) {
	levels := []string{"off", "low", "high", "max"}
	model := modelcfg.Model{Provider: "openai-chat", ProviderID: "refuseless", ID: "deepseek-v4.1-flash-fast", APIKey: "fixture",
		DiscoveredReasoning: &modelcfg.ReasoningCapabilities{Supported: true, Options: []modelcfg.ReasoningOption{{Type: "effort", Values: levels}}}}
	if got := SessionReasoningOptions(model); !slices.Equal(got, levels) {
		t.Fatalf("official levels = %v, want %v", got, levels)
	}
	for _, level := range []string{"medium", "xhigh"} {
		if err := ApplyReasoningEffort(&model, level); err == nil {
			t.Fatalf("accepted a non-advertised alias %q", level)
		}
	}
	for _, level := range []string{"off", "high"} {
		captured := make(chan map[string]any, 1)
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Error(err)
			}
			captured <- body
			http.Error(w, "fixture ends after request encoding", http.StatusBadRequest)
		}))
		model.BaseURL = upstream.URL
		if err := ApplyReasoningEffort(&model, level); err != nil {
			upstream.Close()
			t.Fatal(err)
		}
		_, err := ModelTurn(t.Context(), model, []ChatMessage{{Role: "user", Content: "hello"}}, nil)
		upstream.Close()
		select {
		case body := <-captured:
			if body["reasoning_effort"] != level || body["thinking"] != nil || body["enable_thinking"] != nil {
				t.Fatalf("native effort %q was rewritten: %#v", level, body)
			}
		default:
			t.Fatalf("did not reach the provider fixture: %v", err)
		}
	}
}

func TestModelsDevParserUpgradeDoesNotRequireMassChangeConfirmation(t *testing.T) {
	current := testModelsDevCatalog(t, modelsDevTestSource)
	current.Schema = 0
	base := current.Providers["opencode"]["gpt-6.1-sol"]
	current.Providers = map[string]map[string]CatalogModel{"opencode": {}}
	candidate := &modelsDevCatalog{Schema: modelsDevSchema, Providers: map[string]map[string]CatalogModel{"opencode": {}}}
	for i := range 12 {
		id := string(rune('a' + i))
		row := base
		row.ReasoningOptions = nil
		current.Providers["opencode"][id] = row
		candidate.Providers["opencode"][id] = base
	}
	current.ModelCount, candidate.ModelCount = 12, 12
	if changes := modelsDevChangesToConfirm(current, candidate); len(changes) != 0 {
		t.Fatalf("parser upgrade counted new fields as upstream mass edits: %v", changes)
	}
	current.Schema = modelsDevSchema
	for id, row := range candidate.Providers["opencode"] {
		current.Providers["opencode"][id] = row
	}
	row := base
	row.ReasoningOptions = []ReasoningOption{{Type: "toggle"}, {Type: "budget_tokens", Min: new(128), Max: new(24576)}}
	current.Providers["opencode"]["b"] = row
	row.ReasoningOptions = []ReasoningOption{{Type: "budget_tokens", Min: new(128), Max: new(8192)}}
	candidate.Providers["opencode"]["b"] = row
	if changes := modelsDevChangesToConfirm(current, candidate); len(changes) != 1 || changes[0].ModelID != "b" || changes[0].Field != "reasoningOptions" {
		t.Fatalf("budget/toggle loss escaped confirmation: %v", changes)
	}
}
