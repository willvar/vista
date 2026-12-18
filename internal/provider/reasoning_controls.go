package provider

import (
	"cmp"
	"errors"
	"slices"
	"sort"
	"strconv"
	"strings"

	modelcfg "vista/internal/model"
)

func cloneReasoningOptions(options []ReasoningOption) []ReasoningOption {
	if options == nil {
		return nil
	}
	cloned := append([]ReasoningOption(nil), options...)
	for i := range cloned {
		cloned[i].Values = slices.Clone(cloned[i].Values)
		if cloned[i].Min != nil {
			value := *cloned[i].Min
			cloned[i].Min = &value
		}
		if cloned[i].Max != nil {
			value := *cloned[i].Max
			cloned[i].Max = &value
		}
	}
	return cloned
}

func modelsDevReasoningOptions(raw []ReasoningOption) ([]ReasoningOption, error) {
	options := cloneReasoningOptions(raw)
	for i := range options {
		for j, value := range options[i].Values {
			if value == "" || value == "null" {
				options[i].Values[j] = "default"
			}
		}
	}
	// Validate structure first so filtering cannot hide a malformed list or
	// duplicate control. Only supported values enter the saved snapshot.
	if err := validateReasoningOptionsMatching(options, validCatalogEffortName); err != nil {
		return nil, err
	}
	for i := range options {
		if options[i].Type == "effort" {
			options[i].Values = slices.DeleteFunc(options[i].Values, func(value string) bool { return !validReasoningEffortValue(value) })
		}
	}
	return slices.DeleteFunc(options, func(option ReasoningOption) bool {
		return option.Type == "effort" && len(option.Values) == 0
	}), nil
}

func validReasoningEffortValue(value string) bool {
	return validEffortValue(value) || value == "none" || value == "off" || value == "default"
}

func validateReasoningOptions(options []ReasoningOption) error {
	return validateReasoningOptionsMatching(options, validReasoningEffortValue)
}

func validateReasoningOptionsMatching(options []ReasoningOption, validEffort func(string) bool) error {
	seen := map[string]bool{}
	for _, option := range options {
		if seen[option.Type] {
			return errors.New("duplicate reasoning control")
		}
		seen[option.Type] = true
		switch option.Type {
		case "effort":
			if len(option.Values) == 0 || len(option.Values) > 16 {
				return errors.New("invalid reasoning effort list")
			}
			for _, value := range option.Values {
				if !validEffort(value) {
					return errors.New("invalid reasoning effort value")
				}
			}
		case "budget_tokens":
			if option.Min != nil && *option.Min < -1 || option.Max != nil && *option.Max < 0 || option.Min != nil && option.Max != nil && *option.Min > *option.Max {
				return errors.New("invalid reasoning budget range")
			}
		case "toggle":
		default:
			return errors.New("unknown reasoning control")
		}
	}
	return nil
}

type reasoningControls struct {
	efforts []string
	budget  *ReasoningOption
	toggle  bool
}

func controlsFor(model modelcfg.Model) reasoningControls {
	if live := model.DiscoveredReasoning; live != nil {
		if !live.Supported {
			return reasoningControls{}
		}
		if live.Options != nil {
			return decodeReasoningControls(live.Options)
		}
	}
	// Custom connections can reuse explicit controls for the exact model ID.
	// This lookup never supplies a route.
	metadata, ok := catalogModelForMetadata(model.ProviderID, strings.TrimPrefix(model.ID, "models/"))
	if !ok || !metadata.Reasoning {
		return reasoningControls{}
	}
	controls := decodeReasoningControls(metadata.ReasoningOptions)
	if (model.ProviderID == "" || model.ProviderID == "custom") && len(controls.efforts) > 0 && !slices.Contains(controls.efforts, "default") {
		controls.efforts = append([]string{"default"}, controls.efforts...)
	}
	return controls
}

func decodeReasoningControls(options []ReasoningOption) (controls reasoningControls) {
	for _, option := range options {
		switch option.Type {
		case "effort":
			for _, value := range option.Values {
				if !slices.Contains(controls.efforts, value) {
					controls.efforts = append(controls.efforts, value)
				}
			}
		case "budget_tokens":
			copy := option
			controls.budget = &copy
		case "toggle":
			controls.toggle = true
		}
	}
	order := []string{"default", "off", "none", "minimal", "low", "medium", "high", "xhigh", "max"}
	slices.SortFunc(controls.efforts, func(a, b string) int {
		return cmp.Compare(slices.Index(order, a), slices.Index(order, b))
	})
	return controls
}

