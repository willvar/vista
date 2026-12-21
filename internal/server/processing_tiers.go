package server

import (
	"context"
	"net/http"
	"slices"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
	modelcfg "vista/internal/model"
	"vista/internal/network"
	"vista/internal/provider"
)

type processingInventoryEntry struct {
	expires time.Time
	tiers   map[string][]string
}

type processingInventoryCache struct {
	mu       sync.Mutex
	revision uint64
	entries  map[string]processingInventoryEntry
	inflight singleflight.Group
}

func (a *App) processingTierMetadata(ctx context.Context, m modelcfg.Model) modelcfg.Model {
	if m.Custom {
		return m
	}
	if m.ProviderID == "openai-codex" {
		return a.codexProcessingTierMetadata(ctx, m)
	}
	key := provider.ProcessingInventoryKey(m)
	if key == "" {
		return m
	}
	_, bound, err := m.BindNetwork(network.WithConfigDir(ctx, a.configDir))
	if err != nil {
		return m
	}
	key += ":" + provider.CredentialReference(m) + ":" + m.ProxyID + ":" + network.Fingerprint(*bound.Network)
	m.AdvertisedProcessingTiers = a.fetchProcessingTierMetadata(ctx, bound, key)
	return m
}

func (a *App) codexProcessingTierMetadata(ctx context.Context, m modelcfg.Model) modelcfg.Model {
	scope, bound, ok := provider.CodexCatalogScope(network.WithConfigDir(ctx, a.configDir), m)
	if !ok {
		m.AdvertisedProcessingTiers = nil
		return m
	}
	if tiers, discovered := a.codexDiscoveredTiers(scope, m.ID); discovered {
		m.AdvertisedProcessingTiers = tiers
		return m
	}
	// No live Codex discovery matches this connection/credential/endpoint/network
	// scope yet (e.g., before startup discovery completes or after a failure).
	// Clear any tiers from an earlier scope before falling back to standalone lookup.
	m.AdvertisedProcessingTiers = nil
	bound.AdvertisedProcessingTiers = nil
	if provider.ProcessingInventoryKey(bound) == "" {
		return m
	}
	m.AdvertisedProcessingTiers = a.fetchProcessingTierMetadata(ctx, bound, "codex:"+scope)
	return m
}

func (a *App) fetchProcessingTierMetadata(ctx context.Context, m modelcfg.Model, key string) []string {
	a.modelMu.RLock()
	revision := a.modelRevision
	a.modelMu.RUnlock()
	cache := &a.processingInventory
	cache.mu.Lock()
	if cache.revision != revision {
		cache.entries = nil
		cache.revision = revision
	}
	entry := cache.entries[key]
	cache.mu.Unlock()
	if time.Now().Before(entry.expires) {
		return slices.Clone(entry.tiers[m.ID])
	}
	// The request owns no mutable client state. One cancelling browser should
	// not abort another browser's lookup; the upstream deadline stays bounded.
	result := cache.inflight.DoChan(a.modelSettingsVersion(revision)+"/"+key, func() (any, error) {
		cache.mu.Lock()
		cached := cache.entries[key]
		same := cache.revision == revision
		cache.mu.Unlock()
		if same && time.Now().Before(cached.expires) {
			return cached.tiers, nil
		}
		parent := a.ctx
		if parent == nil {
			parent = context.Background()
		}
		work, cancel := context.WithTimeout(network.WithConfigDir(parent, a.configDir), 6*time.Second)
		defer cancel()
		tiers, err := provider.DiscoverProcessingTiers(work, m)
		ttl := 5 * time.Minute
		if err != nil {
			ttl = 10 * time.Second
		}
		cache.mu.Lock()
		if cache.revision == revision {
			if len(cache.entries) >= 256 || cache.entries == nil {
				cache.entries = make(map[string]processingInventoryEntry)
			}
			cache.entries[key] = processingInventoryEntry{expires: time.Now().Add(ttl), tiers: tiers}
		}
		cache.mu.Unlock()
		return tiers, nil
	})
	select {
	case <-ctx.Done():
	case value := <-result:
		a.modelMu.RLock()
		same := a.modelRevision == revision
		a.modelMu.RUnlock()
		if tiers, ok := value.Val.(map[string][]string); same && ok {
			return slices.Clone(tiers[m.ID])
		}
	}
	return nil
}

func (a *App) modelProcessingTiers(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method", 405)
		return
	}
	key := r.URL.Query().Get("key")
	if key == "" || len(key) > 512 {
		http.Error(w, "invalid model key", 400)
		return
	}
	model, _, err := a.modelsSnapshot().ResolveEnabled(key)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	model.Key = key
	options := provider.ProcessingOptions(a.processingTierMetadata(r.Context(), model))
	w.Header().Set("Cache-Control", "no-store")
	jsonOut(w, map[string]any{"processingTiers": options})
}
