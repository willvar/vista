package provider

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"slices"
	"sort"
	"strings"
	"sync/atomic"

	modelcfg "vista/internal/model"
)

// CatalogModel is the normalized subset of a models.dev catalog row that Vista
// retains for routing, capability limits, display names, and reasoning controls.
// Zero limits mean that models.dev did not publish that limit.
type CatalogModel struct {
	Name             string            `json:"name"`
	API              string            `json:"api"`
	Reasoning        bool              `json:"reasoning"`
	Input            []string          `json:"input"`
	Output           []string          `json:"output,omitempty"`
	Kind             string            `json:"kind,omitempty"`
	ContextWindow    int               `json:"contextWindow"`
	MaxTokens        int               `json:"maxTokens"`
	SupportsTools    *bool             `json:"supportsTools,omitempty"`
	Thinking         *CatalogThinking  `json:"thinking,omitempty"`
	ReasoningOptions []ReasoningOption `json:"reasoningOptions,omitempty"`
}

type ReasoningOption = modelcfg.ReasoningOption

// CatalogThinking retains legacy saved models.dev effort lists so pre-schema-2
// cached snapshots continue to recover explicit effort controls without a network read.
type CatalogThinking struct {
	Mode            string            `json:"mode"`
	Efforts         []string          `json:"efforts"`
	DefaultLevel    string            `json:"defaultLevel,omitempty"`
	EffortMap       map[string]string `json:"effortMap,omitempty"`
	SupportsDisplay bool              `json:"supportsDisplay,omitempty"`
	RequiresEffort  bool              `json:"requiresEffort,omitempty"`
}

type modelCatalogFile struct {
	Source        string                               `json:"source"`
	Schema        int                                  `json:"schema,omitempty"`
	Revision      string                               `json:"revision"`
	MediaRevision string                               `json:"mediaRevision,omitempty"`
	ModelCount    int                                  `json:"modelCount"`
	UpdatedAt     string                               `json:"updatedAt,omitempty"`
	Providers     map[string]map[string]CatalogModel   `json:"providers"`
	ProviderNames map[string]string                    `json:"providerNames,omitempty"`
	Types         map[string]map[string]string         `json:"types,omitempty"`
	Specialized   map[string]map[string]OutputMetadata `json:"specialized,omitempty"`
	Media         map[string]map[string]OutputMetadata `json:"media,omitempty"`
	History       []modelsDevRevision                  `json:"history,omitempty"`
	ETags         map[string]string                    `json:"etags,omitempty"`
}

// legacyOMPCatalogFile decodes pre-migration omp-models.json snapshots so
// existing installations immediately reuse their saved models.dev section.
type legacyOMPCatalogFile struct {
	Source    string            `json:"source"`
	UpdatedAt string            `json:"updatedAt,omitempty"`
	ModelsDev *modelsDevCatalog `json:"modelsDev,omitempty"`
}

var (
	emptyModelCatalog ModelCatalogSnapshot
	modelCatalogData  atomic.Pointer[ModelCatalogSnapshot]
)

// ModelCatalogSnapshot is a validated immutable catalog. Downloads can be
// checked against saved connections before they become visible to concurrent readers.
type ModelCatalogSnapshot struct {
	data   modelCatalogFile
	models map[string]map[string]CatalogModel
}

const maxModelCatalogBytes = 12 << 20

var errLegacyCatalogMissingModelsDev = errors.New("legacy catalog does not contain a models.dev snapshot")

