package server

import (
	"context"
	"errors"
	"net/http"

	"vista/internal/modelcatalog"
)

type providerRemovalImpact struct {
	SettingsRevision string            `json:"settingsRevision"`
	Replacement      *replacementModel `json:"replacement,omitempty"`
	Purposes         []string          `json:"purposes"`
	ClearsDefault    bool              `json:"clearsDefault"`
}

// Only labels needed to explain the replacement, not the connection URL.
type replacementModel struct {
	Key       string `json:"key"`
	ID        string `json:"id"`
	Name      string `json:"name,omitempty"`
	ModelName string `json:"modelName,omitempty"`
}

type providerRemoval struct {
	providerRemovalImpact
	anchor         configuredModel
	modelKeys      map[string]bool
	connectionRefs map[string]bool
}

func (a *App) planProviderRemoval(ctx context.Context, snapshot modelSettingsSnapshot, key string) (providerRemoval, error) {
	plan := providerRemoval{
		providerRemovalImpact: providerRemovalImpact{SettingsRevision: a.modelSettingsVersion(snapshot.revision), Purposes: []string{}},
		modelKeys:             map[string]bool{}, connectionRefs: map[string]bool{},
	}
	for _, row := range snapshot.raw.Models {
		if row.Key == key && row.Generation == nil {
			plan.anchor = row
			break
		}
	}
	if !snapshot.exists || plan.anchor.Key == "" {
		return plan, errors.New("saved model connection is no longer available")
	}
	plan.connectionRefs[plan.anchor.GenerationConnectionRef()] = true
	for _, catalog := range []modelCatalog{snapshot.raw, snapshot.live} {
		for _, row := range catalog.Models {
			if row.Generation == nil && modelcatalog.SameConnection(plan.anchor, row) {
				plan.connectionRefs[row.Key] = true // Legacy specialized bindings can refer to an anchor key.
				plan.modelKeys[row.Key] = true
			}
		}
	}
	for _, binding := range snapshot.raw.GenerationSettings() {
		if plan.connectionRefs[binding.Connection] {
			plan.Purposes = append(plan.Purposes, binding.Kind)
		}
	}
	showUnrecognized := false
	if a.store != nil {
		prefs, err := a.store.Preferences(ctx)
		if err != nil {
			return plan, modelcatalog.NewSettingsError("settings_unavailable", "Could not read model visibility settings.", nil)
		}
		showUnrecognized = prefs.ShowUnrecognizedModels
	}
	configured := snapshot.live
	configured.Default = snapshot.raw.Default
	losesDefault := plan.modelKeys[configured.Default] || plan.modelKeys[configuredChatKey(configured, showUnrecognized)]
	for _, row := range snapshot.live.Models {
		if plan.modelKeys[row.Key] || !selectableChatModel(row, showUnrecognized) {
			continue
		}
		if losesDefault {
			info := row.Info()
			plan.Replacement = &replacementModel{Key: info.Key, ID: info.ID, Name: info.Name, ModelName: info.ModelName}
		}
		return plan, nil
	}
	// A saved connection alone does not make conversation available. The
	// last usable model can be removed; leave the saved default unset.
	plan.ClearsDefault = true
	return plan, nil
}

func (a *App) providerRemovalImpact(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		settingsHTTPError(w, errors.New("method"), http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	key := r.URL.Query().Get("key")
	if key == "" || len(key) > 64 {
		settingsHTTPError(w, errors.New("invalid connection key"), http.StatusBadRequest)
		return
	}
	snapshot, err := a.modelSettingsSnapshot()
	if err == nil {
		var plan providerRemoval
		plan, err = a.planProviderRemoval(r.Context(), snapshot, key)
		if err == nil {
			jsonOut(w, plan.providerRemovalImpact)
			return
		}
	}
	settingsHTTPError(w, err, http.StatusBadRequest)
}

// Removal and disabling share one plan with the preview. Recheck it under the
// directory lock: live discovery can change independently of settings edits.
func (a *App) removeProviderAvailability(ctx context.Context, snapshot modelSettingsSnapshot, key string, remove bool, expectedReplacement *string, expectedClearsDefault *bool) error {
	a.modelMu.Lock()
	defer a.modelMu.Unlock()
	if snapshot.revision != a.modelRevision {
		return modelcatalog.NewSettingsError("settings_conflict", "Model settings changed; review the affected models again.", nil)
	}
	snapshot.live = a.models
	plan, err := a.planProviderRemoval(ctx, snapshot, key)
	if err != nil {
		return err
	}
	replacement := ""
	if plan.Replacement != nil {
		replacement = plan.Replacement.Key
	}
	if (expectedReplacement != nil && *expectedReplacement != replacement) ||
		(expectedClearsDefault != nil && *expectedClearsDefault != plan.ClearsDefault) {
		return modelcatalog.NewSettingsError("settings_conflict", "Model availability changed; review the affected models again.", nil)
	}
	raw := snapshot.raw
	if remove {
		raw, err = modelcatalog.ChangeConnection(ctx, raw, snapshot.exists, http.MethodDelete, providerSettingsInput{Key: key})
		if err != nil {
			return err
		}
	}
	remaining := raw.Models
	raw.Models = make([]configuredModel, 0, len(remaining))
	for _, row := range remaining {
		if row.Generation != nil && plan.connectionRefs[row.Generation.Connection] {
			continue
		}
		if !remove && plan.modelKeys[row.Key] {
			row.Disabled = true
		}
		raw.Models = append(raw.Models, row)
	}
	if plan.ClearsDefault {
		raw.Default = ""
	}
	if replacement != "" {
		// Persist a replacement owned by a saved connection, pruning any stale
		// discovered pin from the prior default. Never let default persistence
		// overflow the saved entry limit or block disabling.
		if updated, err := modelcatalog.SelectDefault(raw, snapshot.live, replacement); err == nil && modelcatalog.ValidateForSave(a.configDir, updated) == nil {
			raw = updated
		} else {
			raw.Default = ""
		}
	}
	return a.commitModelSettingsWithResetLocked(ctx, snapshot, raw, remove, plan.modelKeys, plan.connectionRefs)
}
