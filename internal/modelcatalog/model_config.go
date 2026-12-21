package modelcatalog

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"slices"
	"sort"
	"strings"

	"vista/internal/codexauth"
	"vista/internal/configstore"
	"vista/internal/copilotauth"
	modelcfg "vista/internal/model"
	"vista/internal/provider"
)

type Configured struct {
	Generation          *modelcfg.GenerationBinding `json:"generation,omitempty"`
	modelKind           string
	mediaAdapter        string
	Disabled            bool                    `json:"disabled,omitempty"`
	ProxyID             string                  `json:"proxyId,omitempty"`
	Key                 string                  `json:"key"`
	ConnectionID        string                  `json:"connectionId,omitempty"`
	Name                string                  `json:"name,omitempty"`
	Provider            string                  `json:"provider"`
	ProviderID          string                  `json:"providerId,omitempty"`
	ID                  string                  `json:"id,omitempty"`
	ResponsesRoute      modelcfg.ResponsesRoute `json:"responsesRoute,omitempty"`
	BaseURL             string                  `json:"baseUrl,omitempty"`
	Route               string                  `json:"route,omitempty"`
	APIKey              string                  `json:"apiKey"`
	Authentication      string                  `json:"authentication,omitempty"`
	Headers             map[string]string       `json:"headers,omitempty"`
	CopilotAuth         *copilotauth.Options    `json:"copilotAuth,omitempty"`
	AuthToken           string                  `json:"authToken,omitempty"`
	BedrockAuth         string                  `json:"auth,omitempty"`
	AccessToken         string                  `json:"accessToken,omitempty"`
	AccountID           string                  `json:"accountId,omitempty"`
	GatewayID           string                  `json:"gatewayId,omitempty"`
	ResourceName        string                  `json:"resourceName,omitempty"`
	APIVersion          string                  `json:"apiVersion,omitempty"`
	UseCompletionURLs   *bool                   `json:"useCompletionUrls,omitempty"`
	UseDeploymentURLs   *bool                   `json:"useDeploymentBasedUrls,omitempty"`
	AppCode             string                  `json:"appCode,omitempty"`
	Region              string                  `json:"region,omitempty"`
	WorkspaceID         string                  `json:"workspaceID,omitempty"`
	baseURLExplicit     bool
	Project             string `json:"project,omitempty"`
	Organization        string `json:"organization,omitempty"`
	ProjectID           string `json:"projectId,omitempty"`
	DeploymentID        string `json:"deploymentId,omitempty"`
	ResourceGroup       string `json:"resourceGroup,omitempty"`
	Location            string `json:"location,omitempty"`
	InstanceURL         string `json:"instanceUrl,omitempty"`
	wireID              string
	Tools               *bool                        `json:"tools,omitempty"`
	Context             int                          `json:"context,omitempty"`
	ReasoningSummary    string                       `json:"reasoningSummary,omitempty"`
	ReasoningEffort     string                       `json:"reasoningEffort,omitempty"`
	Effort              string                       `json:"effort,omitempty"`
	SafetyIdentifier    string                       `json:"safetyIdentifier,omitempty"`
	PromptCacheKey      string                       `json:"promptCacheKey,omitempty"`
	PromptCaching       *modelcfg.PromptCaching      `json:"promptCaching,omitempty"`
	Thinking            *modelcfg.ThinkingOption     `json:"thinking,omitempty"`
	EnableThinking      *bool                        `json:"enableThinking,omitempty"`
	ThinkingBudget      *int                         `json:"thinkingBudget,omitempty"`
	ThinkingLevel       string                       `json:"thinkingLevel,omitempty"`
	MaxCompletionTokens *int                         `json:"maxCompletionTokens,omitempty"`
	RepetitionPenalty   *float64                     `json:"repetitionPenalty,omitempty"`
	PreserveThinking    *bool                        `json:"preserveThinking,omitempty"`
	ClearThinking       *bool                        `json:"clearThinking,omitempty"`
	ToolStream          *bool                        `json:"toolStream,omitempty"`
	ParallelToolCalls   *bool                        `json:"parallelToolCalls,omitempty"`
	ZAIDoSample         *bool                        `json:"doSample,omitempty"`
	ChatResponseFormat  *modelcfg.ChatResponseFormat `json:"responseFormat,omitempty"`
	ZAIRequestID        string                       `json:"requestID,omitempty"`
	ZAIUserID           string                       `json:"userID,omitempty"`
	ReasoningSplit      *bool                        `json:"reasoningSplit,omitempty"`
	OpenRouter          *modelcfg.OpenRouterOptions  `json:"openRouter,omitempty"`
	InputModalities     []string                     `json:"inputModalities,omitempty"`
	inputLimit          int
	outputLimit         int
	catalogReasoning    bool
	catalogResolved     bool
	status              string
	inputModalities     []string
	outputModalities    []string
	discoverySource     string
	metadataKnown       bool
	discoveredName      string
	discoveredReasoning *modelcfg.ReasoningCapabilities
	processingTiers     []string
	azureCatalog        bool
	azureNative         bool
	codexCredentialPath string
}

