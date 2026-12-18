package server

import (
	"context"
	"errors"
	"maps"
	"net/http"
	"time"

	"vista/internal/codexauth"
	"vista/internal/modelcatalog"
	"vista/internal/network"
)

// A settings edit reads a detached snapshot, performs network work without the
// directory lock, then commits only if the configuration has not changed.
type modelSettingsSnapshot struct {
	raw, live modelCatalog
	exists    bool
	revision  uint64
}

func cloneCatalog(catalog modelCatalog) modelCatalog {
	catalog.Models = append([]configuredModel(nil), catalog.Models...)
	for i := range catalog.Models {
		catalog.Models[i].Headers = maps.Clone(catalog.Models[i].Headers)
	}
	return catalog
}

func (a *App) modelSettingsSnapshot() (modelSettingsSnapshot, error) {
	a.modelMu.RLock()
	defer a.modelMu.RUnlock()
	raw, exists, err := modelcatalog.Read(a.configDir)
	if err != nil {
		return modelSettingsSnapshot{}, modelcatalog.NewSettingsError("settings_unavailable", "Could not read model settings.", nil)
	}
	if !exists {
		raw = cloneCatalog(a.baseModels)
	}
	return modelSettingsSnapshot{raw: raw, live: cloneCatalog(a.models), exists: exists, revision: a.modelRevision}, nil
}

func (a *App) modelCredentialEnvironment() []string {
	a.modelMu.RLock()
	defer a.modelMu.RUnlock()
	return a.baseModels.CredentialEnvironment()
}

func (a *App) commitModelSettings(ctx context.Context, snapshot modelSettingsSnapshot, raw modelCatalog) error {
	a.modelMu.Lock()
	defer a.modelMu.Unlock()
	return a.commitModelSettingsLocked(ctx, snapshot, raw, true)
}

func (a *App) commitModelSettingsLocked(ctx context.Context, snapshot modelSettingsSnapshot, raw modelCatalog, inventoryChange bool) error {
	return a.commitModelSettingsWithResetLocked(ctx, snapshot, raw, inventoryChange, nil, nil)
}

func (a *App) commitModelSettingsWithResetLocked(ctx context.Context, snapshot modelSettingsSnapshot, raw modelCatalog, inventoryChange bool, resetModelKeys, resetConnectionRefs map[string]bool) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if a.modelRevision != snapshot.revision {
		return modelcatalog.NewSettingsError("settings_conflict", "Model settings changed while this request was in progress. Retry the change.", nil)
	}
	if len(raw.Models) == 0 {
		// Resolve the fallback before replacing the current configuration.
		fallback, err := modelcatalog.FromEnvironment()
		if err != nil {
			return err
		}
		if err := modelcatalog.Remove(a.configDir); err != nil {
			return modelcatalog.NewSettingsError("settings_unavailable", "Could not remove model settings.", nil)
		}
		ids, err := a.resetProviderSelections(ctx, snapshot, resetModelKeys, resetConnectionRefs)
		if err != nil {
			return err
		}
		a.publishBaseModelsLocked(fallback)
		a.notifySelectionReset(ids)
		return a.removeDisconnectedCodex(snapshot.raw, raw)
	}
	if inventoryChange {
		networkSettings, err := network.Load(a.configDir)
		if err != nil {
			return err
		}
		for _, model := range raw.Models {
			if _, err := networkSettings.Select(model.ProxyID); err != nil {
				return err
			}
		}
	}
	resolved, err := modelcatalog.Save(a.configDir, raw)
	if err != nil {
		return err
	}
	ids, err := a.resetProviderSelections(ctx, snapshot, resetModelKeys, resetConnectionRefs)
	if err != nil {
		return err
	}
	if !inventoryChange {
		// Availability alone does not invalidate or need to reload any inventory.
		a.baseModels = resolved
		a.modelRevision++
		if !a.rebuildModelsLocked() {
			a.updates.notify("models") // The saved connection can have no discovered models.
		}
		a.notifySelectionReset(ids)
		return nil
	}
	a.publishBaseModelsLocked(resolved)
	a.notifySelectionReset(ids)
	if a.ctx != nil {
		a.background.Go(func() { a.refreshCustomModels(a.ctx) })
		a.background.Go(func() { a.refreshCopilotModels(a.ctx) })
		a.background.Go(func() { a.refreshCodexModels(a.ctx) })
	}
	return a.removeDisconnectedCodex(snapshot.raw, raw)
}

