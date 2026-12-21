package server

import (
	"context"
	"errors"
	"log"
	"slices"
	"sync"
	"time"

	"vista/internal/modelcatalog"
	"vista/internal/network"
)

type codexInventory struct {
	models []modelcatalog.InventoryModel
	tiers  map[string][]string
	scope  string
}

func (a *App) codexDiscoveredTiers(scope, modelID string) ([]string, bool) {
	a.modelMu.RLock()
	defer a.modelMu.RUnlock()
	for _, inventory := range a.codexInventories {
		if inventory.scope != "" && inventory.scope == scope && inventory.tiers != nil {
			return slices.Clone(inventory.tiers[modelID]), true
		}
	}
	return nil, false
}

func codexSources(catalog modelCatalog) []configuredModel {
	var sources []configuredModel
	seen := map[string]bool{}
	for _, model := range catalog.Models {
		if model.HasCodexCredentials() {
			id := modelcatalog.CodexSourceID(model)
			if !seen[id] {
				seen[id] = true
				sources = append(sources, model)
			}
		}
	}
	return sources
}

func (a *App) pollCodexModels(ctx context.Context) {
	ticker := time.NewTicker(5 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			a.refreshCodexModels(ctx)
		}
	}
}

func (a *App) refreshCodexModels(ctx context.Context) {
	type result struct {
		source     configuredModel
		discovered modelcatalog.CodexDiscovery
		err        error
	}
	a.modelMu.Lock()
	sources := codexSources(a.baseModels)
	tickets := make(map[string]uint64, len(sources))
	for _, source := range sources {
		id := modelcatalog.CodexSourceID(source)
		tickets[id] = a.beginModelDiscoveryLocked("codex:" + id)
	}
	a.modelMu.Unlock()
	if len(sources) == 0 {
		return
	}
	results := make(chan result, len(sources))
	var group sync.WaitGroup
	parallel := make(chan struct{}, 8)
	discoveryCtx := network.WithConfigDir(ctx, a.configDir)
	for _, source := range sources {
		group.Add(1)
		go func(source configuredModel) {
			defer group.Done()
			select {
			case parallel <- struct{}{}:
			case <-ctx.Done():
				return
			}
			defer func() { <-parallel }()
			discovered, err := modelcatalog.DiscoverCodexModels(discoveryCtx, source)
			results <- result{source: source, discovered: discovered, err: err}
		}(source)
	}
	group.Wait()
	close(results)
	a.modelMu.Lock()
	defer a.modelMu.Unlock()
	active := make(map[string]bool)
	for _, source := range codexSources(a.baseModels) {
		active[modelcatalog.CodexSourceID(source)] = true
	}
	for discovered := range results {
		id := modelcatalog.CodexSourceID(discovered.source)
		if !active[id] || !a.currentModelDiscoveryLocked("codex:"+id, tickets[id]) {
			continue
		}
		if discovered.err != nil {
			if !errors.Is(discovered.err, context.Canceled) {
				log.Printf("OpenAI Codex model discovery: %v", discovered.err)
			}
			continue // Retain this source's last successful inventory.
		}
		if a.codexInventories == nil {
			a.codexInventories = map[string]codexInventory{}
		}
		a.codexInventories[id] = codexInventory{
			models: modelcatalog.Inventory(discovered.discovered.Models),
			tiers:  discovered.discovered.Tiers,
			scope:  discovered.discovered.Scope,
		}
	}
	a.rebuildModelsLocked()
}
