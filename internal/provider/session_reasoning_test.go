package provider

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"vista/internal/testcatalog"

	modelcfg "vista/internal/model"
)

func TestSessionReasoningReachesProviderPayload(t *testing.T) {
	useExplicitReasoningCatalog(t)
	cases := []struct {
		service, protocol, id, effort string
		expected                      string
	}{
		{"anthropic", "anthropic", "claude-haiku-4-5", "budget:16000", `{"thinking":{"type":"enabled","budget_tokens":16000}}`},
		{"anthropic", "anthropic", "claude-fable-5", "max", `{"thinking":{"type":"adaptive"},"output_config":{"effort":"max"}}`},
		{"anthropic", "anthropic", "claude-opus-4-5", "high", `{"thinking":{"type":"enabled","budget_tokens":16000},"output_config":{"effort":"high"}}`},
		{"google", "gemini", "gemini-2.5-flash", "budget:16384", `{"generationConfig":{"thinkingConfig":{"thinkingBudget":16384}}}`},
		{"google", "gemini", "gemini-flash-latest", "high", `{"generationConfig":{"thinkingConfig":{"thinkingLevel":"HIGH"}}}`},
		{"google-vertex", "vertex-gemini", "gemini-3-flash-preview", "high", `{"generationConfig":{"thinkingConfig":{"thinkingLevel":"HIGH"}}}`},
		{"custom", "gemini", "gemini-flash-latest", "high", `{"generationConfig":{"thinkingConfig":{"thinkingLevel":"HIGH"}}}`},
		{"google", "gemini", "models/gemini-2.5-flash", "budget:16384", `{"generationConfig":{"thinkingConfig":{"thinkingBudget":16384}}}`},
		{"google", "gemini", "gemini-3-flash-preview", "high", `{"generationConfig":{"thinkingConfig":{"thinkingLevel":"HIGH"}}}`},
		{"openrouter", "openai-chat", "openai/gpt-6-luna", "high", `{"reasoning":{"effort":"high"}}`},
		{"deepseek", "openai-chat", "deepseek-flash", "max", `{"thinking":{"type":"enabled"},"reasoning_effort":"max"}`},
		{"minimax", "openai-chat", "MiniMax-M3", "on", `{"thinking":{"type":"adaptive"}}`},
		{"amazon-bedrock", "bedrock", "anthropic.claude-opus-4-6-v1", "max", `{"additionalModelRequestFields":{"thinking":{"type":"adaptive"},"output_config":{"effort":"max"}}}`},
		{"amazon-bedrock", "bedrock", "global.openai.gpt-5.6-luna", "xhigh", `{"additionalModelRequestFields":{"reasoning":{"effort":"xhigh"}}}`},
	}
	for _, tc := range cases {
		t.Run(tc.service+"/"+tc.id, func(t *testing.T) {
			var captured map[string]any
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if err := json.NewDecoder(r.Body).Decode(&captured); err != nil {
					t.Error(err)
				}
				http.Error(w, "fixture ends after request encoding", 400)
			}))
			defer upstream.Close()
			model := modelcfg.Model{Provider: tc.protocol, ProviderID: tc.service, ID: tc.id, APIKey: "fixture", BaseURL: upstream.URL, AWSRegion: "us-east-1", OutputLimit: 65536}
			if tc.protocol == "bedrock" {
				model.APIKey = ""
				model.AWSAccessID = "fixture-id"
				model.AWSSecret = "fixture-secret"
			}
			if tc.service == "custom" {
				model.DiscoveredReasoning = testcatalog.LiveEfforts(tc.effort)
			}
			if err := ApplyReasoningEffort(&model, tc.effort); err != nil {
				t.Fatal(err)
			}
			_, err := ModelTurn(context.Background(), model, []ChatMessage{{Role: "user", Content: "hello"}}, nil)
			if captured == nil {
				t.Fatalf("request was rejected before HTTP: %v", err)
			}
			var expected map[string]any
			_ = json.Unmarshal([]byte(tc.expected), &expected)
			assertRequestSubset(t, captured, expected)
			model.ReasoningDisabled = true
			captured = nil
			_, _ = ModelTurn(context.Background(), model, []ChatMessage{{Role: "user", Content: "title"}}, nil)
			if captured == nil {
				t.Fatal("title request was rejected")
			}
			for _, field := range []string{"thinking", "reasoning_effort", "reasoning", "output_config", "additionalModelRequestFields", "generationConfig"} {
				if _, ok := captured[field]; ok {
					t.Fatalf("lightweight request included reasoning %s", field)
				}
			}
		})
	}
}

