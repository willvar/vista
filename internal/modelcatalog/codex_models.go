package modelcatalog

import (
	"context"
	"crypto/sha256"
	"fmt"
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

func discoverCodexModels(ctx context.Context, source Configured) ([]Configured, error) {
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
	rows, err := provider.DiscoverCodexCatalog(ctx, reqModel)
	if err != nil {
		return nil, err
	}
	models := make([]Configured, 0, len(rows))
	for _, row := range rows {
		var discoveredReasoning *modelcfg.ReasoningCapabilities
		if row.Reasoning {
			discoveredReasoning = &modelcfg.ReasoningCapabilities{
				Supported: true,
				Options:   row.ReasoningOptions,
			}
		} else {
			discoveredReasoning = &modelcfg.ReasoningCapabilities{Supported: false}
		}
		metadata := InventoryModel{
			ID:                  row.ID,
			protocol:            "openai-responses",
			Tools:               row.Tools,
			Context:             row.ContextWindow,
			outputLimit:         row.OutputLimit,
			catalogReasoning:    row.Reasoning,
			discoveredReasoning: discoveredReasoning,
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
	}
	return models, nil
}
