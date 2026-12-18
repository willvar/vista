package provider

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"sort"
	"strings"

	"vista/internal/codexauth"
	modelcfg "vista/internal/model"
)

// CodexBaseURL returns the default ChatGPT Codex backend origin.
func CodexBaseURL() string { return codexBaseURL }

// CodexCatalogModel is one account-visible model returned by Codex's live
// /codex/models endpoint, with missing metadata enriched from models.dev["openai"].
type CodexCatalogModel struct {
	ID               string
	Name             string
	ContextWindow    int
	OutputLimit      int
	InputModalities  []string
	Tools            *bool
	Reasoning        bool
	ReasoningOptions []ReasoningOption
	ProcessingTiers  []string
}

type codexModelRow struct {
	Slug                    string            `json:"slug"`
	DisplayName             string            `json:"display_name"`
	Visibility              string            `json:"visibility"`
	SupportedInAPI          *bool             `json:"supported_in_api"`
	ContextWindow           int               `json:"context_window"`
	MaxOutputTokens         int               `json:"max_output_tokens"`
	InputModalities         []string          `json:"input_modalities"`
	DefaultReasoningLevel   string            `json:"default_reasoning_level"`
	SupportedReasoningLevel []json.RawMessage `json:"supported_reasoning_levels"`
	Tiers                   []json.RawMessage `json:"service_tiers"`
}

func fetchCodexCatalogRows(ctx context.Context, m modelcfg.Model) ([]codexModelRow, error) {
	accountID := ""
	if m.CodexCredentialPath != "" {
		auth, err := codexauth.NewClient().Token(ctx, m.CodexCredentialPath, "")
		if err != nil {
			return nil, err
		}
		m.APIKey = auth.AccessToken
		accountID = auth.AccountID
	}
	if m.APIKey == "" {
		return nil, errors.New("Codex model discovery requires an authenticated account")
	}
	base := strings.TrimRight(strings.TrimSpace(m.BaseURL), "/")
	if base == "" {
		base = codexBaseURL
	}
	if !ValidProviderBaseURL(base) {
		return nil, errors.New("Codex model endpoint requires HTTPS or loopback HTTP")
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/codex/models?client_version="+url.QueryEscape(codexClientVersion), nil)
	if err != nil {
		return nil, err
	}
	setCodexHeaders(request, m)
	if accountID != "" {
		request.Header.Set("chatgpt-account-id", accountID)
	}
	var payload struct {
		Models []codexModelRow `json:"models"`
	}
	if err := readProcessingInventory(request, m.APIKey, &payload); err != nil {
		return nil, err
	}
	if payload.Models == nil {
		return nil, errors.New("Codex model response has no models array")
	}
	return payload.Models, nil
}

// DiscoverCodexCatalog queries the live ChatGPT Codex model inventory for the
// authenticated account, parsing supported_reasoning_levels and service_tiers
// while enriching missing display names, limits, and modalities from models.dev["openai"].
func DiscoverCodexCatalog(ctx context.Context, m modelcfg.Model) ([]CodexCatalogModel, error) {
	ctx, m, err := m.BindNetwork(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := fetchCodexCatalogRows(ctx, m)
	if err != nil {
		return nil, err
	}
	models := make([]CodexCatalogModel, 0, len(rows))
	seen := map[string]bool{}
	for _, row := range rows {
		id := strings.TrimSpace(row.Slug)
		if id == "" || len(id) > 200 || seen[id] {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(row.Visibility)) {
		case "hide", "none":
			continue
		}
		if row.SupportedInAPI != nil && !*row.SupportedInAPI {
			continue
		}
		seen[id] = true

		openaiMeta, hasOpenAI := CatalogModelMetadata("openai", id)

		name := strings.TrimSpace(row.DisplayName)
		if name == "" && hasOpenAI {
			name = strings.TrimSpace(openaiMeta.Name)
		}
		contextWindow := row.ContextWindow
		if contextWindow <= 0 && hasOpenAI {
			contextWindow = openaiMeta.ContextWindow
		}
		outputLimit := row.MaxOutputTokens
		if outputLimit <= 0 && hasOpenAI {
			outputLimit = openaiMeta.MaxTokens
		}
		inputs := normalizeCodexModalities(row.InputModalities)
		if len(inputs) == 0 && hasOpenAI && len(openaiMeta.Input) > 0 {
			inputs = append([]string(nil), openaiMeta.Input...)
		}
		if len(inputs) == 0 {
			inputs = []string{"text"}
		} else if !slices.Contains(inputs, "text") {
			inputs = append([]string{"text"}, inputs...)
		}

		toolsVal := true
		if hasOpenAI && openaiMeta.SupportsTools != nil {
			toolsVal = *openaiMeta.SupportsTools
		}
		tools := &toolsVal

		efforts := parseCodexReasoningLevels(row.SupportedReasoningLevel)
		reasoning := false
		var reasoningOptions []ReasoningOption
		if len(efforts) > 0 {
			reasoning = true
			reasoningOptions = []ReasoningOption{{Type: "effort", Values: efforts}}
		} else if strings.TrimSpace(row.DefaultReasoningLevel) != "" {
			reasoning = true
			if def := strings.ToLower(strings.TrimSpace(row.DefaultReasoningLevel)); validCodexEffort(def) {
				reasoningOptions = []ReasoningOption{{Type: "effort", Values: []string{def}}}
			}
		} else if hasOpenAI && openaiMeta.Reasoning {
			reasoning = true
			reasoningOptions = cloneReasoningOptions(openaiMeta.ReasoningOptions)
		}

		models = append(models, CodexCatalogModel{
			ID:               id,
			Name:             name,
			ContextWindow:    contextWindow,
			OutputLimit:      outputLimit,
			InputModalities:  inputs,
			Tools:            tools,
			Reasoning:        reasoning,
			ReasoningOptions: reasoningOptions,
			ProcessingTiers:  parseAdvertisedTiers(row.Tiers),
		})
	}
	sort.Slice(models, func(i, j int) bool { return models[i].ID < models[j].ID })
	return models, nil
}

func validCodexEffort(value string) bool {
	return slices.Contains([]string{"none", "minimal", "low", "medium", "high", "xhigh", "max"}, value)
}

func parseCodexReasoningLevels(raw []json.RawMessage) []string {
	var efforts []string
	for _, item := range raw {
		value := ""
		var plain string
		if err := json.Unmarshal(item, &plain); err == nil {
			value = plain
		} else {
			var obj struct {
				Effort string `json:"effort"`
			}
			if err := json.Unmarshal(item, &obj); err == nil {
				value = obj.Effort
			}
		}
		value = strings.ToLower(strings.TrimSpace(value))
		if validCodexEffort(value) && !slices.Contains(efforts, value) {
			efforts = append(efforts, value)
		}
	}
	return efforts
}

func normalizeCodexModalities(raw []string) []string {
	var result []string
	for _, value := range raw {
		value = strings.ToLower(strings.TrimSpace(value))
		switch value {
		case "text", "image", "audio", "video", "pdf":
			if !slices.Contains(result, value) {
				result = append(result, value)
			}
		}
	}
	return result
}