type Catalog struct {
	Default       string       `json:"default"`
	Models        []Configured `json:"models"`
	credentialEnv []string
}

type Info struct {
	Kind             string   `json:"kind,omitempty"`
	Disabled         bool     `json:"disabled,omitempty"`
	ProxyID          string   `json:"proxyId,omitempty"`
	Key              string   `json:"key"`
	ConnectionID     string   `json:"connectionId,omitempty"`
	Name             string   `json:"name,omitempty"`
	ModelName        string   `json:"modelName,omitempty"`
	Recognized       bool     `json:"recognized"`
	Provider         string   `json:"provider"`
	ProviderID       string   `json:"providerId,omitempty"`
	ID               string   `json:"id"`
	BaseURL          string   `json:"baseUrl,omitempty"`
	Tools            *bool    `json:"tools,omitempty"`
	Context          int      `json:"context,omitempty"`
	InputLimit       int      `json:"inputLimit,omitempty"`
	OutputLimit      int      `json:"outputLimit,omitempty"`
	CatalogReasoning bool     `json:"catalogReasoning,omitempty"`
	Status           string   `json:"status,omitempty"`
	InputModalities  []string `json:"inputModalities,omitempty"`
	OutputModalities []string `json:"outputModalities,omitempty"`
	DiscoverySource  string   `json:"discoverySource,omitempty"`
	ProcessingTiers  []string `json:"processingTiers,omitempty"`
	ReasoningOptions []string `json:"reasoningOptions,omitempty"`

	DefaultReasoningEffort string `json:"defaultReasoningEffort,omitempty"`
}

func Load(dir string) (Catalog, error) {
	return LoadWithModelCatalog(dir, provider.CurrentModelCatalog())
}

// LoadWithModelCatalog projects saved connections and model choices against a staged directory.
func LoadWithModelCatalog(dir string, snapshot *provider.ModelCatalogSnapshot) (Catalog, error) {
	catalog, exists, err := Read(dir)
	if err != nil {
		return Catalog{}, err
	}
	if !exists {
		return FromEnvironment()
	}
	return projectSavedCatalog(dir, catalog, snapshot)
}

const (
	missingModelStatus = "unavailable"
	// MaxSavedModelEntries bounds total saved model and standalone media
	// connection entries in config.json (excluding up to 3 specialized
	// generation-* bindings).
	MaxSavedModelEntries  = 128
	maxGenerationBindings = 3
	// MaxModelSettingsBytes bounds serialized models JSON in config.json.
	MaxModelSettingsBytes = configstore.MaxModelsBytes
)

// SavedEntryCount returns the number of saved model and standalone media
// connection entries, excluding specialized generation-* role bindings.
func SavedEntryCount(catalog Catalog) int {
	count := 0
	for _, item := range catalog.Models {
		if item.Generation == nil {
			count++
		}
	}
	return count
}

// ConnectionOnly identifies a durable connection with no model selection.
// Legacy rows with an ID still retain their old model key and connection data.
func (m Configured) ConnectionOnly() bool {
	return m.Generation == nil && !m.generationOnly() && m.ID == "" && m.ConnectionID != ""
}

func (m Configured) ModelUnavailable() bool { return m.status == missingModelStatus }

// DefaultMissing distinguishes an unavailable saved choice from no choice.
func (c Catalog) DefaultMissing() bool {
	if c.Default == "" {
		return false
	}
	for _, model := range c.Models {
		if model.Key == c.Default {
			return model.ModelUnavailable()
		}
	}
	return true
}