func assertRequestSubset(t *testing.T, got, want map[string]any) {
	t.Helper()
	for key, value := range want {
		if object, ok := value.(map[string]any); ok {
			actual, ok := got[key].(map[string]any)
			if !ok {
				t.Fatalf("missing object %s in %v", key, got)
			}
			assertRequestSubset(t, actual, object)
		} else if got[key] != value {
			t.Fatalf("%s=%v, want %v", key, got[key], value)
		}
	}
}

func TestUnsupportedReasoningControlsUseProviderDefaults(t *testing.T) {
	for _, model := range []modelcfg.Model{
		{Provider: "openai-chat", ProviderID: "zai", ID: "glm-4.5"},
		{Provider: "mistral", ProviderID: "mistral", ID: "magistral-medium-latest"},
		{Provider: "gemini", ProviderID: "google", ID: "gemini-2.0-flash"},
	} {
		if len(SessionReasoningOptions(model)) != 0 {
			t.Fatalf("offered unsupported controls for %s", model.ID)
		}
		if err := ApplyReasoningEffort(&model, ""); err != nil {
			t.Fatal(err)
		}
	}
}

func TestSection1And2ProtocolsEncodeReasoningControls(t *testing.T) {
	original := CurrentOMPCatalog()
	t.Cleanup(original.Activate)
	file := ompCatalogFile{
		Source: "oh-my-pi", Revision: "fixture", ModelCount: 1,
		Providers: map[string]map[string]OMPModel{
			"mistral": {"magistral-medium-latest": {Name: "Magistral", API: "openai-completions", Reasoning: true, Input: []string{"text"}}},
		},
	}
	file.ModelsDev = testModelsDevCatalog(t, `{
		"standardcompute":{"id":"standardcompute","models":{
			"openai/gpt-6-luna":{"id":"openai/gpt-6-luna","name":"GPT-6 Luna","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"limit":{"context":400000,"output":50000},"reasoning_options":[{"type":"effort","values":["none","low","medium","high","xhigh","max"]}]},
			"qwen/qwen3.7-flash":{"id":"qwen/qwen3.7-flash","name":"Qwen 3.7 Flash","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"limit":{"context":400000,"output":50000},"reasoning_options":[{"type":"toggle"},{"type":"budget_tokens","max":262144}]}
		}},
		"amazon-bedrock":{"id":"amazon-bedrock","models":{
			"us.amazon.ergo-1.0":{"id":"us.amazon.ergo-1.0","name":"Ergo 1.0","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"reasoning_options":[{"type":"effort","values":["low","medium","high","xhigh","max"]}]},
			"us.amazon.nova-2-lite-v1:0":{"id":"us.amazon.nova-2-lite-v1:0","name":"Nova 2 Lite","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"reasoning_options":[{"type":"toggle"},{"type":"effort","values":["low","medium","high"]}]}
		}},
		"mistral":{"id":"mistral","models":{
			"magistral-medium-latest":{"id":"magistral-medium-latest","name":"Magistral","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"reasoning_options":[{"type":"effort","values":["none","high"]}]},
			"mistral-large-4":{"id":"mistral-large-4","name":"Mistral Large 4","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"reasoning_options":[{"type":"effort","values":["low","medium","high"]}]}
		}},
		"cohere":{"id":"cohere","models":{
			"command-a-plus-05-2026":{"id":"command-a-plus-05-2026","name":"Command A Plus","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"limit":{"context":256000,"output":64000},"reasoning_options":[{"type":"toggle"},{"type":"budget_tokens","min":1}]},
			"north-mini-code-1.0":{"id":"north-mini-code-1.0","name":"North Mini Code","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"reasoning_options":[{"type":"effort","values":["none","high"]}]},
			"cohere-multi-effort":{"id":"cohere-multi-effort","name":"Multi Effort","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"reasoning_options":[{"type":"effort","values":["low","medium","high"]}]}
		}},
		"watsonx":{"id":"watsonx","models":{
			"openai/gpt-oss-120b":{"id":"openai/gpt-oss-120b","name":"GPT-OSS 120B","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"reasoning_options":[{"type":"effort","values":["low","medium","high"]}]}
		}},
		"sap-ai-core":{"id":"sap-ai-core","models":{
			"gpt-5.4":{"id":"gpt-5.4","name":"GPT-5.4","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"reasoning_options":[{"type":"effort","values":["none","low","medium","high","xhigh"]}]},
			"anthropic--claude-4.5-sonnet":{"id":"anthropic--claude-4.5-sonnet","name":"Claude 4.5 Sonnet","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"limit":{"context":200000,"output":64000},"reasoning_options":[{"type":"budget_tokens","min":1024}]},
			"qwen3.7-plus":{"id":"qwen3.7-plus","name":"Qwen 3.7 Plus","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"reasoning_options":[{"type":"toggle"},{"type":"budget_tokens"}]}
		}},
		"vercel":{"id":"vercel","models":{
			"openai/gpt-6-astra":{"id":"openai/gpt-6-astra","name":"GPT-6 Astra","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"reasoning_options":[{"type":"effort","values":["low","medium","high","xhigh","max"]}]},
			"anthropic/claude-opus-5":{"id":"anthropic/claude-opus-5","name":"Claude Opus 5","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"reasoning_options":[{"type":"effort","values":["none","low","medium","high","xhigh","max"]}]},
			"anthropic/claude-opus-4.5":{"id":"anthropic/claude-opus-4.5","name":"Claude Opus 4.5","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"limit":{"context":200000,"output":64000},"reasoning_options":[{"type":"effort","values":["none","low","medium","high"]},{"type":"budget_tokens"}]},
			"anthropic/claude-haiku-4.5":{"id":"anthropic/claude-haiku-4.5","name":"Claude Haiku 4.5","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"limit":{"context":200000,"output":64000},"reasoning_options":[{"type":"toggle"},{"type":"budget_tokens","min":1024}]},
			"google/gemini-4-neon":{"id":"google/gemini-4-neon","name":"Gemini 4 Neon","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"reasoning_options":[{"type":"effort","values":["low","medium","high","xhigh"]}]},
			"google/gemini-2.5-flash":{"id":"google/gemini-2.5-flash","name":"Gemini 2.5 Flash","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"reasoning_options":[{"type":"effort","values":["none","low","medium","high"]},{"type":"budget_tokens"}]},
			"alibaba/qwen3.8-max":{"id":"alibaba/qwen3.8-max","name":"Qwen 3.8 Max","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"limit":{"context":256000,"output":65536},"reasoning_options":[{"type":"toggle"},{"type":"effort","values":["low","medium","xhigh"]},{"type":"budget_tokens","min":0,"max":262144}]},
			"spacexai/grok-4.6":{"id":"spacexai/grok-4.6","name":"Grok 4.6","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"reasoning_options":[{"type":"effort","values":["low","medium","high","xhigh"]}]},
			"mistral/mistral-large-4":{"id":"mistral/mistral-large-4","name":"Mistral Large 4","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"reasoning_options":[{"type":"effort","values":["none","high"]}]},
			"amazon/ergo-1.0":{"id":"amazon/ergo-1.0","name":"Ergo 1.0","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"reasoning_options":[{"type":"effort","values":["low","medium","high","xhigh","max"]}]},
			"zai/glm-5":{"id":"zai/glm-5","name":"GLM-5","reasoning":true,"modalities":{"input":["text"],"output":["text"]},"reasoning_options":[{"type":"toggle"}]}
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

	// Unverified controls stay hidden rather than faking wire fields.
	if opts := SessionReasoningOptions(modelcfg.Model{Provider: "cohere", ProviderID: "cohere", ID: "cohere-multi-effort"}); len(opts) != 0 {
		t.Fatalf("Cohere multi-level effort should not map to binary thinking: %v", opts)
	}
	if opts := SessionReasoningOptions(modelcfg.Model{Provider: "sap-ai-core", ProviderID: "sap-ai-core", ID: "qwen3.7-plus"}); len(opts) != 0 {
		t.Fatalf("SAP non-Anthropic toggle/budget should not be exposed: %v", opts)
	}
	if opts := SessionReasoningOptions(modelcfg.Model{Provider: "vercel-gateway", ProviderID: "vercel", ID: "zai/glm-5"}); len(opts) != 0 {
		t.Fatalf("Vercel Gateway unverified creator should not be exposed on v3: %v", opts)
	}
	if opts := SessionReasoningOptions(modelcfg.Model{Provider: "vercel-gateway", ProviderID: "vercel", ID: "google/gemini-2.5-flash"}); slices.Contains(opts, "high") || !slices.Contains(opts, "budget:8192") {
		t.Fatalf("Vercel Gateway Gemini 2.5 should expose budget presets, not thinkingLevel efforts: %v", opts)
	}

	cases := []struct {
		service, protocol, id, choice string
		expected                      string
		absent                        []string
	}{
		{"standardcompute", "openai-chat", "openai/gpt-6-luna", "xhigh", `{"reasoning":{"effort":"xhigh"}}`, []string{"reasoning_effort"}},
		{"standardcompute", "openai-chat", "qwen/qwen3.7-flash", "on", `{"reasoning":{"enabled":true}}`, []string{"enable_thinking"}},
		{"standardcompute", "openai-chat", "qwen/qwen3.7-flash", "off", `{"reasoning":{"enabled":false}}`, []string{"enable_thinking"}},
		{"standardcompute", "openai-chat", "qwen/qwen3.7-flash", "budget:8192", `{"reasoning":{"max_tokens":8192}}`, []string{"thinking_budget"}},
		{"amazon-bedrock", "bedrock", "us.amazon.ergo-1.0", "max", `{"additionalModelRequestFields":{"reasoning":{"effort":"max"}}}`, nil},
		{"amazon-bedrock", "bedrock", "us.amazon.nova-2-lite-v1:0", "high", `{"additionalModelRequestFields":{"reasoningConfig":{"type":"enabled","maxReasoningEffort":"high"}}}`, nil},
		{"amazon-bedrock", "bedrock", "us.amazon.nova-2-lite-v1:0", "off", `{"additionalModelRequestFields":{"reasoningConfig":{"type":"disabled"}}}`, nil},
		{"amazon-bedrock", "bedrock", "us.amazon.nova-2-lite-v1:0", "on", `{"additionalModelRequestFields":{"reasoningConfig":{"type":"enabled"}}}`, nil},
		{"mistral", "mistral", "magistral-medium-latest", "none", `{"reasoning_effort":"none"}`, nil},
		{"mistral", "mistral", "mistral-large-4", "high", `{"reasoning_effort":"high"}`, nil},
		{"cohere", "cohere", "command-a-plus-05-2026", "off", `{"thinking":{"type":"disabled"}}`, nil},
		{"cohere", "cohere", "command-a-plus-05-2026", "on", `{"thinking":{"type":"enabled"}}`, nil},
		{"cohere", "cohere", "command-a-plus-05-2026", "budget:8192", `{"thinking":{"type":"enabled","token_budget":8192}}`, nil},
		{"cohere", "cohere", "north-mini-code-1.0", "none", `{"thinking":{"type":"disabled"}}`, nil},
		{"cohere", "cohere", "north-mini-code-1.0", "high", `{"thinking":{"type":"enabled"}}`, nil},
		{"watsonx", "watsonx", "openai/gpt-oss-120b", "high", `{"reasoning_effort":"high"}`, nil},
		{"sap-ai-core", "sap-ai-core", "gpt-5.4", "xhigh", `{"config":{"modules":{"prompt_templating":{"model":{"params":{"reasoning_effort":"xhigh"}}}}}}`, []string{"reasoning_effort"}},
		{"sap-ai-core", "sap-ai-core", "anthropic--claude-4.5-sonnet", "budget:8192", `{"config":{"modules":{"prompt_templating":{"model":{"params":{"max_tokens":32000,"thinking":{"type":"enabled","budget_tokens":8192}}}}}}}`, []string{"thinking"}},
		{"vercel", "vercel-gateway", "openai/gpt-6-astra", "xhigh", `{"providerOptions":{"openai":{"reasoningEffort":"xhigh"}}}`, nil},
		{"vercel", "vercel-gateway", "anthropic/claude-opus-5", "max", `{"providerOptions":{"anthropic":{"thinking":{"type":"adaptive"},"effort":"max"},"bedrock":{"reasoningConfig":{"type":"adaptive","maxReasoningEffort":"max"}}}}`, nil},
		{"vercel", "vercel-gateway", "anthropic/claude-opus-5", "none", `{"providerOptions":{"anthropic":{"thinking":{"type":"disabled"}},"bedrock":{"reasoningConfig":{"type":"disabled"}}}}`, nil},
		{"vercel", "vercel-gateway", "anthropic/claude-opus-4.5", "high", `{"providerOptions":{"anthropic":{"thinking":{"type":"enabled","budgetTokens":16000},"effort":"high"},"bedrock":{"reasoningConfig":{"type":"enabled","budgetTokens":16000,"maxReasoningEffort":"high"}}}}`, nil},
		{"vercel", "vercel-gateway", "anthropic/claude-haiku-4.5", "budget:8192", `{"providerOptions":{"anthropic":{"thinking":{"type":"enabled","budgetTokens":8192}},"bedrock":{"reasoningConfig":{"type":"enabled","budgetTokens":8192}}}}`, nil},
		{"vercel", "vercel-gateway", "anthropic/claude-haiku-4.5", "off", `{"providerOptions":{"anthropic":{"thinking":{"type":"disabled"}},"bedrock":{"reasoningConfig":{"type":"disabled"}}}}`, nil},
		{"vercel", "vercel-gateway", "google/gemini-4-neon", "xhigh", `{"providerOptions":{"google":{"thinkingConfig":{"thinkingLevel":"xhigh","includeThoughts":true}},"vertex":{"thinkingConfig":{"thinkingLevel":"xhigh","includeThoughts":true}}}}`, nil},
		{"vercel", "vercel-gateway", "google/gemini-2.5-flash", "budget:8192", `{"providerOptions":{"google":{"thinkingConfig":{"thinkingBudget":8192,"includeThoughts":true}},"vertex":{"thinkingConfig":{"thinkingBudget":8192,"includeThoughts":true}}}}`, nil},
		{"vercel", "vercel-gateway", "alibaba/qwen3.8-max", "xhigh", `{"providerOptions":{"alibaba":{"reasoningEffort":"xhigh"}}}`, nil},
		{"vercel", "vercel-gateway", "alibaba/qwen3.8-max", "off", `{"providerOptions":{"alibaba":{"enableThinking":false}}}`, nil},
		{"vercel", "vercel-gateway", "alibaba/qwen3.8-max", "budget:8192", `{"providerOptions":{"alibaba":{"enableThinking":true,"thinkingBudget":8192}}}`, nil},
		{"vercel", "vercel-gateway", "spacexai/grok-4.6", "xhigh", `{"providerOptions":{"xai":{"reasoningEffort":"xhigh"}}}`, nil},
		{"vercel", "vercel-gateway", "mistral/mistral-large-4", "high", `{"providerOptions":{"mistral":{"reasoningEffort":"high"}}}`, nil},
		{"vercel", "vercel-gateway", "amazon/ergo-1.0", "max", `{"providerOptions":{"bedrock":{"reasoningConfig":{"type":"enabled","maxReasoningEffort":"max"}}}}`, nil},
	}
	for _, tc := range cases {
		t.Run(tc.service+"/"+tc.id+"/"+tc.choice, func(t *testing.T) {
			var captured map[string]any
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if err := json.NewDecoder(r.Body).Decode(&captured); err != nil {
					t.Error(err)
				}
				http.Error(w, "stop", http.StatusBadRequest)
			}))
			defer upstream.Close()
			model := modelcfg.Model{
				Provider: tc.protocol, ProviderID: tc.service, ID: tc.id,
				APIKey: "fixture", BaseURL: upstream.URL, AWSRegion: "us-east-1",
				ProjectID: "proj-1", DeploymentID: "dep-1", ResourceGroup: "default",
				OutputLimit: 65536,
			}
			if tc.protocol == "bedrock" {
				model.APIKey = ""
				model.AWSAccessID = "fixture-id"
				model.AWSSecret = "fixture-secret"
			}
			if err := ApplyReasoningEffort(&model, tc.choice); err != nil {
				t.Fatalf("ApplyReasoningEffort(%s): %v (options=%v)", tc.choice, err, SessionReasoningOptions(model))
			}
			_, err := ModelTurn(context.Background(), model, []ChatMessage{{Role: "user", Content: "hello"}}, nil)
			if captured == nil {
				t.Fatalf("request rejected before HTTP: %v", err)
			}
			var expected map[string]any
			if err := json.Unmarshal([]byte(tc.expected), &expected); err != nil {
				t.Fatal(err)
			}
			assertRequestSubset(t, captured, expected)
			for _, field := range tc.absent {
				if _, ok := captured[field]; ok {
					t.Fatalf("unexpected top-level field %s in %+v", field, captured)
				}
			}
			model.ReasoningDisabled = true
			captured = nil
			_, _ = ModelTurn(context.Background(), model, []ChatMessage{{Role: "user", Content: "title"}}, nil)
			if captured == nil {
				t.Fatal("lightweight request was rejected")
			}
			for _, field := range []string{"thinking", "reasoning_effort", "reasoning", "output_config", "additionalModelRequestFields", "generationConfig", "providerOptions"} {
				if _, ok := captured[field]; ok {
					t.Fatalf("lightweight request included reasoning %s", field)
				}
			}
			if tc.protocol == "sap-ai-core" {
				cfg, _ := captured["config"].(map[string]any)
				mods, _ := cfg["modules"].(map[string]any)
				pt, _ := mods["prompt_templating"].(map[string]any)
				mObj, _ := pt["model"].(map[string]any)
				params, _ := mObj["params"].(map[string]any)
				if params["reasoning_effort"] != nil || params["thinking"] != nil {
					t.Fatalf("lightweight SAP request included reasoning params: %+v", params)
				}
			}
		})
	}

	// Verify Vercel Gateway ultrafast processing tier merges with OpenAI reasoningEffort
	// instead of overwriting providerOptions.openai.
	body := map[string]any{}
	merged := modelcfg.Model{Provider: "vercel-gateway", ProviderID: "vercel", ID: "openai/gpt-6-astra", ReasoningEffort: "xhigh", ProcessingTier: "ultrafast"}
	applyVercelGatewayReasoningBody(merged, body)
	applyProcessingBody(merged, body)
	var wantMerged map[string]any
	_ = json.Unmarshal([]byte(`{"providerOptions":{"openai":{"reasoningEffort":"xhigh","serviceTier":"ultrafast"}}}`), &wantMerged)
	assertRequestSubset(t, body, wantMerged)
	gw, _ := body["providerOptions"].(map[string]any)["gateway"].(map[string]any)
	only, _ := gw["only"].([]string)
	if !slices.Equal(only, []string{"openai"}) {
		t.Fatalf("gateway.only = %#v, want [openai]", gw["only"])
	}
}
