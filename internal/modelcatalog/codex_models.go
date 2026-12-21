package modelcatalog

import (
	"context"
	"crypto/sha256"
	"fmt"
	"slices"
	"strings"

	modelcfg "vista/internal/model"
	"vista/internal/provider"
)

func CodexSourceID(model Configured) string {
	sum := sha256.Sum256([]byte(model.ConnectionID + "\x00" + model.Name + "\x00" + strings.TrimRight(model.BaseURL, "/") + "\x00" + model.codexCredentialPath + "\x00" + model.APIKey + "\x00" + model.ProxyID))
	return fmt.Sprintf("%x", sum)
}

func (m Configured) HasCodexCredentials() bool {
	return m.ProviderID == "openai-codex" && (m.codexCredentialPath != "" || m.APIKey != "")
}

// CodexDiscovery is the connection-scoped result of one live Codex catalog
// request, preserving model availability, reasoning capabilities, and tier
// declarations (nil = absent/unknown, empty non-nil = declared none).
type CodexDiscovery struct {
	Models []Configured
	Tiers  map[string][]string
	Scope  string
}

// DiscoverCodexModels returns model availability, tier declarations, and the
// connection/credential/endpoint/network scope from one account request.
func DiscoverCodexModels(ctx context.Context, source Configured) (CodexDiscovery, error) {
	ctx, err := source.ConnectionContext(ctx)
	if err != nil {
		return CodexDiscovery{}, err
	}
	reqModel := modelcfg.Model{
		Provider:            "openai-responses",
		ProviderID:          "openai-codex",
		ConnectionID:        source.ConnectionID,
		BaseURL:             source.BaseURL,
		APIKey:              source.APIKey,
		CodexCredentialPath: source.codexCredentialPath,
		ResponsesRoute:      modelcfg.ResponsesRouteCodex,
		ProxyID:             source.ProxyID,
	}
	snapshot, err := provider.DiscoverCodexCatalogSnapshot(ctx, reqModel)
	if err != nil {
		return CodexDiscovery{}, err
	}
	models := make([]Configured, 0, len(snapshot.Models))
	tiers := make(map[string][]string, len(snapshot.Models))
	for _, row := range snapshot.Models {
		var discoveredReasoning *modelcfg.ReasoningCapabilities
		if row.Reasoning {
			discoveredReasoning = &modelcfg.ReasoningCapabilities{
				Supported: true,
				Options:   row.ReasoningOptions,
			}
		} else {
			discoveredReasoning = &modelcfg.ReasoningCapabilities{Supported: false}
		}
		rowTiers := slices.Clone(row.ProcessingTiers)
		metadata := InventoryModel{
			ID:                  row.ID,
			protocol:            "openai-responses",
			Tools:               row.Tools,
			Context:             row.ContextWindow,
			outputLimit:         row.OutputLimit,
			catalogReasoning:    row.Reasoning,
			discoveredReasoning: discoveredReasoning,
			processingTiers:     rowTiers,
			discoveredName:      row.Name,
			status:              "active",
			inputModalities:     row.InputModalities,
			outputModalities:    []string{"text"},
			discoverySource:     "openai-codex",
			metadataKnown:       true,
		}
		connection := source.DiscoveryTemplate()
		connection.ProviderID = "openai-codex"
		models = append(models, connection.WithInventoryModel(metadata))
		tiers[row.ID] = slices.Clone(rowTiers)
	}
	return CodexDiscovery{Models: models, Tiers: tiers, Scope: snapshot.Scope}, nil
}