// Construct the executable inventory separately from the durable connection
// data. A saved model reference can have no match; it is not a connection error.
func projectSavedCatalog(dir string, raw Catalog, snapshot *provider.ModelCatalogSnapshot) (Catalog, error) {
	resolved := raw
	resolved.Models = slices.Clone(raw.Models)
	noCatalog := snapshot.Info().Revision == ""
	for i := range resolved.Models {
		item := &resolved.Models[i]
		// Legacy pins without a connection ID must also survive startup before
		// the first download; keep the saved selection until metadata arrives.
		if item.Provider == "catalog" && item.ID != "" && (noCatalog || item.ProviderID == "openai-codex" || item.ConnectionID != "" && (item.catalogInventoryReference() || !snapshot.HasModel(item.ProviderID, item.ID))) {
			item.status = missingModelStatus
		}
		if item.Provider == "catalog" && (item.ConnectionOnly() || item.ModelUnavailable()) {
			key, env, err := provider.ResolveCatalogConnectionCredentials(item.providerConfig())
			if err != nil {
				return Catalog{}, fmt.Errorf("provider connection %q: %w", item.Key, err)
			}
			item.APIKey = key
			resolved.credentialEnv = append(resolved.credentialEnv, env...)
		}
	}
	if err := resolveWithModelCatalog(&resolved, snapshot); err != nil {
		return Catalog{}, err
	}
	if err := Validate(resolved); err != nil {
		return Catalog{}, err
	}
	return bindCodexCredentials(dir, expandInventoriesWithModelCatalog(raw, resolved, snapshot)), nil
}

// Read leaves catalog routes and credentials in their original form,
// so a WebUI edit cannot serialize resolved URLs or environment secrets.
func Read(dir string) (Catalog, bool, error) {
	data, exists, err := configstore.Read(dir, configstore.Models)
	if err != nil || !exists {
		return Catalog{}, exists, err
	}
	if len(data) > MaxModelSettingsBytes {
		return Catalog{}, false, fmt.Errorf("models section in config.json exceeds %d KiB", MaxModelSettingsBytes>>10)
	}
	var catalog Catalog
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&catalog); err != nil {
		return Catalog{}, false, fmt.Errorf("parse models section in config.json: %w", err)
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return Catalog{}, false, errors.New("models section in config.json has extra data")
	}
	// Read previously saved empty catalogs without restoring their placeholder.
	if catalog.Default == "demo" && len(catalog.Models) == 1 && catalog.Models[0].Key == "demo" && catalog.Models[0].Provider == "" {
		catalog = Catalog{Models: []Configured{}}
	}
	catalog.promoteLegacyGenerationConnections()
	return catalog, true, nil
}

func ResolveCatalog(catalog *Catalog) error {
	return resolveWithModelCatalog(catalog, provider.CurrentModelCatalog())
}

func resolveWithModelCatalog(catalog *Catalog, snapshot *provider.ModelCatalogSnapshot) error {
	for index := range catalog.Models {
		item := &catalog.Models[index]
		if item.Generation != nil || item.generationOnly() || item.ConnectionOnly() || item.ModelUnavailable() {
			continue
		}
		resolved, err := snapshot.ResolveConfig(item.providerConfig())
		if err != nil {
			return err
		}
		item.applyProviderResolution(resolved)
		catalog.credentialEnv = append(catalog.credentialEnv, resolved.CredentialEnvironment...)
	}
	return nil
}

func fillMissingModelMetadata(model *Configured) {
	limits := provider.ModelLimitsFor(model.ProviderID, model.ID)
	if model.Context == 0 {
		model.Context = limits.Context
	}
	if model.inputLimit == 0 {
		model.inputLimit = limits.Input
	}
	if model.outputLimit == 0 {
		model.outputLimit = limits.Output
	}
	if model.Tools == nil {
		model.Tools = provider.ModelToolSupportFor(model.ProviderID, model.ID)
	}
}

func ValidProviderBaseURL(value string) bool { return provider.ValidProviderBaseURL(value) }

func ValidCustomProviderBaseURL(value string) bool {
	u, err := url.Parse(value)
	return err == nil && u.Host != "" && u.User == nil && u.RawQuery == "" && u.Fragment == "" && (u.Scheme == "https" || u.Scheme == "http")
}