func modelReasoningSupported(model modelcfg.Model) bool {
	if live := model.DiscoveredReasoning; live != nil {
		return live.Supported
	}
	metadata, _ := catalogModelForMetadata(model.ProviderID, model.ID)
	return metadata.Reasoning
}

func supportsBudgetControl(model modelcfg.Model) bool {
	switch model.Provider {
	case "anthropic", "vertex-anthropic", "gemini", "vertex-gemini", "cohere":
		return true
	case "bedrock":
		return strings.Contains(model.ID, "anthropic.")
	case "sap-ai-core":
		return strings.HasPrefix(strings.ToLower(model.ID), "anthropic--")
	case "vercel-gateway":
		switch vercelGatewayCreator(model.ID) {
		case "anthropic", "alibaba":
			return true
		case "google":
			return vercelGatewayGeminiModel(model.ID)
		}
	case "openai-chat":
		return openRouterStyleProvider(model.ProviderID) || alibabaProvider(model.ProviderID)
	}
	return false
}

func supportsToggleControl(model modelcfg.Model, controls reasoningControls) bool {
	manualAnthropicBudgetValid := func() bool {
		if controls.budget == nil {
			return true
		}
		version := claudeVersionPattern.FindStringSubmatch(strings.ToLower(model.ID))
		manual := version != nil && version[1] == "4" && version[2] == "5"
		if len(controls.efforts) > 0 && !manual {
			return true
		}
		minimum, maximum := budgetBounds(model, *controls.budget)
		return minimum <= maximum
	}
	switch model.Provider {
	case "anthropic", "vertex-anthropic":
		return manualAnthropicBudgetValid()
	case "cohere":
		if controls.budget != nil {
			minimum, maximum := budgetBounds(model, *controls.budget)
			return minimum <= maximum
		}
		return true
	case "bedrock":
		if strings.Contains(model.ID, "anthropic.") {
			return manualAnthropicBudgetValid()
		}
		return strings.Contains(model.ID, "amazon.nova-2-lite")
	case "gemini", "vertex-gemini":
		// The budget API defines 0 as off and -1 as dynamic thinking. Gemma 4
		// toggle-only models use thinkingLevel MINIMAL/HIGH; don't invent a
		// mapping for other toggle-only models.
		return controls.budget != nil || (controls.toggle && len(controls.efforts) == 0 && isGemma4Model(model.ID))
	case "vercel-gateway":
		switch vercelGatewayCreator(model.ID) {
		case "anthropic":
			return manualAnthropicBudgetValid()
		case "alibaba":
			return true
		case "google":
			return vercelGatewayGeminiModel(model.ID) && controls.budget != nil
		}
	case "openai-chat":
		return openRouterStyleProvider(model.ProviderID) || alibabaProvider(model.ProviderID) || moonshotProvider(model.ProviderID) || zaiChatProvider(model.ProviderID) || minimaxProvider(model.ProviderID) || model.ProviderID == "deepseek"
	case "openai-responses":
		return alibabaProvider(model.ProviderID)
	}
	return false
}

// Budget choices are Vista presets, labelled with the actual token count. They
// are not native effort values, and are limited by both the published range and
// the selected transport's existing output/budget constraints.
func budgetBounds(model modelcfg.Model, option ReasoningOption) (int, int) {
	minimum, maximum := 1024, 32768
	if option.Min != nil {
		minimum = max(0, *option.Min)
	}
	if option.Max != nil {
		maximum = *option.Max
	}
	switch model.Provider {
	case "anthropic", "vertex-anthropic", "sap-ai-core":
		output := 32000
		if model.OutputLimit > 0 {
			output = min(output, model.OutputLimit)
		}
		minimum, maximum = max(1024, minimum), min(maximum, output/2)
	case "bedrock":
		minimum, maximum = max(1024, minimum), min(maximum, 32768)
		output := model.OutputLimit
		if output <= 0 {
			output = 4096
		}
		maximum = min(maximum, min(output, 64000)/2)
	case "cohere":
		minimum = max(1, minimum)
		if model.OutputLimit > 0 {
			maximum = min(maximum, model.OutputLimit/2)
		}
	case "gemini", "vertex-gemini":
		maximum = min(maximum, 32768)
	case "vercel-gateway":
		switch vercelGatewayCreator(model.ID) {
		case "anthropic":
			output := 32000
			if model.OutputLimit > 0 {
				output = min(output, model.OutputLimit)
			}
			minimum, maximum = max(1024, minimum), min(maximum, output/2)
		case "google":
			maximum = min(maximum, 32768)
		case "alibaba":
			if model.OutputLimit > 0 {
				maximum = min(maximum, model.OutputLimit/2)
			}
		}
	case "openai-chat":
		if openRouterStyleProvider(model.ProviderID) && model.OutputLimit > 0 {
			maximum = min(maximum, model.OutputLimit/2)
		}
		if alibabaProvider(model.ProviderID) && model.MaxCompletionTokens != nil {
			maximum = min(maximum, *model.MaxCompletionTokens/2)
		}
	}
	return minimum, maximum
}

