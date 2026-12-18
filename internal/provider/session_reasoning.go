package provider

import (
	"errors"
	"slices"
	"strconv"
	"strings"

	modelcfg "vista/internal/model"
)

// ApplyReasoningEffort translates a supported session choice into protocol
// request options. An empty choice preserves the configured model defaults.
func ApplyReasoningEffort(model *modelcfg.Model, effort string) error {
	if effort == "" {
		return nil
	}
	if !slices.Contains(SessionReasoningOptions(*model), effort) {
		return errors.New("selected model does not support this reasoning effort")
	}
	model.ReasoningEffort, model.Effort, model.ThinkingLevel = "", "", ""
	model.Thinking, model.EnableThinking, model.ThinkingBudget = nil, nil, nil
	model.ChatReasoningOverride = false
	if model.OpenRouter != nil {
		options := *model.OpenRouter
		options.Reasoning = nil
		model.OpenRouter = &options
	}
	model.ReasoningChoice = effort
	if effort == "default" {
		return nil
	}
	controls := controlsFor(*model)
	if (effort == "off" || effort == "on") && ((controls.toggle && supportsToggleControl(*model, controls)) || !slices.Contains(controls.efforts, effort)) {
		applyToggleControl(model, effort == "on")
		return nil
	}
	if value, ok := strings.CutPrefix(effort, "budget:"); ok {
		budget, _ := strconv.Atoi(value) // Membership above validates this preset.
		applyBudgetControl(model, budget)
		return nil
	}
	apply := protocolAdapters[model.Provider].applyReasoning
	if apply == nil {
		return errors.New("selected model has no adjustable reasoning effort")
	}
	apply(model, effort)
	return nil
}

// SessionReasoningOptions exposes only controls that the selected transport
// can encode. A model with no controllable effort remains eligible for use
// with its defaults, including automatic selection.
func SessionReasoningOptions(model modelcfg.Model) []string {
	if protocolAdapters[model.Provider].applyReasoning == nil {
		return nil
	}
	if model.Provider == "gemini" || model.Provider == "vertex-gemini" {
		model.ID = strings.TrimPrefix(model.ID, "models/")
	}
	controls := controlsFor(model)
	var choices []string
	hasToggle := controls.toggle && supportsToggleControl(model, controls)
	if hasToggle {
		choices = append(choices, "off", "on")
	}
	if controls.budget != nil && supportsBudgetControl(model) {
		for _, choice := range budgetChoices(model, *controls.budget) {
			if hasToggle && choice == "budget:0" {
				continue
			}
			choices = append(choices, choice)
		}
	}
	efforts := controls.efforts
	if hasToggle {
		efforts = slices.DeleteFunc(slices.Clone(efforts), func(effort string) bool {
			return effort == "off" || effort == "none"
		})
	}
	switch model.Provider {
	case "anthropic", "vertex-anthropic":
		return append(choices, slices.DeleteFunc(slices.Clone(efforts), func(effort string) bool { return effort == "off" })...)
	case "gemini", "vertex-gemini":
		for _, effort := range efforts {
			if slices.Contains([]string{"minimal", "low", "medium", "high", "xhigh", "default"}, effort) {
				choices = append(choices, effort)
			}
		}
		return choices
	case "bedrock":
		if !strings.Contains(model.ID, "anthropic.") && !strings.Contains(model.ID, "openai.") && !strings.Contains(model.ID, "amazon.nova-2-lite") && !strings.Contains(model.ID, "amazon.ergo") {
			return nil
		}
	case "cohere":
		// Cohere /v2/chat only encodes thinking enabled/disabled (plus optional
		// token_budget), so only binary effort lists (none/high) map cleanly.
		for _, effort := range controls.efforts {
			if !slices.Contains([]string{"default", "none", "high"}, effort) {
				return choices
			}
		}
		return append(choices, efforts...)
	case "vercel-gateway":
		switch vercelGatewayCreator(model.ID) {
		case "anthropic":
			return append(choices, slices.DeleteFunc(slices.Clone(efforts), func(effort string) bool { return effort == "off" })...)
		case "google":
			if !vercelGatewayGeminiModel(model.ID) {
				return nil
			}
			if controls.budget != nil {
				return choices
			}
			for _, effort := range efforts {
				if slices.Contains([]string{"minimal", "low", "medium", "high", "xhigh", "default"}, effort) {
					choices = append(choices, effort)
				}
			}
			return choices
		case "openai", "alibaba", "xai", "spacexai", "mistral", "amazon":
			return append(choices, efforts...)
		default:
			return nil
		}
	}
	return append(choices, efforts...)
}

func applyResponsesReasoning(model *modelcfg.Model, effort string) {
	model.ReasoningEffort = effort
}

func applyChatReasoning(model *modelcfg.Model, effort string) {
	if openRouterStyleProvider(model.ProviderID) {
		options := modelcfg.OpenRouterOptions{}
		if model.OpenRouter != nil {
			options = *model.OpenRouter
		}
		options.Reasoning = &modelcfg.OpenRouterReasoning{Effort: effort}
		model.OpenRouter = &options
		return
	}
	if effort == "adaptive" {
		model.Thinking = &modelcfg.ThinkingOption{Type: "adaptive"}
		return
	}
	model.ReasoningEffort, model.ChatReasoningOverride = effort, true
	if model.ProviderID == "deepseek" || zaiChatProvider(model.ProviderID) {
		kind := "enabled"
		if effort == "none" {
			kind = "disabled"
		}
		model.Thinking = &modelcfg.ThinkingOption{Type: kind}
	}
}

func applyAnthropicThinking(model *modelcfg.Model) {
	controls := controlsFor(*model)
	version := claudeVersionPattern.FindStringSubmatch(strings.ToLower(model.ID))
	manual := version != nil && version[1] == "4" && version[2] == "5"
	if controls.budget != nil && (len(controls.efforts) == 0 || manual) {
		minimum, maximum := budgetBounds(*model, *controls.budget)
		// A toggle or native effort does not specify a token count. Use Vista's
		// existing manual-thinking default within the published/transport bounds.
		applyBudgetControl(model, min(max(16000, minimum), maximum))
	} else {
		model.Thinking = &modelcfg.ThinkingOption{Type: "adaptive"}
	}
}

func applyAnthropicReasoning(model *modelcfg.Model, effort string) {
	if effort == "none" {
		model.Thinking = &modelcfg.ThinkingOption{Type: "disabled"}
	} else {
		applyAnthropicThinking(model)
		model.Effort = effort
	}
}

func applyGeminiReasoning(model *modelcfg.Model, effort string) {
	model.ThinkingLevel = effort
}

func applyBedrockReasoning(model *modelcfg.Model, effort string) {
	if strings.Contains(model.ID, "anthropic.") {
		applyAnthropicReasoning(model, effort)
		model.ReasoningEffort, model.Effort = model.Effort, ""
	} else {
		applyResponsesReasoning(model, effort)
	}
}

func applyCohereReasoning(model *modelcfg.Model, effort string) {
	kind := "enabled"
	if effort == "none" {
		kind = "disabled"
	}
	model.Thinking = &modelcfg.ThinkingOption{Type: kind}
}

func applyVercelGatewayReasoning(model *modelcfg.Model, effort string) {
	switch vercelGatewayCreator(model.ID) {
	case "anthropic":
		applyAnthropicReasoning(model, effort)
	case "google":
		applyGeminiReasoning(model, effort)
	default:
		applyResponsesReasoning(model, effort)
	}
}