func FromEnvironment() (Catalog, error) {
	catalog := Catalog{Models: []Configured{}}
	if key := os.Getenv("VISTA_OPENAI_API_KEY"); key != "" {
		id := os.Getenv("VISTA_OPENAI_MODEL")
		if id == "" {
			id = "gpt-4.1-mini"
		}
		catalog.Models = append(catalog.Models,
			Configured{Key: "openai", Provider: "openai-chat", ProviderID: "openai", ID: id, BaseURL: os.Getenv("VISTA_OPENAI_BASE_URL"), APIKey: key},
			Configured{Key: "openai-responses", Provider: "openai-responses", ProviderID: "openai", ID: id, BaseURL: os.Getenv("VISTA_OPENAI_BASE_URL"), APIKey: key},
		)
	}
	if key := os.Getenv("VISTA_ANTHROPIC_API_KEY"); key != "" {
		id := os.Getenv("VISTA_ANTHROPIC_MODEL")
		if id == "" {
			id = "claude-sonnet-4-5"
		}
		catalog.Models = append(catalog.Models, Configured{Key: "anthropic", Provider: "anthropic", ID: id, BaseURL: os.Getenv("VISTA_ANTHROPIC_BASE_URL"), APIKey: key})
	}
	if key := os.Getenv("VISTA_GEMINI_API_KEY"); key != "" {
		id := os.Getenv("VISTA_GEMINI_MODEL")
		if id == "" {
			id = "gemini-2.5-flash"
		}
		catalog.Models = append(catalog.Models, Configured{Key: "gemini", Provider: "gemini", ProviderID: "google", ID: id, BaseURL: os.Getenv("VISTA_GEMINI_BASE_URL"), APIKey: key})
	}
	if key := os.Getenv("VISTA_MISTRAL_API_KEY"); key != "" {
		id := os.Getenv("VISTA_MISTRAL_MODEL")
		if id == "" {
			id = "codestral-latest"
		}
		catalog.Models = append(catalog.Models, Configured{Key: "mistral", Provider: "mistral", ProviderID: "mistral", ID: id, BaseURL: os.Getenv("VISTA_MISTRAL_BASE_URL"), APIKey: key})
	}
	catalog.Default = os.Getenv("VISTA_DEFAULT_MODEL")
	if catalog.Default == "" && len(catalog.Models) > 0 {
		catalog.Default = catalog.Models[0].Key
	}
	if err := Validate(catalog); err != nil {
		return Catalog{}, err
	}
	return catalog, nil
}

func Validate(catalog Catalog) error {
	if len(catalog.Models) > MaxSavedModelEntries+maxGenerationBindings {
		return fmt.Errorf("configure at most %d models or media service connections", MaxSavedModelEntries)
	}
	seen := map[string]bool{}
	chat := map[string]bool{}
	connections := 0
	for _, item := range catalog.Models {
		if item.Generation != nil {
			if item.Key != "generation-"+item.Generation.Kind || seen[item.Key] {
				return errors.New("invalid generation setting key")
			}
			if err := validateGeneration(item); err != nil {
				return err
			}
			seen[item.Key] = true
			continue
		}
		connections++
		if connections > MaxSavedModelEntries {
			return fmt.Errorf("configure at most %d models or media service connections", MaxSavedModelEntries)
		}
		if !item.generationOnly() && !item.ConnectionOnly() {
			chat[item.Key] = true
		}
		if item.CopilotAuth != nil {
			if item.ProviderID != "github-copilot" {
				return errors.New("Copilot login settings are only supported for GitHub Copilot")
			}
			if _, err := item.CopilotAuth.Normalize(); err != nil {
				return err
			}
		}
		if item.ProviderID == "openai-codex" && item.APIKey == "" && codexauth.Path("", item.ConnectionID) == "" {
			return errors.New("Codex requires a saved account connection")
		}
		if item.Key == "" || len(item.Key) > 64 || !ValidCustomProviderName(item.Name) || len(item.ProviderID) > 64 || len(item.ID) > 200 || len(item.BaseURL) > 2048 || len(item.InstanceURL) > 2048 || len(item.APIKey) > 4096 || len(item.AuthToken) > 4096 || item.Context < 0 || !item.ResponsesRoute.Valid() || seen[item.Key] {
			return errors.New("model key or value exceeds limits or is duplicated")
		}
		if !item.generationOnly() && !item.ConnectionOnly() && !item.ModelUnavailable() {
			if err := provider.ValidateCatalogOptions(item.providerConfig(), item.providerMetadata()); err != nil {
				return err
			}
		}
		for _, ch := range item.Key {
			if !(ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z' || ch >= '0' && ch <= '9' || ch == '_' || ch == '-') {
				return errors.New("model key permits only letters, digits, underscores and hyphens")
			}
		}
		seen[item.Key] = true
		for _, ch := range item.ProviderID {
			if !(ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z' || ch >= '0' && ch <= '9' || ch == '_' || ch == '-' || ch == '.') {
				return errors.New("provider ID permits only letters, digits, underscores, hyphens and periods")
			}
		}
		if item.generationOnly() {
			if err := validateGenerationOnlyConnection(item); err != nil {
				return err
			}
			continue
		}
		if item.ConnectionOnly() || item.ModelUnavailable() {
			if err := validateStandaloneConnection(item); err != nil {
				return fmt.Errorf("provider connection %q: %w", item.Key, err)
			}
			continue
		}
		if item.Provider == "" {
			return errors.New("model API format is required")
		}
		if len(item.inputModalities) > 0 && len(item.InputModalities) > 0 {
			return fmt.Errorf("model %q cannot override catalog input modalities", item.Key)
		}
		if len(item.InputModalities) > 0 {
			if !slices.Contains(item.InputModalities, "text") {
				return fmt.Errorf("model %q cannot override catalog input modalities", item.Key)
			}
			for _, modality := range item.InputModalities {
				if modality != "text" && modality != "image" {
					return fmt.Errorf("model %q has unsupported input modality %q", item.Key, modality)
				}
			}
			if slices.Contains(item.InputModalities, "image") && !provider.SupportsImageInput(item.Provider) {
				return fmt.Errorf("model %q uses a protocol without image input", item.Key)
			}
		}
		if err := provider.ValidateCatalogProtocol(item.providerConfig(), item.providerMetadata()); err != nil {
			return err
		}

	}
	if catalog.Default != "" && !chat[catalog.Default] {
		return errors.New("default model key is not configured")
	}
	return nil
}

