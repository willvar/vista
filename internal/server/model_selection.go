package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"vista/internal/modelcatalog"

	modelcfg "vista/internal/model"
	"vista/internal/provider"
	"vista/internal/store"
)

func decodeSelectionBody(w http.ResponseWriter, r *http.Request, value any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, 32<<10)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if decoder.Decode(value) != nil || decoder.Decode(new(any)) != io.EOF {
		http.Error(w, "invalid request body", 400)
		return false
	}
	return true
}

func (a *App) preferences(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	switch r.Method {
	case http.MethodGet:
		value, err := a.store.Preferences(r.Context())
		if err != nil {
			http.Error(w, "could not read preferences", 500)
			return
		}
		jsonOut(w, value)
	case http.MethodPatch:
		var patch store.PreferencesPatch
		if !decodeSelectionBody(w, r, &patch) {
			return
		}
		if patch.ManualModelKey != nil && len(*patch.ManualModelKey) > 512 {
			http.Error(w, "invalid preference", 400)
			return
		}
		if len(patch.ReasoningByModelID) > 20000 {
			http.Error(w, "too many model preferences", 400)
			return
		}
		for id, effort := range patch.ReasoningByModelID {
			if id == "" || len(id) > 512 || len(effort) > 32 {
				http.Error(w, "invalid model reasoning preference", 400)
				return
			}
		}
		if len(patch.ReasoningByModelKey) != 0 {
			catalog := a.modelsSnapshot()
			for key, effort := range patch.ReasoningByModelKey {
				model, _, err := catalog.ResolveEnabled(key)
				if key == "" || effort == "" || err != nil || modelcatalog.ApplyReasoningEffort(&model, effort) != nil {
					http.Error(w, "invalid model reasoning default", http.StatusBadRequest)
					return
				}
			}
		}
		value, err := a.store.PatchPreferences(r.Context(), patch)
		if err != nil {
			http.Error(w, "could not save preferences", 500)
			return
		}
		if patch.ShowUnrecognizedModels != nil || len(patch.ReasoningByModelKey) > 0 || len(patch.ReasoningByModelID) > 0 {
			a.updates.notify("models")
		}
		if patch.Branching != nil {
			a.updates.notify("status")
		}
		jsonOut(w, value)
	default:
		http.Error(w, "method", 405)
	}
}

var errModelSelectionChanged = errors.New("model settings changed; choose a model again")

func (a *App) modelSelectionRevision() uint64 {
	a.modelMu.RLock()
	defer a.modelMu.RUnlock()
	return a.modelRevision
}

// Resolve credentials and model capabilities before locking. Only the final
// selection write is serialized with disabling or deleting a connection.
func (a *App) saveSessionModelSelection(ctx context.Context, id string, patch store.SessionSelectionPatch, revision uint64) (store.Session, error) {
	a.modelMu.RLock()
	defer a.modelMu.RUnlock()
	if revision != a.modelRevision {
		return store.Session{}, errModelSelectionChanged
	}
	for _, choice := range []struct {
		key        *string
		connection *string
	}{
		{patch.ModelOverrideKey, &patch.ModelOverrideConnection},
		{patch.ManualModelKey, &patch.ManualModelConnection},
	} {
		if choice.key == nil || *choice.key == "" {
			continue
		}
		index := slices.IndexFunc(a.models.Models, func(row configuredModel) bool { return row.Key == *choice.key && row.Available() })
		if index < 0 {
			return store.Session{}, errModelSelectionChanged
		}
		*choice.connection = a.models.Models[index].GenerationConnectionRef()
	}
	return a.store.PatchSessionSelection(ctx, id, patch)
}

func (a *App) initializeSessionSelection(ctx context.Context, id string) (store.Session, error) {
	revision := a.modelSelectionRevision()
	prefs, err := a.store.Preferences(ctx)
	if err != nil {
		return store.Session{}, err
	}
	key := ""
	catalog := a.modelsSnapshot()
	preferred := visibleModelKey(catalog, prefs.ManualModelKey, prefs.ShowUnrecognizedModels)
	_, selected, resolveErr := catalog.Resolve(preferred)
	if preferred == "" || resolveErr != nil {
		preferred = initialVisibleModelKey(catalog, prefs.ShowUnrecognizedModels)
		if preferred != "" {
			_, selected, resolveErr = catalog.Resolve(preferred)
		}
	}
	if resolveErr == nil && preferred != "" {
		key = selected
	}
	return a.saveSessionModelSelection(ctx, id, store.SessionSelectionPatch{ManualModelKey: &key}, revision)
}

