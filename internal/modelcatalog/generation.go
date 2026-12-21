package modelcatalog

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"vista/internal/generation"
	"vista/internal/model"
	"vista/internal/provider"
)

const (
	generationProvider          = "generation"
	maxComfyWorkflowBytes       = 128 << 10
	maxComfyOptionsBytes        = 160 << 10
	maxComfyWorkflowFieldLength = 64
)

// Omit secrets from public settings; only connection-local owner metadata is
// needed to restore the form. Catalog metadata supplies suggestions, not auth.
type GenerationSetting struct {
	Kind        string          `json:"kind"`
	Adapter     string          `json:"adapter"`
	Model       string          `json:"model"`
	Connection  string          `json:"connection,omitempty"`
	Options     json.RawMessage `json:"options,omitempty"`
	HasWorkflow bool            `json:"hasWorkflow,omitempty"`
}

type GenerationEdit struct {
	Kind       string          `json:"kind"`
	Adapter    string          `json:"adapter"`
	Model      string          `json:"model"`
	Connection string          `json:"connection,omitempty"`
	Options    json.RawMessage `json:"options,omitempty"`
}

func (c Catalog) GenerationSettings() []GenerationSetting {
	items := []GenerationSetting{}
	for _, m := range c.Models {
		if m.Generation != nil {
			ref := m.Generation.Connection
			if source, ok := c.generationConnection(ref, m.ProviderID, m.Generation.Kind, true); ok {
				ref = source.GenerationConnectionRef()
			}
			items = append(items, GenerationSetting{Kind: m.Generation.Kind, Adapter: m.ProviderID, Model: m.ID, Connection: ref, Options: publicWorkflowOptions(m.Generation.Options), HasWorkflow: len(m.Generation.Options) != 0})
		}
	}
	return items
}

func (c Catalog) EditGeneration(edit GenerationEdit) (Catalog, error) {
	if edit.Kind != model.ImageOutput && edit.Kind != model.VideoOutput && edit.Kind != model.DecisionOutput {
		return c, errors.New("invalid generation purpose")
	}
	out := c
	out.Models = nil
	var prior Configured
	for _, row := range c.Models {
		if row.Generation != nil && row.Generation.Kind == edit.Kind {
			prior = row
			continue
		}
		out.Models = append(out.Models, row)
	}
	if edit.Adapter == "" && edit.Model == "" && edit.Connection == "" && len(edit.Options) == 0 {
		return out, nil
	}
	if !generation.ValidateModelID(edit.Model) {
		return c, errors.New("choose a valid model for this operation")
	}
	source, ok := c.generationConnection(edit.Connection, edit.Adapter, edit.Kind, false)
	if !ok {
		return c, errors.New("choose a saved, enabled connection and a compatible API format")
	}
	adapter := edit.Adapter
	if adapter == "" {
		adapter = source.GenerationAdapters(edit.Kind)[0]
	}
	if k := provider.DeclaredModelKind(generation.CatalogProviderID(adapter), edit.Model); k != "" && k != edit.Kind && !generation.DeclaredChoice(adapter, edit.Kind, edit.Model) && !(k == "chat" && adapter == "openai-codex") {
		return c, errors.New("the selected model has a different output category")
	}
	row := Configured{Key: "generation-" + edit.Kind, Provider: generationProvider, ProviderID: adapter, ID: edit.Model, Generation: &model.GenerationBinding{Kind: edit.Kind, Connection: source.GenerationConnectionRef(), Options: edit.Options}}
	priorSource, priorOK := Configured{}, false
	if prior.Generation != nil {
		priorSource, priorOK = c.generationConnection(prior.Generation.Connection, prior.ProviderID, edit.Kind, true)
	}
	if adapter == "comfy" && priorOK && priorSource.GenerationConnectionRef() == source.GenerationConnectionRef() {
		var previous, next map[string]json.RawMessage
		_ = json.Unmarshal(prior.Generation.Options, &previous)
		if json.Unmarshal(edit.Options, &next) == nil && next != nil && next["workflow"] == nil && previous["workflow"] != nil {
			next["workflow"] = previous["workflow"]
			encoded, err := marshalJSON(next)
			if err != nil {
				return c, errors.New("invalid generation binding")
			}
			row.Generation.Options = encoded
		}
	}
	if err := validateGeneration(row); err != nil {
		return c, err
	}
	if slices.ContainsFunc(out.Models, func(m Configured) bool { return m.Key == row.Key }) {
		return c, errors.New("generation setting key conflicts with an existing model key")
	}
	out.Models = append(out.Models, row)
	return out, nil
}

func (c Catalog) generationConnection(ref, adapter, kind string, allowDisabled bool) (Configured, bool) {
	if ref == "" {
		return Configured{}, false
	}
	// Prefer a stable connection identity, but accept old binding anchor keys.
	for _, byID := range []bool{true, false} {
		for _, row := range c.Models {
			if row.Generation != nil || (byID && row.ConnectionID != ref) || (!byID && row.Key != ref) {
				continue
			}
			if row.Disabled && !allowDisabled {
				return Configured{}, false
			}
			adapters := row.GenerationAdapters(kind)
			if (adapter == "" && len(adapters) == 1) || (adapter != "" && slices.Contains(adapters, adapter)) {
				return row, true
			}
			return Configured{}, false
		}
	}
	return Configured{}, false
}