func budgetChoices(model modelcfg.Model, option ReasoningOption) []string {
	minimum, maximum := budgetBounds(model, option)
	if minimum > maximum {
		return nil
	}
	values := []int{minimum, maximum}
	for _, value := range []int{1024, 2048, 8192, 16384, 32768} {
		if value > minimum && value < maximum {
			values = append(values, value)
		}
	}
	sort.Ints(values)
	values = slices.Compact(values)
	choices := make([]string, 0, len(values))
	for _, value := range values {
		choices = append(choices, "budget:"+strconv.Itoa(value))
	}
	return choices
}

func applyBudgetControl(model *modelcfg.Model, budget int) {
	switch model.Provider {
	case "anthropic", "vertex-anthropic", "bedrock", "cohere", "sap-ai-core":
		model.Thinking = &modelcfg.ThinkingOption{Type: "enabled", BudgetTokens: &budget}
	case "gemini", "vertex-gemini":
		model.ThinkingBudget = &budget
	case "vercel-gateway":
		switch vercelGatewayCreator(model.ID) {
		case "anthropic":
			model.Thinking = &modelcfg.ThinkingOption{Type: "enabled", BudgetTokens: &budget}
		case "google":
			model.ThinkingBudget = &budget
		case "alibaba":
			enabled := true
			model.EnableThinking, model.ThinkingBudget = &enabled, &budget
		}
	case "openai-chat":
		if openRouterStyleProvider(model.ProviderID) {
			options := modelcfg.OpenRouterOptions{}
			if model.OpenRouter != nil {
				options = *model.OpenRouter
			}
			options.Reasoning = &modelcfg.OpenRouterReasoning{MaxTokens: &budget}
			model.OpenRouter = &options
		} else {
			enabled := true
			model.EnableThinking, model.ThinkingBudget = &enabled, &budget
		}
	}
}

func applyToggleControl(model *modelcfg.Model, enabled bool) {
	switch model.Provider {
	case "gemini", "vertex-gemini":
		if isGemma4Model(model.ID) && controlsFor(*model).budget == nil {
			if enabled {
				model.ThinkingLevel = "high"
			} else {
				model.ThinkingLevel = "minimal"
			}
			return
		}
		budget := 0
		if enabled {
			budget = -1
		}
		model.ThinkingBudget = &budget
	case "anthropic", "vertex-anthropic", "bedrock":
		if model.Provider == "bedrock" && strings.Contains(model.ID, "amazon.nova-2-lite") {
			kind := "disabled"
			if enabled {
				kind = "enabled"
			}
			model.Thinking = &modelcfg.ThinkingOption{Type: kind}
			return
		}
		if !enabled {
			model.Thinking = &modelcfg.ThinkingOption{Type: "disabled"}
		} else {
			applyAnthropicThinking(model)
		}
	case "cohere":
		kind := "disabled"
		if enabled {
			kind = "enabled"
		}
		model.Thinking = &modelcfg.ThinkingOption{Type: kind}
	case "vercel-gateway":
		switch vercelGatewayCreator(model.ID) {
		case "anthropic":
			if !enabled {
				model.Thinking = &modelcfg.ThinkingOption{Type: "disabled"}
			} else {
				applyAnthropicThinking(model)
			}
		case "google":
			budget := 0
			if enabled {
				budget = -1
			}
			model.ThinkingBudget = &budget
		case "alibaba":
			model.EnableThinking = &enabled
		}
	case "openai-chat", "openai-responses":
		switch {
		case openRouterStyleProvider(model.ProviderID):
			options := modelcfg.OpenRouterOptions{}
			if model.OpenRouter != nil {
				options = *model.OpenRouter
			}
			options.Reasoning = &modelcfg.OpenRouterReasoning{Enabled: &enabled}
			model.OpenRouter = &options
		case alibabaProvider(model.ProviderID):
			model.EnableThinking = &enabled
		default:
			kind := "disabled"
			if enabled {
				kind = "enabled"
				if minimaxProvider(model.ProviderID) {
					kind = "adaptive"
				}
			}
			model.Thinking = &modelcfg.ThinkingOption{Type: kind}
		}
	}
}