func selectableChatModel(row configuredModel, showUnrecognized bool) bool {
	return row.Available() && (showUnrecognized || row.Recognized())
}

func configuredChatKey(catalog modelCatalog, showUnrecognized bool) string {
	for _, row := range catalog.Models {
		if (catalog.Default == "" || row.Key == catalog.Default) && selectableChatModel(row, showUnrecognized) {
			return row.Key
		}
	}
	return ""
}

func initialVisibleModelKey(catalog modelCatalog, showUnrecognized bool) string {
	if catalog.DefaultMissing() {
		return ""
	}
	first := ""
	for _, model := range catalog.Models {
		if !model.Available() || !showUnrecognized && !model.Recognized() {
			continue
		}
		if first != "" {
			return ""
		}
		first = model.Key
	}
	return first
}

// Never replace a saved or explicit choice with a different connection.
func visibleModelKey(catalog modelCatalog, key string, showUnrecognized bool) string {
	if key == "" {
		return initialVisibleModelKey(catalog, showUnrecognized)
	}
	for _, model := range catalog.Models {
		if model.Key == key && (!model.Available() || !showUnrecognized && !model.Recognized()) {
			return ""
		}
	}
	return key
}

// Resolve at execution time, not when a session is created. Older installations
// remembered one choice per ID; a connection-specific choice takes precedence.
func defaultReasoningEffort(prefs store.Preferences, key, id string, options []string) string {
	if len(options) == 0 {
		return ""
	}
	effort, found := prefs.ReasoningByModelKey[key]
	if !found {
		effort = prefs.ReasoningByModelID[id]
	}
	if slices.Contains(options, effort) {
		return effort
	}
	if options[0] == "off" && len(options) > 1 {
		return options[1]
	}
	return options[0]
}

// Return only the override for persistence, never the resolved default. An
// explicit empty value follows Vista; "default" selects the provider's default.
func applySelectedReasoning(model *modelcfg.Model, session store.Session, input *string, prefs store.Preferences) (string, error) {
	if input != nil && *input != "" {
		return *input, modelcatalog.ApplyReasoningEffort(model, *input)
	}
	options := provider.SessionReasoningOptions(*model)
	if input == nil && model.Key == session.ManualModelKey && slices.Contains(options, session.ManualReasoningEffort) {
		return session.ManualReasoningEffort, modelcatalog.ApplyReasoningEffort(model, session.ManualReasoningEffort)
	}
	effort := defaultReasoningEffort(prefs, model.Key, model.ID, options)
	return "", modelcatalog.ApplyReasoningEffort(model, effort)
}

// conversationOverride resolves only an eligible enabled chat model. Clearing
// an override is allowed even if no default is currently configured.
func (a *App) conversationOverride(ctx context.Context, key string) (string, error) {
	if len(key) > 512 {
		return "", errors.New("invalid model selection")
	}
	prefs, err := a.store.Preferences(ctx)
	if err != nil {
		return "", err
	}
	catalog := a.modelsWithConfiguredDefault()
	if key == "" {
		return configuredChatKey(catalog, prefs.ShowUnrecognizedModels), nil
	}
	if visibleModelKey(catalog, key, prefs.ShowUnrecognizedModels) == "" {
		return "", errors.New("choose an available conversation model")
	}
	_, selected, err := catalog.ResolveEnabled(key)
	return selected, err
}

