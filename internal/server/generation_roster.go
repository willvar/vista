package server

import (
	"maps"
	"net/http"
	"slices"

	"vista/internal/model"
	"vista/internal/modelcatalog"
	"vista/internal/provider"
)

type generationRoster struct {
	Options []generationOption `json:"options"`
	Pending []string           `json:"pending"`
}

func generationPendingPurposes(base modelCatalog, inventories map[string][]modelcatalog.InventoryModel, options []generationOption, catalogLoaded bool) []string {
	pending := []string{}
	for _, kind := range []string{model.ImageOutput, model.VideoOutput, model.DecisionOutput} {
		for _, binding := range base.GenerationSettings() {
			if binding.Kind != kind || slices.ContainsFunc(options, func(option generationOption) bool {
				return option.Kind == kind && option.Connection == binding.Connection && option.Model == binding.Model
			}) {
				continue
			}
			if generationBindingPending(base, inventories, binding, catalogLoaded) {
				pending = append(pending, kind)
				break
			}
		}
	}
	return pending
}

func generationBindingPending(base modelCatalog, inventories map[string][]modelcatalog.InventoryModel, binding modelcatalog.GenerationSetting, catalogLoaded bool) bool {
	for _, source := range base.Models {
		if source.Generation != nil || source.Disabled || (source.GenerationConnectionRef() != binding.Connection && source.Key != binding.Connection) ||
			!slices.Contains(source.GenerationAdapters(binding.Kind), binding.Adapter) {
			continue
		}
		if custom, ok := customSourceFor(source); ok {
			_, ready := inventories[custom.identity()]
			return !ready
		}
		return !catalogLoaded
	}
	return false
}

func (a *App) generationRosterState() (generationRoster, error) {
	snapshot, err := a.modelSettingsSnapshot()
	if err != nil {
		return generationRoster{}, err
	}
	result := generationRoster{Options: []generationOption{}, Pending: []string{}}
	if snapshot.exists {
		a.modelMu.RLock()
		base := a.baseModels
		inventories := maps.Clone(a.customInventories)
		for _, kind := range []string{model.ImageOutput, model.VideoOutput, model.DecisionOutput} {
			result.Options = append(result.Options, generationOptions(base, inventories, kind)...)
		}
		result.Pending = generationPendingPurposes(base, inventories, result.Options, provider.ModelCatalogRevision() != "")
		a.modelMu.RUnlock()
	}
	return result, nil
}

func (a *App) generationRosterAPI(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	result, err := a.generationRosterState()
	if err != nil {
		settingsHTTPError(w, err, 500)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	jsonOut(w, result)
}
