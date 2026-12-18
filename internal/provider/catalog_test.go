package provider

import (
	"slices"
	"testing"
)

func TestZenReasoningEffortsFollowCatalogSourcePriority(t *testing.T) {
	useExplicitReasoningCatalog(t)
	tests := []struct {
		provider, model string
		want            []string
	}{
		{"opencode", "gpt-5.4", []string{"none", "low", "medium", "high", "xhigh"}},
		{"opencode", "claude-sonnet-4-6", []string{"low", "medium", "high", "max"}},
		{"opencode", "gemini-3-flash", []string{"minimal", "low", "medium", "high"}},
		{"opencode", "deepseek-v4-flash", []string{"low", "high", "max"}},
		{"opencode", "big-pickle", nil},
	}
	for _, check := range tests {
		entry, err := ResolveCatalogModel(check.provider, check.model)
		if err != nil || !slices.Equal(entry.ReasoningEfforts, check.want) {
			t.Fatalf("%s/%s efforts: %v, error: %v", check.provider, check.model, entry.ReasoningEfforts, err)
		}
	}
}

// Every selectable model must resolve from catalog metadata and a Vista route.
func TestEveryCatalogTextModelHasAProtocolRoute(t *testing.T) {
	if _, err := LookupCatalogProvider("openai"); err != nil {
		t.Fatal(err)
	}
	count := 0
	for providerID := range catalogProviders {
		for _, id := range CatalogTextModelIDs(providerID) {
			metadata, ok := CatalogModelMetadata(providerID, id)
			entry, err := ResolveCatalogModel(providerID, id)
			if !ok || err != nil || entry.Protocol == "" || entry.Name != metadata.Name || entry.ContextLimit != metadata.ContextWindow || entry.OutputLimit != metadata.MaxTokens || entry.InputLimit != 0 || entry.Reasoning != metadata.Reasoning {
				t.Fatalf("catalog model %s/%s: %+v, metadata=%+v, err=%v", providerID, id, entry, metadata, err)
			}
			count++
		}
	}
	if count == 0 {
		t.Fatal("empty catalog route inventory")
	}
}

func TestModelCatalogPreservesNativeRoutes(t *testing.T) {
	for _, check := range []struct{ provider, id, protocol, base string }{
		{"openai", "gpt-5.4", "openai-responses", ""},
		{"mistral", "mistral-small-latest", "mistral", ""},
		{"deepseek", "deepseek-flash", "openai-chat", "https://api.deepseek.com/v1"},
		{"google-vertex", "gemini-3.5-flash", "vertex-gemini", ""},
		{"google-vertex", "claude-haiku-4-5@20251001", "vertex-anthropic", ""},
		{"google-vertex", "xai/grok-4.6", "openai-chat", ""},
		{"amazon-bedrock", "anthropic.claude-sonnet-4-6", "bedrock", ""},
		{"amazon-bedrock", "openai.gpt-5.5", "bedrock-mantle-responses", "https://bedrock-mantle.${AWS_REGION}.api.aws/openai/v1"},
		{"azure", "gpt-5.4", "openai-responses", ""},
		{"github-copilot", "claude-sonnet-4.6", "anthropic", "https://api.githubcopilot.com"},
		{"github-copilot", "gpt-6.1-sol", "openai-responses", "https://api.githubcopilot.com"},
	} {
		t.Run(check.provider+"/"+check.id, func(t *testing.T) {
			entry, err := ResolveCatalogModel(check.provider, check.id)
			if err != nil || entry.Protocol != check.protocol || check.base != "" && entry.BaseURL != check.base {
				t.Fatalf("native model route: %+v, err=%v", entry, err)
			}
		})
	}
}

func TestModelCatalogHasNoVistaMetadataFallback(t *testing.T) {
	for _, check := range []struct{ provider, id string }{
		{"cohere", "not-a-cohere-model"},
		{"opencode-go", "omen-alpha"},
		{"openai", "not-a-catalog-model"},
		{"does-not-exist", "gpt-5.4"},
	} {
		if _, err := ResolveCatalogModel(check.provider, check.id); err == nil {
			t.Fatalf("model absent from catalog was accepted: %s/%s", check.provider, check.id)
		}
		if name := ModelDisplayNameFor(check.provider, check.id); name != "" {
			t.Fatalf("model absent from catalog borrowed a label: %q", name)
		}
	}
}

func TestModelCatalogExcludesNonConversationModels(t *testing.T) {
	for _, id := range []string{"chatgpt-image-latest", "gpt-image-1.5", "gpt-image-2", "text-embedding-3-small", "whisper-1"} {
		if slices.Contains(CatalogTextModelIDs("openai"), id) {
			t.Fatalf("non-conversation model is selectable: %s", id)
		}
		if _, err := ResolveCatalogModel("openai", id); err == nil {
			t.Fatalf("non-conversation model has a conversation route: %s", id)
		}
	}
	if !catalogTextModel(CatalogModel{API: "openai-completions", Input: []string{"text"}}) {
		t.Fatal("unknown limits were treated as no text support")
	}
}

func TestStandardCatalogProvidersRequireFixedSingleKeyRoutes(t *testing.T) {
	for _, id := range []string{"kilo", "cohere", "nvidia", "deepinfra", "siliconflow", "alibaba", "zhipuai", "venice", "baseten", "zenmux"} {
		if !IsStandardCatalogProvider(id) {
			t.Fatalf("standard single-key provider rejected: %s", id)
		}
	}
	for _, id := range []string{
		"databricks", "snowflake-cortex", "cloudflare-workers-ai", "infomaniak", "neon",
		"cloudflare-ai-gateway", "azure-cognitive-services", "gitlab", "qvac", "sap-ai-core", "watsonx",
		"amazon-bedrock", "azure", "google-vertex", "github-copilot",
		"atomic-chat", "lmstudio", "lynkr", "privatemode-ai",
		"does-not-exist",
	} {
		if IsStandardCatalogProvider(id) {
			t.Fatalf("non-standard provider accepted as single-key setup: %s", id)
		}
	}
	ids := StandardCatalogProviderIDs()
	if !slices.IsSorted(ids) || !slices.Contains(ids, "kilo") {
		t.Fatalf("StandardCatalogProviderIDs missing kilo or unsorted: %d", len(ids))
	}
	if got := CatalogProviderName("kilo"); got != "Kilo Gateway" {
		t.Fatalf("fixture provider display name mismatch for kilo: %q", got)
	}
}