func (a *App) sessionSelection(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodPatch {
		http.Error(w, "method", 405)
		return
	}
	var patch store.SessionSelectionPatch
	if !decodeSelectionBody(w, r, &patch) {
		return
	}
	if patch.ManualModelKey != nil && len(*patch.ManualModelKey) > 512 || patch.ManualReasoningEffort != nil && len(*patch.ManualReasoningEffort) > 32 {
		http.Error(w, "invalid session selection", 400)
		return
	}
	revision := a.modelSelectionRevision()
	if patch.ModelOverrideKey != nil {
		if patch.ManualModelKey != nil || patch.ManualReasoningEffort != nil || patch.ProcessingTier != nil {
			http.Error(w, "change the model separately from its response settings", 400)
			return
		}
		key, err := a.conversationOverride(r.Context(), *patch.ModelOverrideKey)
		if err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		patch.ManualModelKey = &key
	}
	hasExplicitModel := patch.ManualModelKey != nil && *patch.ManualModelKey != "" && patch.ModelOverrideKey == nil
	hasTier := patch.ProcessingTier != nil && *patch.ProcessingTier != ""
	if hasTier && !hasExplicitModel {
		http.Error(w, "a processing tier requires an explicit model", 400)
		return
	}
	hasEffort := patch.ManualReasoningEffort != nil && *patch.ManualReasoningEffort != ""
	if hasExplicitModel || hasEffort {
		var key string
		if hasExplicitModel {
			key = *patch.ManualModelKey
		} else {
			session, err := a.store.Get(r.Context(), id)
			if err != nil {
				http.Error(w, "could not load session", 500)
				return
			}
			key = sessionModelKey(session, "")
		}
		model, _, err := a.modelsSnapshot().ResolveEnabled(key)
		if err == nil && hasEffort {
			err = modelcatalog.ApplyReasoningEffort(&model, *patch.ManualReasoningEffort)
		}
		if err == nil && hasTier {
			model.Key = *patch.ManualModelKey
			model = a.processingTierMetadata(r.Context(), model)
			err = provider.ApplyProcessingTier(&model, *patch.ProcessingTier)
		}
		if err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
	}
	value, err := a.saveSessionModelSelection(r.Context(), id, patch, revision)
	if errors.Is(err, errModelSelectionChanged) {
		http.Error(w, err.Error(), http.StatusConflict)
		return
	}
	if errors.Is(err, store.ErrBusy) || errors.Is(err, store.ErrClosed) {
		http.Error(w, "cannot change the model of a closed conversation or one with pending inputs", http.StatusConflict)
		return
	}
	if err != nil {
		http.Error(w, "could not save session selection", 500)
		return
	}
	a.notifySession(id, "sessions")
	jsonOut(w, value)
}

type selectionInput struct {
	ModelKey        string
	ReasoningEffort *string
	ProcessingTier  *string // Nil inherits only for the same selected model.
}

func applyManualSelection(model *modelcfg.Model, session store.Session, input selectionInput, prefs store.Preferences) (string, error) {
	tier := ""
	if model.Key == session.ManualModelKey {
		tier = session.ProcessingTier
	}
	if input.ProcessingTier != nil {
		tier = *input.ProcessingTier
	}
	effort, err := applySelectedReasoning(model, session, input.ReasoningEffort, prefs)
	if err != nil {
		return "", err
	}
	return effort, provider.ApplyProcessingTier(model, tier)
}

// A reset leaves the historic run key alone. A revision with neither saved
// choice means it must no longer participate in selecting future models.
func sessionFollowsModelDefault(session store.Session) bool {
	return session.ModelOverrideRevision > 0 && session.ModelOverrideKey == "" && session.ManualModelKey == ""
}

func sessionModelKey(session store.Session, explicit string) string {
	if explicit != "" {
		return explicit
	}
	if session.ModelOverrideKey != "" {
		return session.ModelOverrideKey
	}
	if session.ManualModelKey != "" {
		return session.ManualModelKey
	}
	if sessionFollowsModelDefault(session) {
		return ""
	}
	return session.ModelKey
}

func sessionVisibleModelKey(catalog modelCatalog, session store.Session, key string, showUnrecognized bool) string {
	if key == "" && (catalog.Default == "" || sessionFollowsModelDefault(session)) {
		return configuredChatKey(catalog, showUnrecognized)
	}
	return visibleModelKey(catalog, key, showUnrecognized)
}

func (a *App) resolveSelection(ctx context.Context, sessionID string, input selectionInput) (modelcfg.Model, string, error) {
	revision := a.modelSelectionRevision()
	session, err := a.store.Get(ctx, sessionID)
	if err != nil {
		return modelcfg.Model{}, "", err
	}
	key := sessionModelKey(session, input.ModelKey)
	prefs, err := a.store.Preferences(ctx)
	if err != nil {
		return modelcfg.Model{}, "", err
	}
	key = sessionVisibleModelKey(a.modelsWithConfiguredDefault(), session, key, prefs.ShowUnrecognizedModels)
	if key == "" {
		return modelcfg.Model{}, "", errors.New("Choose an available conversation model in Settings")
	}
	model, key, err := a.resolveForRun(ctx, key)
	if err != nil {
		return model, key, err
	}
	model.Key = key
	if input.ProcessingTier != nil && *input.ProcessingTier != "" || session.ManualModelKey == key && session.ProcessingTier != "" {
		model = a.processingTierMetadata(ctx, model)
	}
	effort, err := applyManualSelection(&model, session, input, prefs)
	if err != nil {
		return modelcfg.Model{}, "", err
	}
	patch := store.SessionSelectionPatch{}
	if !sessionFollowsModelDefault(session) {
		patch = store.SessionSelectionPatch{ManualModelKey: &key, ManualReasoningEffort: &effort, ProcessingTier: &model.ProcessingTier}
	}
	_, err = a.saveSessionModelSelection(ctx, sessionID, patch, revision)
	return model, key, err
}