// Validate a standalone connection (or a legacy reference without metadata)
// without leaning on any concrete model's protocol or route.
func validateStandaloneConnection(item Configured) error {
	switch {
	case item.Provider == "catalog":
		if item.ConnectionOnly() && (SetupID(item) == "" || item.ProviderID == "azure" || item.DeploymentID != "") {
			return errors.New("provider requires an explicit model or deployment")
		}
		if item.BaseURL != "" && !ValidProviderBaseURL(item.BaseURL) {
			return errors.New("invalid provider service address")
		}
		if item.Authentication != "" || len(item.Headers) != 0 {
			return errors.New("explicit authentication and headers require a custom connection")
		}
	case item.ProviderID == "custom":
		if !provider.IsCustomProtocol(item.Provider) || !ValidCustomProviderBaseURL(item.BaseURL) {
			return errors.New("custom connection requires a supported API format and an HTTP or HTTPS service address")
		}
		if err := provider.ValidateCustomHeaders(item.Headers); err != nil {
			return err
		}
		return provider.ValidateCustomAuthentication(item.Authentication, item.APIKey)
	case LocalProvider(item.ProviderID) && item.Provider == "openai-chat":
		if !ValidProviderBaseURL(item.BaseURL) {
			return errors.New("local model base URL requires HTTPS or loopback HTTP")
		}
	default:
		return errors.New("connection requires a supported provider")
	}
	return nil
}

func (c Catalog) Resolve(key string) (modelcfg.Model, string, error) {
	return c.resolve(key, true)
}

// ResolveEnabled is for new selections. History, statistics and credential
// refreshes for already admitted runs can still resolve disabled connections.
func (c Catalog) ResolveEnabled(key string) (modelcfg.Model, string, error) {
	return c.resolve(key, false)
}

func (c Catalog) resolve(key string, allowDisabled bool) (modelcfg.Model, string, error) {
	if len(c.Models) == 0 {
		return modelcfg.Model{}, "", errors.New("connect a model provider first")
	}
	if key == "" {
		key = c.Default
	}
	for _, item := range c.Models {
		if item.Key == key {
			if item.ModelUnavailable() {
				return modelcfg.Model{}, "", fmt.Errorf("model %q is no longer available; choose another model", item.ID)
			}
			if !item.ChatEligible() {
				return modelcfg.Model{}, "", errors.New("model cannot be used for conversation")
			}
			if item.Disabled && !allowDisabled {
				return modelcfg.Model{}, "", errors.New("this model connection is disabled")
			}
			if !item.catalogResolved {
				fillMissingModelMetadata(&item)
			}
			model := provider.CatalogModelRequest(item.providerConfig(), item.providerMetadata())
			model.CodexCredentialPath = item.codexCredentialPath
			model.ProxyID = item.ProxyID
			imageInput := slices.Contains(item.EffectiveInputModalities(), "image") && provider.SupportsImageInput(model.Provider)
			model.ImageInput = &imageInput
			model.DeclaredInputModalities = slices.Clone(item.EffectiveInputModalities())
			return model, key, nil
		}
	}
	return modelcfg.Model{}, "", fmt.Errorf("model %q is not configured", key)
}