func decodeModelCatalog(data []byte) (*ModelCatalogSnapshot, error) {
	if len(data) > maxModelCatalogBytes {
		return nil, errors.New("model catalog exceeds 12 MiB")
	}
	var probe struct {
		Source string `json:"source"`
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	if err := decoder.Decode(&probe); err != nil {
		return nil, fmt.Errorf("decode model catalog: %w", err)
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return nil, errors.New("model catalog has extra data")
	}
	var catalog modelCatalogFile
	switch probe.Source {
	case "models.dev":
		if err := json.Unmarshal(data, &catalog); err != nil {
			return nil, fmt.Errorf("decode model catalog: %w", err)
		}
	case "oh-my-pi":
		var legacy legacyOMPCatalogFile
		if err := json.Unmarshal(data, &legacy); err != nil {
			return nil, fmt.Errorf("decode legacy model catalog: %w", err)
		}
		if legacy.ModelsDev == nil || len(legacy.ModelsDev.Providers) == 0 {
			return nil, errLegacyCatalogMissingModelsDev
		}
		if legacy.ModelsDev.Revision == "" {
			return nil, errors.New("invalid models.dev catalog revision")
		}
		revision, err := legacy.ModelsDev.revision()
		if err != nil || revision != legacy.ModelsDev.Revision {
			return nil, errors.New("models.dev catalog digest does not match its metadata")
		}
		catalog = modelCatalogFileFromModelsDev(legacy.ModelsDev, legacy.UpdatedAt, nil, "")
		normalizeLegacyOpencodeProvider(&catalog)
	default:
		return nil, errors.New("invalid model catalog header")
	}
	if catalog.Revision == "" || len(catalog.Providers) == 0 || catalog.ModelCount <= 0 || catalog.ModelCount > 25000 {
		return nil, errors.New("invalid model catalog header")
	}
	if err := validateCatalogModels(catalog.Providers, catalog.ModelCount); err != nil {
		return nil, fmt.Errorf("invalid models.dev catalog: %w", err)
	}
	if probe.Source == "models.dev" {
		revision, err := catalog.modelsDevCatalog().revision()
		if err != nil || revision != catalog.Revision {
			return nil, errors.New("models.dev catalog digest does not match its metadata")
		}
	}
	for _, previous := range catalog.History {
		if len(previous.Revision) != 64 || previous.ReplacedAt.IsZero() {
			return nil, errors.New("invalid models.dev catalog history")
		}
	}
	for providerID, name := range catalog.ProviderNames {
		if providerID == "" || len(providerID) > 128 || strings.TrimSpace(name) == "" || len(name) > 128 {
			return nil, errors.New("invalid model catalog provider name")
		}
	}
	models := normalizeCatalogModels(catalog.Providers)
	return &ModelCatalogSnapshot{data: catalog, models: models}, nil
}

func modelCatalogFileFromModelsDev(dev *modelsDevCatalog, updatedAt string, media map[string]map[string]OutputMetadata, mediaRevision string) modelCatalogFile {
	return modelCatalogFile{
		Source:        "models.dev",
		Schema:        dev.Schema,
		Revision:      dev.Revision,
		MediaRevision: mediaRevision,
		ModelCount:    dev.ModelCount,
		UpdatedAt:     updatedAt,
		Providers:     dev.Providers,
		ProviderNames: dev.ProviderNames,
		Types:         dev.Types,
		Specialized:   dev.Specialized,
		Media:         media,
		History:       dev.History,
		ETags:         dev.ETags,
	}
}

func (f modelCatalogFile) modelsDevCatalog() *modelsDevCatalog {
	if len(f.Providers) == 0 && f.Revision == "" {
		return nil
	}
	return &modelsDevCatalog{
		Schema:        f.Schema,
		Revision:      f.Revision,
		ModelCount:    f.ModelCount,
		Providers:     f.Providers,
		ProviderNames: f.ProviderNames,
		Types:         f.Types,
		Specialized:   f.Specialized,
		History:       f.History,
		ETags:         f.ETags,
	}
}

// Older snapshots renamed models.dev's "opencode" key to "opencode-zen" to
// match OMP. Restore the canonical models.dev key when reading a legacy file.
func normalizeLegacyOpencodeProvider(catalog *modelCatalogFile) {
	move := func(m map[string]map[string]CatalogModel) {
		if zen, ok := m["opencode-zen"]; ok {
			if _, exists := m["opencode"]; !exists {
				m["opencode"] = zen
			}
			delete(m, "opencode-zen")
		}
	}
	move(catalog.Providers)
	if zen, ok := catalog.Types["opencode-zen"]; ok {
		if _, exists := catalog.Types["opencode"]; !exists {
			catalog.Types["opencode"] = zen
		}
		delete(catalog.Types, "opencode-zen")
	}
	if zen, ok := catalog.Specialized["opencode-zen"]; ok {
		if _, exists := catalog.Specialized["opencode"]; !exists {
			catalog.Specialized["opencode"] = zen
		}
		delete(catalog.Specialized, "opencode-zen")
	}
	if zen, ok := catalog.ProviderNames["opencode-zen"]; ok {
		if _, exists := catalog.ProviderNames["opencode"]; !exists {
			catalog.ProviderNames["opencode"] = zen
		}
		delete(catalog.ProviderNames, "opencode-zen")
	}
	if rev, err := catalog.modelsDevCatalog().revision(); err == nil && rev != "" {
		catalog.Revision = rev
	}
}

func normalizeCatalogModels(source map[string]map[string]CatalogModel) map[string]map[string]CatalogModel {
	normalized := make(map[string]map[string]CatalogModel, len(source))
	for providerID, models := range source {
		rows := maps.Clone(models)
		for id, model := range rows {
			// Older installed snapshots only retained explicit effort entries in
			// models.dev's Thinking field. Recover those without a network read.
			if len(model.ReasoningOptions) == 0 && model.Thinking != nil && len(model.Thinking.Efforts) > 0 {
				model.ReasoningOptions = []ReasoningOption{{Type: "effort", Values: slices.Clone(model.Thinking.Efforts)}}
			}
			rows[id] = model
		}
		normalized[providerID] = rows
	}
	return normalized
}

func validateCatalogModels(providers map[string]map[string]CatalogModel, modelCount int) error {
	if len(providers) == 0 || modelCount <= 0 || modelCount > 25000 {
		return errors.New("invalid model catalog size")
	}
	count := 0
	for providerID, models := range providers {
		if providerID == "" || len(providerID) > 128 || len(models) == 0 {
			return errors.New("invalid model catalog provider entry")
		}
		for modelID, model := range models {
			if modelID == "" || len(modelID) > 512 || model.Name == "" || len(model.Name) > 512 || model.API == "" || len(model.API) > 128 || len(model.Input) == 0 || len(model.Input) > 5 {
				return errors.New("invalid model catalog entry")
			}
			seen := map[string]bool{}
			for _, modality := range model.Input {
				switch modality {
				case "text", "image", "audio", "video", "pdf":
				default:
					return errors.New("invalid model catalog modality")
				}
				if seen[modality] {
					return errors.New("duplicate model catalog modality")
				}
				seen[modality] = true
			}
			if model.ContextWindow < 0 || model.MaxTokens < 0 {
				return errors.New("invalid model catalog limits")
			}
			if model.Thinking != nil {
				if err := validateCatalogThinking(model.Thinking, validEffortValue); err != nil {
					return err
				}
			}
			if err := validateReasoningOptions(model.ReasoningOptions); err != nil {
				return err
			}
			count++
		}
	}
	if count != modelCount {
		return errors.New("model count does not match snapshot")
	}
	return nil
}

func validateCatalogThinking(thinking *CatalogThinking, validEffort func(string) bool) error {
	if thinking.Mode == "" || len(thinking.Mode) > 64 || len(thinking.Efforts) == 0 || len(thinking.Efforts) > 16 {
		return errors.New("invalid model thinking policy")
	}
	efforts := map[string]bool{}
	for _, effort := range thinking.Efforts {
		if !validEffort(effort) || efforts[effort] {
			return errors.New("invalid model thinking effort")
		}
		efforts[effort] = true
	}
	if thinking.DefaultLevel != "" && !efforts[thinking.DefaultLevel] {
		return errors.New("invalid model default thinking effort")
	}
	for effort, wire := range thinking.EffortMap {
		if !efforts[effort] || wire == "" || len(wire) > 64 {
			return errors.New("invalid model thinking effort map")
		}
	}
	return nil
}

func validCatalogEffortName(value string) bool {
	return len(value) > 0 && len(value) <= 64 && strings.TrimSpace(value) == value
}

func validEffortValue(value string) bool {
	switch value {
	case "minimal", "low", "medium", "high", "xhigh", "max":
		return true
	default:
		return false
	}
}

// CurrentModelCatalog returns the active, immutable metadata snapshot. Until a
// snapshot is installed, callers see an empty catalog.
func CurrentModelCatalog() *ModelCatalogSnapshot {
	if catalog := modelCatalogData.Load(); catalog != nil {
		return catalog
	}
	return &emptyModelCatalog
}

// Activate publishes an immutable snapshot in a single operation.
func (catalog *ModelCatalogSnapshot) Activate() {
	modelCatalogData.Store(catalog)
}

// ModelCatalogRevision reports the active catalog revision without making a network call.
func ModelCatalogRevision() string {
	if catalog := CurrentModelCatalog(); catalog != nil {
		return catalog.data.Revision
	}
	return ""
}

func catalogProviderCandidates(providerID string) []string {
	if providerID == "" {
		return nil
	}
	return []string{providerID}
}

func catalogTextModel(model CatalogModel) bool {
	if model.Kind != "" && model.Kind != "chat" || !containsCatalogModality(model.Input, "text") || model.MaxTokens == 0 && model.SupportsTools != nil && !*model.SupportsTools {
		return false
	}
	switch model.API {
	case "openai-completions", "openai-responses", "openai-codex-responses", "azure-openai-responses", "anthropic-messages", "google-generative-ai", "google-gemini-cli", "google-vertex", "bedrock-converse-stream", "openrouter":
		return true
	default:
		return false
	}
}

func cloneCatalogModel(model CatalogModel) CatalogModel {
	model.Input = append([]string(nil), model.Input...)
	model.Output = append([]string(nil), model.Output...)
	if model.SupportsTools != nil {
		tools := *model.SupportsTools
		model.SupportsTools = &tools
	}
	if model.Thinking != nil {
		thinking := *model.Thinking
		thinking.Efforts = append([]string(nil), thinking.Efforts...)
		thinking.EffortMap = mapsClone(thinking.EffortMap)
		model.Thinking = &thinking
	}
	model.ReasoningOptions = cloneReasoningOptions(model.ReasoningOptions)
	return model
}

func (catalog *ModelCatalogSnapshot) model(providerID, modelID string) (CatalogModel, bool) {
	if catalog == nil || modelID == "" {
		return CatalogModel{}, false
	}
	if model, ok := catalog.models[providerID][modelID]; ok {
		return cloneCatalogModel(model), true
	}
	return CatalogModel{}, false
}

// bedrockRegionalPrefixes are AWS cross-region inference profile prefixes.
var bedrockRegionalPrefixes = []string{"us.", "eu.", "apac.", "global.", "au.", "jp.", "ca.", "in.", "us-gov."}

func (catalog *ModelCatalogSnapshot) bedrockSiblingReasoningOptions(modelID string) []ReasoningOption {
	if catalog == nil {
		return nil
	}
	rows := catalog.models["amazon-bedrock"]
	if len(rows) == 0 {
		return nil
	}
	base := modelID
	for _, prefix := range bedrockRegionalPrefixes {
		if trimmed, ok := strings.CutPrefix(modelID, prefix); ok && trimmed != "" {
			base = trimmed
			break
		}
	}
	for _, candidate := range []string{base, "global." + base, "us." + base} {
		if candidate == modelID {
			continue
		}
		if sibling, ok := rows[candidate]; ok && sibling.Reasoning && len(sibling.ReasoningOptions) > 0 {
			return cloneReasoningOptions(sibling.ReasoningOptions)
		}
	}
	return nil
}

// catalogModelForMetadata supplies metadata for provider-scoped and custom
// connections without choosing a wire protocol. Provider-scoped rows always
// win; openai-codex falls back to the canonical openai row for metadata when
// live Codex discovery did not supply a field. For amazon-bedrock reasoning
// rows missing explicit controls, same-provider regional siblings supply them.
// For a custom or unknown service identity, prefer stable common provider
// identities before lexical order, continuing past reasoning rows without
// explicit controls to find an exact-ID row that publishes them.
func catalogModelForMetadata(providerID, modelID string) (CatalogModel, bool) {
	catalog := CurrentModelCatalog()
	if model, ok := catalog.model(providerID, modelID); ok {
		if providerID == "amazon-bedrock" && model.Reasoning && len(model.ReasoningOptions) == 0 {
			if options := catalog.bedrockSiblingReasoningOptions(modelID); len(options) > 0 {
				model.ReasoningOptions = options
			}
		}
		return model, true
	}
	if providerID != "" && providerID != "custom" || catalog == nil || modelID == "" {
		return CatalogModel{}, false
	}
	preferred := []string{"openai", "opencode", "opencode-go", "anthropic", "google", "deepseek", "xai", "alibaba", "moonshotai", "zai", "minimax", "mistral", "cohere"}
	seen := map[string]bool{}
	ordered := make([]string, 0, len(catalog.models)+len(preferred))
	for _, candidate := range preferred {
		seen[candidate] = true
		ordered = append(ordered, candidate)
	}
	rest := make([]string, 0, len(catalog.models))
	for candidate := range catalog.models {
		if !seen[candidate] {
			rest = append(rest, candidate)
		}
	}
	sort.Strings(rest)
	ordered = append(ordered, rest...)
	var first CatalogModel
	foundFirst := false
	for _, candidate := range ordered {
		row, ok := catalog.models[candidate][modelID]
		if !ok {
			continue
		}
		if !foundFirst {
			first, foundFirst = row, true
			if !row.Reasoning || len(row.ReasoningOptions) > 0 {
				return cloneCatalogModel(row), true
			}
			continue
		}
		if row.Reasoning && len(row.ReasoningOptions) > 0 {
			return cloneCatalogModel(row), true
		}
	}
	if foundFirst {
		return cloneCatalogModel(first), true
	}
	return CatalogModel{}, false
}

// CatalogModelMetadata returns a copy of the active row for a provider/model pair.
func CatalogModelMetadata(providerID, modelID string) (CatalogModel, bool) {
	return CurrentModelCatalog().model(providerID, modelID)
}

// CatalogProviderName returns the published display name for providerID when present.
func CatalogProviderName(providerID string) string {
	return CurrentModelCatalog().ProviderName(providerID)
}

func (catalog *ModelCatalogSnapshot) ProviderName(providerID string) string {
	if catalog == nil {
		return ""
	}
	return catalog.data.ProviderNames[providerID]
}

// CatalogModelIDs returns the sorted active model IDs for a provider.
func CatalogModelIDs(providerID string) []string {
	return CurrentModelCatalog().modelIDs(providerID)
}

func (catalog *ModelCatalogSnapshot) modelIDs(providerID string) []string {
	if catalog == nil {
		return nil
	}
	models := catalog.models[providerID]
	if len(models) == 0 {
		return nil
	}
	ids := make([]string, 0, len(models))
	for id := range models {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

func mapsClone(source map[string]string) map[string]string {
	if len(source) == 0 {
		return nil
	}
	cloned := make(map[string]string, len(source))
	for key, value := range source {
		cloned[key] = value
	}
	return cloned
}