func (a *App) resetProviderSelections(ctx context.Context, snapshot modelSettingsSnapshot, keys, connections map[string]bool) ([]string, error) {
	if len(keys) == 0 || a.store == nil {
		return nil, nil
	}
	// Settings and sessions have separate stores. Publish only after both
	// writes succeed; restore the saved settings if the session reset fails.
	ids, err := a.store.ClearModelSelections(ctx, keys, connections)
	if err == nil {
		return ids, nil
	}
	if _, restoreErr := modelcatalog.Save(a.configDir, snapshot.raw); restoreErr != nil {
		return nil, modelcatalog.NewSettingsError("settings_unavailable", "Could not clear model selections or restore the previous connection settings.", nil)
	}
	return nil, modelcatalog.NewSettingsError("settings_unavailable", "Could not clear model selections. The connection was not changed.", nil)
}

func (a *App) notifySelectionReset(ids []string) {
	a.hub.selectionReset(ids)
	if len(ids) > 0 {
		a.updates.notify("sessions")
	}
}

func (a *App) removeDisconnectedCodex(before, after modelCatalog) error {
	retained := map[string]bool{}
	for _, model := range after.Models {
		retained[model.ConnectionID] = true
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, model := range before.Models {
		if model.ProviderID != "openai-codex" || retained[model.ConnectionID] {
			continue
		}
		if err := codexauth.Remove(ctx, codexauth.Path(a.configDir, model.ConnectionID)); err != nil {
			return errors.New("provider disconnected, but its local Codex credential could not be removed")
		}
		retained[model.ConnectionID] = true
	}
	return nil
}

func (a *App) publishBaseModelsLocked(resolved modelCatalog) {
	a.baseModels = resolved
	a.modelRevision++
	a.modelDiscoveries = nil
	active := make(map[string]bool)
	for _, source := range customSources(resolved) {
		active[source.identity()] = true
	}
	for identity := range a.customInventories {
		if !active[identity] {
			delete(a.customInventories, identity)
		}
	}
	active = make(map[string]bool)
	for _, source := range copilotSources(resolved) {
		active[modelcatalog.CopilotSourceID(source)] = true
	}
	for identity := range a.copilotInventories {
		if !active[identity] {
			delete(a.copilotInventories, identity)
		}
	}
	active = make(map[string]bool)
	for _, source := range codexSources(resolved) {
		active[modelcatalog.CodexSourceID(source)] = true
	}
	for identity := range a.codexInventories {
		if !active[identity] {
			delete(a.codexInventories, identity)
		}
	}
	a.rebuildModelsLocked()
}

func (a *App) changeProviderSettings(ctx context.Context, method string, input providerSettingsInput) error {
	snapshot, err := a.modelSettingsSnapshot()
	if err != nil {
		return err
	}
	if input.Revision != "" && input.Revision != a.modelSettingsVersion(snapshot.revision) {
		return modelcatalog.NewSettingsError("settings_conflict", "Model settings changed; reload before saving.", nil)
	}
	if method == http.MethodDelete {
		return a.removeProviderAvailability(ctx, snapshot, input.Key, true, input.ExpectedReplacement, input.ExpectedClearsDefault)
	}
	raw, err := modelcatalog.ChangeConnection(ctx, snapshot.raw, snapshot.exists, method, input)
	if err != nil {
		return err
	}
	return a.commitModelSettings(ctx, snapshot, raw)
}

func (a *App) selectDefaultModel(ctx context.Context, key string) error {
	snapshot, err := a.modelSettingsSnapshot()
	if err != nil {
		return err
	}
	raw, err := modelcatalog.SelectDefault(snapshot.raw, snapshot.live, key)
	if err != nil {
		return err
	}
	return a.commitModelSettings(ctx, snapshot, raw)
}

func settingsHTTPError(w http.ResponseWriter, err error, status int) {
	var detail *modelcatalog.SettingsError
	if !errors.As(err, &detail) {
		code := "invalid_settings"
		if status >= 500 {
			code = "settings_unavailable"
		}
		if status == http.StatusMethodNotAllowed {
			code = "method_not_allowed"
		}
		detail = modelcatalog.NewSettingsError(code, err.Error(), nil)
	} else if detail.Message != err.Error() {
		// errors.As retains the recovery code, but its nested message omits
		// useful context such as the connection that failed a batch import.
		detail = modelcatalog.NewSettingsError(detail.Code, err.Error(), detail.Details)
	}
	switch detail.Code {
	case "settings_conflict":
		status = http.StatusConflict
	case "settings_unavailable":
		if status < 500 {
			status = http.StatusInternalServerError
		}
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	jsonOut(w, detail)
}

// Each source has a newest request ticket. A slow earlier response may not
// replace a newer inventory, even if the source configuration is unchanged.
func (a *App) beginModelDiscoveryLocked(source string) uint64 {
	if a.modelDiscoveries == nil {
		a.modelDiscoveries = make(map[string]uint64)
	}
	a.modelDiscoverySequence++
	a.modelDiscoveries[source] = a.modelDiscoverySequence
	return a.modelDiscoverySequence
}
func (a *App) currentModelDiscoveryLocked(source string, ticket uint64) bool {
	return a.modelDiscoveries[source] == ticket
}