func (c Catalog) Public() []Info {
	result := make([]Info, 0, len(c.Models))
	for _, item := range c.Models {
		if item.Generation == nil && !item.generationOnly() && !item.ConnectionOnly() && !item.ModelUnavailable() {
			result = append(result, item.Info())
		}
	}
	sort.Slice(result, func(i, j int) bool { return result[i].Key < result[j].Key })
	return result
}

// Info projects metadata without exposing configuration credentials.
func (item Configured) Info() Info {
	options := []string(nil)
	if !item.catalogResolved {
		fillMissingModelMetadata(&item)
	}
	request := provider.CatalogModelRequest(item.providerConfig(), item.providerMetadata())
	options = provider.SessionReasoningOptions(request)
	modelName := item.discoveredName
	if modelName == "" {
		modelName = provider.ModelDisplayNameFor(item.ProviderID, item.ID)
	}
	if item.discoveredReasoning != nil {
		item.catalogReasoning = item.discoveredReasoning.Supported
	}
	baseURL := ""
	if item.ProviderID == "custom" || (item.Provider == "openai-chat" || item.Provider == "openai-responses") && (item.ProviderID == "" || item.ProviderID == "openai") {
		baseURL = item.BaseURL
	}
	return Info{Kind: item.Kind(), Disabled: item.Disabled, ProxyID: item.ProxyID, Key: item.Key, ConnectionID: item.ConnectionID, Name: item.Name, ModelName: modelName, Recognized: item.Recognized(), Provider: item.Provider, ProviderID: item.ProviderID, ID: item.ID, BaseURL: baseURL, Tools: item.Tools, Context: item.Context, InputLimit: item.inputLimit, OutputLimit: item.outputLimit, CatalogReasoning: item.catalogReasoning, Status: item.status, InputModalities: provider.SupportedInputModalities(item.Provider, item.EffectiveInputModalities()), OutputModalities: item.outputModalities, DiscoverySource: item.discoverySource, ReasoningOptions: options, ProcessingTiers: provider.ProcessingOptions(request)}
}

// Recognized reports available catalog or explicit capability metadata, including
// provider discovery. Text-only and non-reasoning models remain recognized.
func (m Configured) Recognized() bool {
	return m.catalogResolved || m.metadataKnown || len(m.InputModalities) > 0 || len(m.inputModalities) > 0 || provider.ModelMetadataKnownFor(m.ProviderID, m.ID)
}

func (m Configured) EffectiveInputModalities() []string {
	if m.inputModalities != nil {
		return m.inputModalities
	}
	if len(m.InputModalities) > 0 {
		return m.InputModalities
	}
	// Custom directories often supply only IDs. Resolve their capabilities at
	// read time so metadata refreshes apply without reconnecting the provider.
	return provider.ModelInputModalitiesFor(m.ProviderID, m.ID)
}

func localLoopback(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// CredentialEnvironment names must be excluded from worker process environments.
func (c Catalog) CredentialEnvironment() []string { return slices.Clone(c.credentialEnv) }

// WithDiscoverySource labels a live inventory entry without writing derived data to the saved models section.
func (m Configured) WithDiscoverySource(source string) Configured {
	m.discoverySource = source
	return m
}

// DiscoveredProcessingTiers returns live-discovered processing tier
// declarations, preserving nil (absent/unknown) vs empty (declared none).
func (m Configured) DiscoveredProcessingTiers() []string {
	return slices.Clone(m.processingTiers)
}

// WithStatus updates inventory availability without changing the saved configuration.
func (m Configured) WithStatus(status string) Configured {
	m.status = status
	return m
}

// Available reports whether the inventory permits selecting this model.
func (m Configured) Available() bool {
	return m.ChatEligible() && !m.Disabled && (m.status == "" || m.status == "active" || m.status == "deprecated")
}

func (m Configured) Kind() string {
	if m.Generation != nil {
		return m.Generation.Kind
	}
	if m.modelKind != "" {
		return provider.ConversationCategory(m.modelKind)
	}
	return provider.ConversationCategory(provider.DeclaredModelKind(m.ProviderID, m.ID))
}
func (m Configured) ChatEligible() bool {
	kind := m.Kind()
	return m.Generation == nil && !m.generationOnly() && !m.ConnectionOnly() && (kind == "" || kind == "chat") && (len(m.outputModalities) == 0 || slices.Contains(m.outputModalities, "text"))
}
