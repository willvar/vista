package modelcatalog

import (
	"cmp"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http"
	"slices"

	"vista/internal/copilotauth"
	modelcfg "vista/internal/model"
)

// ConnectionInput describes the editable connection fields, independent of HTTP.
type ConnectionInput struct {
	PromptCaching         *modelcfg.PromptCaching  `json:"promptCaching,omitempty"`
	ProxyIDSpecified      bool                     `json:"-"`
	Revision              string                   `json:"revision,omitempty"`
	ExpectedReplacement   *string                  `json:"expectedReplacement,omitempty"`
	ExpectedClearsDefault *bool                    `json:"expectedClearsDefault,omitempty"`
	ResponsesRoute        *modelcfg.ResponsesRoute `json:"responsesRoute,omitempty"`
	ProxyID               string                   `json:"proxyId"`
	Key                   string                   `json:"key"`
	Name                  string                   `json:"name"`
	Provider              string                   `json:"provider"`
	ProviderID            string                   `json:"providerId"`
	BaseURL               string                   `json:"baseUrl"`
	APIKey                string                   `json:"apiKey"`
	Headers               map[string]string        `json:"headers"`
	CopilotAuth           *copilotauth.Options     `json:"copilotAuth"`
	IDs                   []string                 `json:"ids"`
	ClearManualModels     bool                     `json:"clearManualModels,omitempty"`
	CredentialMode        string                   `json:"credentialMode"`
	AccessToken           string                   `json:"accessToken"`
	Region                string                   `json:"region"`
	Project               string                   `json:"project"`
	Location              string                   `json:"location"`
	ResourceName          string                   `json:"resourceName"`
	DeploymentID          string                   `json:"deploymentId"`
	APIVersion            string                   `json:"apiVersion"`
}

// SettingsError gives clients stable recovery actions without matching prose.
type SettingsError struct {
	Code    string         `json:"code"`
	Message string         `json:"message"`
	Details map[string]any `json:"details,omitempty"`
}

func (e *SettingsError) Error() string { return e.Message }
func NewSettingsError(code, message string, details map[string]any) *SettingsError {
	return &SettingsError{Code: code, Message: message, Details: details}
}

func discoveredDefaultPinKey(row Configured) string {
	if row.ProviderID == "github-copilot" {
		identity := cmp.Or(row.ConnectionID, CopilotSourceID(row))
		hash := sha256.Sum256([]byte(identity + "\x00" + row.ID))
		return fmt.Sprintf("copilot-%x", hash[:6])
	}
	identity := cmp.Or(row.ConnectionID, row.Provider+"\x00"+row.ProviderID+"\x00"+row.BaseURL)
	hash := sha256.Sum256([]byte(identity + "\x00" + row.ID))
	return fmt.Sprintf("remote-%x", hash[:10])
}

// IsDiscoveredDefaultPin identifies a saved row whose key matches the
// deterministic hash generated for a live-discovered or catalog-expanded model.
func IsDiscoveredDefaultPin(row Configured) bool {
	if row.Generation != nil || row.ID == "" {
		return false
	}
	return row.Key == discoveredDefaultPinKey(row)
}

func migrateGenerationConnectionKey(models []Configured, oldKey, target string) {
	if oldKey == "" || target == "" || oldKey == target {
		return
	}
	for i, row := range models {
		if row.Generation != nil && row.Generation.Connection == oldKey {
			binding := *row.Generation
			binding.Connection = target
			models[i].Generation = &binding
		}
	}
}

func pruneStaleDefaultPin(models []Configured, previousDefault, nextDefault string) []Configured {
	if previousDefault == "" || previousDefault == nextDefault {
		return models
	}
	index := -1
	for i, row := range models {
		if row.Key == previousDefault {
			index = i
			break
		}
	}
	if index < 0 || !IsDiscoveredDefaultPin(models[index]) {
		return models
	}
	stale := models[index]
	hasSibling := false
	for i, row := range models {
		if i == index {
			continue
		}
		if row.Generation != nil && row.Generation.Connection == stale.Key {
			return models
		}
		if row.Generation == nil && SameConnection(stale, row) {
			hasSibling = true
		}
	}
	if !hasSibling {
		return models
	}
	return slices.Delete(models, index, index+1)
}

