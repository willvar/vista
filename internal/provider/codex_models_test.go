package provider

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"vista/internal/codexauth"
	modelcfg "vista/internal/model"
	"vista/internal/network"
)

func TestDiscoverCodexCatalogParsesReasoningVisibilityAndOpenAIEnrichment(t *testing.T) {
	original := CurrentModelCatalog()
	t.Cleanup(original.Activate)
	dev := testModelsDevCatalog(t, `{
		"openai":{"id":"openai","models":{
			"gpt-5.4":{"id":"gpt-5.4","name":"GPT-5.4","reasoning":true,"tool_call":true,"limit":{"context":1050000,"output":128000},"modalities":{"input":["text","image"],"output":["text"]},"reasoning_options":[{"type":"effort","values":["low","medium","high","xhigh"]}]},
			"gpt-5.4-fallback":{"id":"gpt-5.4-fallback","name":"GPT-5.4 Fallback","reasoning":true,"tool_call":true,"limit":{"context":400000,"output":64000},"modalities":{"input":["text","image"],"output":["text"]},"reasoning_options":[{"type":"effort","values":["medium","high"]}]}
		}}
	}`)
	data, _ := json.Marshal(modelCatalogFileFromModelsDev(dev, "", nil, ""))
	catalog, err := decodeModelCatalog(data)
	if err != nil {
		t.Fatal(err)
	}
	catalog.Activate()

	var capturedPath, capturedAuth string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		capturedPath = r.URL.Path
		capturedAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"models":[
			{
				"slug":"gpt-5.4",
				"display_name":"GPT-5.4 Codex",
				"visibility":"list",
				"context_window":272000,
				"supported_reasoning_levels":[
					{"effort":"low","description":"fast"},
					{"effort":"medium","description":"balanced"},
					{"effort":"high","description":"deep"},
					{"effort":"xhigh","description":"extra"},
					{"effort":"ultra","description":"unsupported codex mode"}
				],
				"service_tiers":["priority","fast"]
			},
			{
				"slug":"gpt-5.4-fallback",
				"visibility":"list",
				"input_modalities":["text"]
			},
			{
				"slug":"string-levels-model",
				"display_name":"String Levels",
				"supported_reasoning_levels":["minimal","high","max"],
				"input_modalities":["text","image"]
			},
			{
				"slug":"hidden-model",
				"visibility":"hide",
				"supported_reasoning_levels":["low"]
			},
			{
				"slug":"none-visibility-model",
				"visibility":"none"
			},
			{
				"slug":"not-in-api",
				"visibility":"list",
				"supported_in_api":false
			}
		]}`))
	}))
	defer upstream.Close()

	models, err := DiscoverCodexCatalog(context.Background(), modelcfg.Model{
		Provider:   "openai-responses",
		ProviderID: "openai-codex",
		BaseURL:    upstream.URL,
		APIKey:     "codex-token",
	})
	if err != nil {
		t.Fatal(err)
	}
	if capturedPath != "/codex/models" || capturedAuth != "Bearer codex-token" {
		t.Fatalf("unexpected request: path=%q auth=%q", capturedPath, capturedAuth)
	}
	if len(models) != 3 {
		t.Fatalf("expected 3 visible models, got %d: %+v", len(models), models)
	}
	byID := map[string]CodexCatalogModel{}
	for _, m := range models {
		byID[m.ID] = m
	}

	gpt54 := byID["gpt-5.4"]
	if gpt54.Name != "GPT-5.4 Codex" || gpt54.ContextWindow != 272000 || gpt54.OutputLimit != 128000 {
		t.Fatalf("gpt-5.4 limits/name mismatch: %+v", gpt54)
	}
	if !gpt54.Reasoning || len(gpt54.ReasoningOptions) != 1 || !slices.Equal(gpt54.ReasoningOptions[0].Values, []string{"low", "medium", "high", "xhigh"}) {
		t.Fatalf("gpt-5.4 reasoning mismatch: %+v", gpt54.ReasoningOptions)
	}
	if !slices.Equal(gpt54.InputModalities, []string{"text", "image"}) {
		t.Fatalf("gpt-5.4 modalities did not inherit openai vision: %v", gpt54.InputModalities)
	}
	if !slices.Equal(gpt54.ProcessingTiers, []string{"priority", "fast"}) {
		t.Fatalf("gpt-5.4 tiers: %v", gpt54.ProcessingTiers)
	}

	fallback := byID["gpt-5.4-fallback"]
	if fallback.Name != "GPT-5.4 Fallback" || fallback.ContextWindow != 400000 || fallback.OutputLimit != 64000 {
		t.Fatalf("fallback did not enrich from models.dev[openai]: %+v", fallback)
	}
	if !fallback.Reasoning || len(fallback.ReasoningOptions) != 1 || !slices.Equal(fallback.ReasoningOptions[0].Values, []string{"medium", "high"}) {
		t.Fatalf("fallback did not inherit reasoning options from openai: %+v", fallback.ReasoningOptions)
	}

	strLevels := byID["string-levels-model"]
	if !strLevels.Reasoning || len(strLevels.ReasoningOptions) != 1 || !slices.Equal(strLevels.ReasoningOptions[0].Values, []string{"minimal", "high", "max"}) {
		t.Fatalf("string-level parsing mismatch: %+v", strLevels.ReasoningOptions)
	}

	// Verify controlsFor uses DiscoveredReasoning cleanly on Codex models.
	codexModel := modelcfg.Model{
		Provider:            "openai-responses",
		ProviderID:          "openai-codex",
		ID:                  "gpt-5.4",
		DiscoveredReasoning: &modelcfg.ReasoningCapabilities{Supported: true, Options: gpt54.ReasoningOptions},
	}
	if got := SessionReasoningOptions(codexModel); !slices.Equal(got, []string{"low", "medium", "high", "xhigh"}) {
		t.Fatalf("Codex session reasoning options = %v", got)
	}
	if err := ApplyReasoningEffort(&codexModel, "xhigh"); err != nil || codexModel.ReasoningEffort != "xhigh" {
		t.Fatalf("Codex xhigh apply failed: %+v err=%v", codexModel, err)
	}

	// Verify non-HTTPS non-loopback endpoint is rejected.
	if _, err := DiscoverCodexCatalog(context.Background(), modelcfg.Model{
		ProviderID: "openai-codex", BaseURL: "http://example.com", APIKey: "tok",
	}); err == nil || !strings.Contains(err.Error(), "HTTPS") {
		t.Fatalf("expected HTTPS validation error, got: %v", err)
	}
}

func TestDiscoverCodexCatalogDistinguishesAbsentAndDeclaredEmptyTiersAndScope(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"models":[
			{"slug":"gpt-5.4","visibility":"list","service_tiers":["priority","fast"]},
			{"slug":"gpt-5.4-empty","visibility":"list","service_tiers":[]},
			{"slug":"gpt-5.4-unrecognized","visibility":"list","service_tiers":["unknown-only"]},
			{"slug":"gpt-6-luna","visibility":"list"},
			{"slug":"gpt-6-null","visibility":"list","service_tiers":null}
		]}`))
	}))
	defer upstream.Close()

	req := modelcfg.Model{
		Provider:     "openai-responses",
		ProviderID:   "openai-codex",
		ConnectionID: "conn-1",
		BaseURL:      upstream.URL,
		APIKey:       "token-a",
	}
	snapshot, err := DiscoverCodexCatalogSnapshot(context.Background(), req)
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.Scope == "" {
		t.Fatal("expected non-empty Codex catalog scope")
	}
	byID := map[string]CodexCatalogModel{}
	for _, m := range snapshot.Models {
		byID[m.ID] = m
	}
	if !slices.Equal(byID["gpt-5.4"].ProcessingTiers, []string{"priority", "fast"}) {
		t.Fatalf("gpt-5.4 tiers = %#v", byID["gpt-5.4"].ProcessingTiers)
	}
	if tiers := byID["gpt-5.4-empty"].ProcessingTiers; tiers == nil || len(tiers) != 0 {
		t.Fatalf("declared-empty tiers = %#v, want non-nil empty slice", tiers)
	}
	if tiers := byID["gpt-5.4-unrecognized"].ProcessingTiers; tiers == nil || len(tiers) != 0 {
		t.Fatalf("declared-unrecognized tiers = %#v, want non-nil empty slice", tiers)
	}
	if tiers := byID["gpt-6-luna"].ProcessingTiers; tiers != nil {
		t.Fatalf("omitted service_tiers = %#v, want nil", tiers)
	}
	if tiers := byID["gpt-6-null"].ProcessingTiers; tiers != nil {
		t.Fatalf("null service_tiers = %#v, want nil", tiers)
	}

	gotScope, _, ok := CodexCatalogScope(context.Background(), req)
	if !ok || gotScope != snapshot.Scope {
		t.Fatalf("CodexCatalogScope = (%q, %v), want (%q, true)", gotScope, ok, snapshot.Scope)
	}

	// Default endpoint normalization matches empty BaseURL, codexBaseURL, and trailing slash.
	defaultA := modelcfg.Model{ProviderID: "openai-codex", ConnectionID: "conn-1", APIKey: "token-a"}
	defaultB := modelcfg.Model{ProviderID: "openai-codex", ConnectionID: "conn-1", BaseURL: codexBaseURL + "/", APIKey: "token-a"}
	scopeA, _, okA := CodexCatalogScope(context.Background(), defaultA)
	scopeB, _, okB := CodexCatalogScope(context.Background(), defaultB)
	if !okA || !okB || scopeA != scopeB {
		t.Fatalf("canonical endpoint scopes diverged: %q vs %q", scopeA, scopeB)
	}

	// Changing connection, credential, endpoint, or network policy changes scope.
	changedConn := req
	changedConn.ConnectionID = "conn-2"
	if s, _, ok := CodexCatalogScope(context.Background(), changedConn); !ok || s == snapshot.Scope {
		t.Fatal("different connection reused Codex scope")
	}
	changedKey := req
	changedKey.APIKey = "token-b"
	if s, _, ok := CodexCatalogScope(context.Background(), changedKey); !ok || s == snapshot.Scope {
		t.Fatal("different credential reused Codex scope")
	}
	changedURL := req
	changedURL.BaseURL = upstream.URL + "/other"
	if s, _, ok := CodexCatalogScope(context.Background(), changedURL); !ok || s == snapshot.Scope {
		t.Fatal("different endpoint reused Codex scope")
	}
	proxyA := network.Policy{Profile: &network.Profile{ID: "p1", Name: "Proxy 1", Protocol: "http", Server: "proxy-a.example", Port: 8080, Authentication: "none"}}
	proxyB := network.Policy{Profile: &network.Profile{ID: "p1", Name: "Proxy 1", Protocol: "http", Server: "proxy-b.example", Port: 8080, Authentication: "none"}}
	netA := req
	netA.ProxyID = "p1"
	netA.Network = &proxyA
	netB := req
	netB.ProxyID = "p1"
	netB.Network = &proxyB
	sNetA, _, okNetA := CodexCatalogScope(context.Background(), netA)
	sNetB, _, okNetB := CodexCatalogScope(context.Background(), netB)
	if !okNetA || !okNetB {
		t.Fatalf("expected valid proxied scopes: okA=%v okB=%v", okNetA, okNetB)
	}
	if sNetA == sNetB || sNetA == snapshot.Scope {
		t.Fatal("network policy change reused Codex scope")
	}

	// OAuth credential file digest changes when account/token changes.
	credPath := codexauth.Path(t.TempDir(), "11111111-1111-4111-8111-111111111111")
	if err := codexauth.Save(context.Background(), credPath, codexauth.Credential{
		AccessToken:  "access-a",
		RefreshToken: "refresh-a",
		AccountID:    "acct-a",
		ExpiresAt:    time.Now().Add(time.Hour),
	}); err != nil {
		t.Fatal(err)
	}
	oauthModel := modelcfg.Model{ProviderID: "openai-codex", ConnectionID: "11111111-1111-4111-8111-111111111111", CodexCredentialPath: credPath}
	oauthScopeA, _, ok := CodexCatalogScope(context.Background(), oauthModel)
	if !ok || oauthScopeA == "" {
		t.Fatal("missing OAuth Codex scope")
	}
	if err := codexauth.Save(context.Background(), credPath, codexauth.Credential{
		AccessToken:  "access-b",
		RefreshToken: "refresh-b",
		AccountID:    "acct-b",
		ExpiresAt:    time.Now().Add(time.Hour),
	}); err != nil {
		t.Fatal(err)
	}
	oauthScopeB, _, ok := CodexCatalogScope(context.Background(), oauthModel)
	if !ok || oauthScopeB == oauthScopeA {
		t.Fatal("OAuth credential replacement reused Codex scope")
	}
}
