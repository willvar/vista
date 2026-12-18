package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"vista/internal/modelcatalog"
	"vista/internal/network"
	"vista/internal/provider"
)

type configuredModel = modelcatalog.Configured
type modelCatalog = modelcatalog.Catalog
type modelInfo = modelcatalog.Info

func (a *App) modelCatalogHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == http.MethodGet {
		jsonOut(w, a.modelCatalogInfo())
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method", http.StatusMethodNotAllowed)
		return
	}
	changed, err := a.checkModelCatalog(r.Context(), false)
	if err != nil {
		if errors.Is(err, errCatalogCheckInProgress) {
			settingsHTTPError(w, modelcatalog.NewSettingsError("catalog_update_in_progress", err.Error(), nil), http.StatusConflict)
			return
		}
		settingsHTTPError(w, modelcatalog.NewSettingsError("catalog_update_failed", err.Error(), nil), http.StatusBadGateway)
		return
	}
	jsonOut(w, struct {
		modelCatalogInfo
		Changed bool `json:"changed"`
	}{a.modelCatalogInfo(), changed})
}

type modelCatalogInfo struct {
	provider.ModelCatalogInfo
	catalogUpdateStatus
}

func (a *App) modelCatalogInfo() modelCatalogInfo {
	return modelCatalogInfo{provider.CurrentModelCatalog().Info(), a.catalogUpdateStatus()}
}

func (a *App) checkModelCatalog(ctx context.Context, automatic bool) (changed bool, err error) {
	if !a.modelCatalogUpdateMu.TryLock() {
		return false, errCatalogCheckInProgress
	}
	defer a.modelCatalogUpdateMu.Unlock()
	a.modelCatalogStatusMu.Lock()
	a.modelCatalogStatus.Updating = true
	a.modelCatalogStatusMu.Unlock()
	a.updates.notify("catalog")
	defer func() { a.finishCatalogCheck(automatic, changed, err) }()
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	if a.ctx != nil {
		stop := context.AfterFunc(a.ctx, cancel)
		defer stop()
	}
	ctx = network.WithOperation(network.WithConfigDir(ctx, a.configDir))
	next, err := provider.FetchModelCatalog(ctx, a.modelCatalogClient)
	if err != nil {
		return false, err
	}
	current := provider.CurrentModelCatalog().Info()
	changed = next.Info().Revision != current.Revision || next.Info().MediaRevision != current.MediaRevision
	if err := a.installModelCatalog(ctx, next); err != nil {
		return false, err
	}
	// Re-read live inventories too: IDs previously excluded for missing metadata
	// can now become selectable. Existing account availability stays authoritative.
	a.refreshCustomModels(ctx)
	a.refreshCodexModels(ctx)
	return changed, nil
}

func (a *App) installModelCatalog(ctx context.Context, next *provider.ModelCatalogSnapshot) error {
	a.modelMu.Lock()
	defer a.modelMu.Unlock()
	current := provider.CurrentModelCatalog().Info()
	changed := next.Info().Revision != current.Revision || next.Info().MediaRevision != current.MediaRevision
	if err := ctx.Err(); err != nil {
		return err
	}
	resolved, err := modelcatalog.LoadWithModelCatalog(a.configDir, next)
	if err != nil {
		return fmt.Errorf("catalog update cannot load current model connections: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := next.Save(a.configDir); err != nil {
		return fmt.Errorf("could not save model catalog: %w", err)
	}
	next.Activate()
	if changed {
		a.publishBaseModelsLocked(resolved)
	}
	return nil
}