func validateGeneration(m Configured) error {
	_, ok := generation.Find(m.ProviderID, m.Generation.Kind)
	if m.Provider != generationProvider || !ok || !generation.ValidateModelID(m.ID) || m.Generation.Connection == "" || len(m.Generation.Connection) > 64 || len(m.Generation.Options) > maxComfyOptionsBytes {
		return errors.New("invalid generation binding")
	}
	if m.BaseURL != "" || m.APIKey != "" || m.ProxyID != "" || len(m.Headers) != 0 || m.AccessToken != "" || m.AuthToken != "" {
		return errors.New("a specialized model uses its saved connection's credentials and address")
	}
	if m.ProviderID == "comfy" {
		return validateComfyOptions(m.Generation.Options)
	} else if len(m.Generation.Options) != 0 {
		return errors.New("generation options are only accepted for ComfyUI")
	}
	return nil
}

func validateComfyOptions(raw json.RawMessage) error {
	var opt struct {
		Workflow      json.RawMessage `json:"workflow"`
		PromptNode    string          `json:"promptNode"`
		PromptField   string          `json:"promptField"`
		ImageNode     string          `json:"imageNode"`
		ImageField    string          `json:"imageField"`
		OutputNode    string          `json:"outputNode"`
		Cloud         bool            `json:"cloud"`
		RandomizeSeed *bool           `json:"randomizeSeed"`
	}
	if json.Unmarshal(raw, &opt) != nil {
		return errors.New("select a ComfyUI API workflow with prompt and output nodes")
	}
	workflow := bytes.TrimSpace(opt.Workflow)
	if len(workflow) == 0 || workflow[0] != '{' {
		return errors.New("select a ComfyUI API workflow with prompt and output nodes")
	}
	if len(workflow) > maxComfyWorkflowBytes {
		return errors.New("ComfyUI API workflow exceeds the 128 KiB limit")
	}
	var rawNodes map[string]json.RawMessage
	if json.Unmarshal(workflow, &rawNodes) != nil || len(rawNodes) == 0 {
		return errors.New("select a valid ComfyUI API workflow JSON object")
	}
	if nodesField, ok := rawNodes["nodes"]; ok && bytes.HasPrefix(bytes.TrimSpace(nodesField), []byte("[")) {
		return errors.New("export the workflow in ComfyUI API Format (not the default UI workflow JSON)")
	}
	promptNode := strings.TrimSpace(opt.PromptNode)
	outputNode := strings.TrimSpace(opt.OutputNode)
	imageNode := strings.TrimSpace(opt.ImageNode)
	if promptNode == "" || outputNode == "" {
		return errors.New("select a ComfyUI API workflow with prompt and output nodes")
	}
	promptField := strings.TrimSpace(opt.PromptField)
	if promptField == "" {
		promptField = "text"
	}
	if !validComfyFieldName(promptField) {
		return errors.New("invalid ComfyUI prompt field name")
	}
	promptInputs, ok := comfyNodeInputs(rawNodes, promptNode)
	if !ok {
		return fmt.Errorf("ComfyUI prompt node %q was not found in the workflow", promptNode)
	}
	if val, exists := promptInputs[promptField]; !exists || isComfyNodeLink(val) {
		return fmt.Errorf("ComfyUI prompt node %q has no editable %q input", promptNode, promptField)
	}
	if _, ok := comfyNodeInputs(rawNodes, outputNode); !ok {
		return fmt.Errorf("ComfyUI output node %q was not found in the workflow", outputNode)
	}
	if imageNode != "" {
		imageField := strings.TrimSpace(opt.ImageField)
		if imageField == "" {
			imageField = "image"
		}
		if !validComfyFieldName(imageField) {
			return errors.New("invalid ComfyUI image field name")
		}
		imageInputs, ok := comfyNodeInputs(rawNodes, imageNode)
		if !ok {
			return fmt.Errorf("ComfyUI image node %q was not found in the workflow", imageNode)
		}
		if val, exists := imageInputs[imageField]; !exists || isComfyNodeLink(val) {
			return fmt.Errorf("ComfyUI image node %q has no editable %q input", imageNode, imageField)
		}
	}
	return nil
}

func comfyNodeInputs(nodes map[string]json.RawMessage, id string) (map[string]json.RawMessage, bool) {
	raw, ok := nodes[id]
	if !ok {
		return nil, false
	}
	var node struct {
		Inputs map[string]json.RawMessage `json:"inputs"`
	}
	if json.Unmarshal(raw, &node) != nil || node.Inputs == nil {
		return nil, false
	}
	return node.Inputs, true
}

func isComfyNodeLink(raw json.RawMessage) bool {
	return bytes.HasPrefix(bytes.TrimSpace(raw), []byte("["))
}

func validComfyFieldName(name string) bool {
	if name == "" || len(name) > maxComfyWorkflowFieldLength {
		return false
	}
	for _, r := range name {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

func (c Catalog) GenerationTarget(row Configured) model.GenerationTarget {
	target := model.GenerationTarget{Kind: row.Generation.Kind, Options: row.Generation.Options, Model: model.Model{ProviderID: row.ProviderID, ID: row.ID}}
	source, ok := c.generationConnection(row.Generation.Connection, row.ProviderID, row.Generation.Kind, false)
	if !ok {
		target.Error = "The configured generation connection is unavailable. Check model settings."
		return target
	}
	request := provider.CatalogModelRequest(source.providerConfig(), source.providerMetadata())
	request.ProxyID, request.CodexCredentialPath = source.ProxyID, source.codexCredentialPath
	target.Connection = &request
	return target
}

func publicWorkflowOptions(raw json.RawMessage) json.RawMessage {
	if len(raw) == 0 {
		return nil
	}
	var options map[string]json.RawMessage
	if json.Unmarshal(raw, &options) != nil {
		return nil
	}
	out := map[string]json.RawMessage{}
	for _, field := range []string{"promptNode", "promptField", "imageNode", "imageField", "outputNode", "cloud", "randomizeSeed"} {
		if value, ok := options[field]; ok {
			out[field] = value
		}
	}
	result, _ := marshalJSON(out)
	return result
}