// SelectDefault persists the chosen default model, reusing any existing
// discovered default pin on the same connection and pruning a stale discovered
// default pin when switching away, while keeping connection anchor keys stable.
func SelectDefault(raw, live Catalog, key string) (Catalog, error) {
	raw.Models = slices.Clone(raw.Models)
	previousDefault := raw.Default
	available := false
	for _, model := range live.Models {
		if model.Key == key && model.Available() {
			available = true
			break
		}
	}
	if !available {
		return Catalog{}, errors.New("choose an available conversation model")
	}
	for _, model := range raw.Models {
		if model.Key == key {
			if !model.ChatEligible() {
				return Catalog{}, errors.New("a conversation model is required")
			}
			if model.Disabled {
				return Catalog{}, errors.New("this model connection is disabled")
			}
			raw.Models = pruneStaleDefaultPin(raw.Models, previousDefault, key)
			raw.Default = key
			return raw, nil
		}
	}
	for _, model := range live.Models {
		if model.Key != key || model.Info().DiscoverySource != "provider" && model.Info().DiscoverySource != "github-copilot" && model.Info().DiscoverySource != "openai-codex" {
			continue
		}
		if model.Disabled {
			return Catalog{}, errors.New("this model connection is disabled")
		}
		anchorIdx, pinIdx := -1, -1
		for i, row := range raw.Models {
			if row.Generation != nil || !SameConnection(row, model) {
				continue
			}
			if anchorIdx < 0 {
				anchorIdx = i
			}
			if pinIdx < 0 && IsDiscoveredDefaultPin(row) {
				pinIdx = i
			}
		}
		if anchorIdx < 0 {
			continue
		}
		anchor := raw.Models[anchorIdx]
		if pinIdx >= 0 {
			anchor = raw.Models[pinIdx]
		}
		persisted := anchor
		persisted.Key, persisted.ID = key, model.ID
		if LocalProvider(model.ProviderID) || model.ProviderID == "github-copilot" || model.ProviderID == "openai-codex" {
			persisted.Provider, persisted.BaseURL, persisted.ResponsesRoute = model.Provider, model.BaseURL, model.ResponsesRoute
			persisted.Tools, persisted.Context = model.Tools, model.Context
		}
		if pinIdx >= 0 {
			oldKey := raw.Models[pinIdx].Key
			raw.Models[pinIdx] = persisted
			migrateGenerationConnectionKey(raw.Models, oldKey, cmp.Or(persisted.ConnectionID, persisted.Key))
		} else {
			raw.Models = append(raw.Models, persisted)
		}
		raw.Models = pruneStaleDefaultPin(raw.Models, previousDefault, key)
		raw.Default = key
		return raw, nil
	}
	return Catalog{}, errors.New("model is not configured")
}

func ChangeConnection(ctx context.Context, raw Catalog, exists bool, method string, input ConnectionInput) (Catalog, error) {
	var previous *Configured
	for _, model := range raw.Models {
		if method != http.MethodPost && model.Key == input.Key {
			copy := model
			previous = &copy
			break
		}
	}
	if method != http.MethodPost && (previous == nil || !exists || !Editable(*previous)) {
		return Catalog{}, errors.New("provider connection is not editable")
	}
	if method == http.MethodDelete {
		retained := make([]Configured, 0, len(raw.Models))
		for _, model := range raw.Models {
			if !SameConnection(*previous, model) {
				retained = append(retained, model)
			} else if raw.Default == model.Key {
				raw.Default = ""
			}
		}
		raw.Models = retained
		return raw, nil
	}

	if previous != nil && !input.ProxyIDSpecified && input.ProxyID == "" {
		input.ProxyID = previous.ProxyID
	}
	setup, err := prepareSetup(&input, previous)
	if err != nil {
		return Catalog{}, err
	}
	ctx, err = input.configured().ConnectionContext(ctx)
	if err != nil {
		return Catalog{}, err
	}
	if setup.GenerationOnly {
		return saveGenerationConnection(raw, previous, input)
	}
	return replaceConnection(ctx, raw, previous, setup, input)
}
