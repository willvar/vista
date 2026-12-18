package modelcatalog

import (
	"context"
	"errors"
	"net/http"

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

// SelectDefault also persists an anchor for models discovered after connecting.
func SelectDefault(raw, live Catalog, key string) (Catalog, error) {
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
		for _, anchor := range raw.Models {
			if !SameConnection(anchor, model) {
				continue
			}
			persisted := anchor
			persisted.Key, persisted.ID = key, model.ID
			if LocalProvider(model.ProviderID) || model.ProviderID == "github-copilot" || model.ProviderID == "openai-codex" {
				persisted.Provider, persisted.BaseURL, persisted.ResponsesRoute = model.Provider, model.BaseURL, model.ResponsesRoute
				persisted.Tools, persisted.Context = model.Tools, model.Context
			}
			raw.Models = append(raw.Models, persisted)
			raw.Default = key
			return raw, nil
		}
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
