package modelcatalog

import (
	"context"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"vista/internal/network"
)

type codexRoundTripFunc func(*http.Request) (*http.Response, error)

func (f codexRoundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestDiscoverCodexModelsPreservesProcessingTiersAndIsolation(t *testing.T) {
	original := http.DefaultTransport
	var requests atomic.Int32
	http.DefaultTransport = network.Transport{
		Scope: network.ConnectionScope,
		Base: codexRoundTripFunc(func(r *http.Request) (*http.Response, error) {
			if r.URL.Host == "chatgpt.com" && r.URL.Path == "/backend-api/codex/models" {
				requests.Add(1)
				body := `{"models":[
					{"slug":"gpt-5.4","display_name":"GPT-5.4","visibility":"list","supported_reasoning_levels":["low","high"],"service_tiers":["priority"]},
					{"slug":"gpt-5.4-empty","display_name":"GPT-5.4 Empty","visibility":"list","service_tiers":[]},
					{"slug":"gpt-6-luna","display_name":"GPT-6 Luna","visibility":"list"}
				]}`
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": {"application/json"}},
					Body:       io.NopCloser(strings.NewReader(body)),
				}, nil
			}
			return original.RoundTrip(r)
		}),
	}
	t.Cleanup(func() { http.DefaultTransport = original })

	source := Configured{
		ConnectionID: "conn-codex",
		Name:         "My Codex",
		Provider:     "openai-responses",
		ProviderID:   "openai-codex",
		APIKey:       "codex-token",
	}
	discovered, err := DiscoverCodexModels(context.Background(), source)
	if err != nil {
		t.Fatal(err)
	}
	if requests.Load() != 1 {
		t.Fatalf("DiscoverCodexModels made %d requests, want 1", requests.Load())
	}
	if discovered.Scope == "" {
		t.Fatal("expected non-empty discovery scope")
	}

	byID := map[string]Configured{}
	for _, m := range discovered.Models {
		byID[m.ID] = m
	}
	invByID := map[string]InventoryModel{}
	for _, inv := range Inventory(discovered.Models) {
		invByID[inv.ID] = inv
	}

	// Declared non-empty tiers.
	if !slices.Equal(byID["gpt-5.4"].DiscoveredProcessingTiers(), []string{"priority"}) {
		t.Fatalf("gpt-5.4 configured tiers = %#v", byID["gpt-5.4"].DiscoveredProcessingTiers())
	}
	if !slices.Equal(invByID["gpt-5.4"].ProcessingTiers(), []string{"priority"}) {
		t.Fatalf("gpt-5.4 inventory tiers = %#v", invByID["gpt-5.4"].ProcessingTiers())
	}
	if !slices.Equal(discovered.Tiers["gpt-5.4"], []string{"priority"}) {
		t.Fatalf("gpt-5.4 map tiers = %#v", discovered.Tiers["gpt-5.4"])
	}
	if !slices.Equal(byID["gpt-5.4"].Info().ProcessingTiers, []string{"standard", "fast"}) {
		t.Fatalf("gpt-5.4 info processing tiers = %#v", byID["gpt-5.4"].Info().ProcessingTiers)
	}

	// Declared empty tiers stay non-nil empty slice across Configured, InventoryModel, and Tiers map.
	if got := byID["gpt-5.4-empty"].DiscoveredProcessingTiers(); got == nil || len(got) != 0 {
		t.Fatalf("gpt-5.4-empty configured tiers = %#v, want non-nil empty", got)
	}
	if got := invByID["gpt-5.4-empty"].ProcessingTiers(); got == nil || len(got) != 0 {
		t.Fatalf("gpt-5.4-empty inventory tiers = %#v, want non-nil empty", got)
	}
	if got, ok := discovered.Tiers["gpt-5.4-empty"]; !ok || got == nil || len(got) != 0 {
		t.Fatalf("gpt-5.4-empty map tiers = (%#v, %v), want (non-nil empty, true)", got, ok)
	}
	if got := byID["gpt-5.4-empty"].Info().ProcessingTiers; got != nil {
		t.Fatalf("gpt-5.4-empty info processing tiers = %#v, want nil", got)
	}

	// Omitted service_tiers stays nil (distinct from declared empty).
	if got := byID["gpt-6-luna"].DiscoveredProcessingTiers(); got != nil {
		t.Fatalf("gpt-6-luna configured tiers = %#v, want nil", got)
	}
	if got := invByID["gpt-6-luna"].ProcessingTiers(); got != nil {
		t.Fatalf("gpt-6-luna inventory tiers = %#v, want nil", got)
	}
	if got, ok := discovered.Tiers["gpt-6-luna"]; !ok || got != nil {
		t.Fatalf("gpt-6-luna map tiers = (%#v, %v), want (nil, true)", got, ok)
	}

	// DiscoveryTemplate must not leak processingTiers from one model to another.
	sibling := byID["gpt-5.4"].DiscoveryTemplate().WithInventoryModel(InventoryModel{ID: "other-model", status: "active"})
	if got := sibling.DiscoveredProcessingTiers(); got != nil {
		t.Fatalf("DiscoveryTemplate leaked processingTiers = %#v", got)
	}
}
