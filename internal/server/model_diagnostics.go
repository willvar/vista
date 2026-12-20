package server

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"time"

	"github.com/google/uuid"
	"vista/internal/configstore"
	"vista/internal/debugconfig"
	"vista/internal/modeltrace"
)

type debugSettingsResponse struct {
	Enabled     bool                    `json:"enabled"`
	Revision    string                  `json:"revision"`
	Diagnostics modeltrace.StorageStats `json:"diagnostics"`
}

func (a *App) currentDebugConfig() debugconfig.Config {
	a.debugMu.Lock()
	defer a.debugMu.Unlock()
	if a.debugConfig.Revision == "" && a.configDir != "" {
		if cfg, err := debugconfig.Read(a.configDir); err == nil {
			a.debugConfig = cfg
		}
	}
	return a.debugConfig
}

func (a *App) debugModeEnabled() bool { return a.currentDebugConfig().Enabled }

func (a *App) debugSettings(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	var input struct {
		Enabled  *bool  `json:"enabled"`
		Revision string `json:"revision"`
	}
	switch r.Method {
	case http.MethodGet:
	case http.MethodPut:
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&input) != nil || !errors.Is(decoder.Decode(&struct{}{}), io.EOF) || input.Enabled == nil || input.Revision == "" {
			http.Error(w, "invalid debug settings request", http.StatusBadRequest)
			return
		}
	default:
		w.Header().Set("Allow", "GET, PUT")
		http.Error(w, "method", http.StatusMethodNotAllowed)
		return
	}
	if a.configDir == "" {
		http.Error(w, "debug settings unavailable", http.StatusServiceUnavailable)
		return
	}
	// Do not report a failed write after a successful commit just because a
	// later statistics read failed. Stats are not part of the edit revision.
	stats, err := modeltrace.Stats(a.dir)
	if err != nil {
		http.Error(w, "could not read diagnostic storage", http.StatusInternalServerError)
		return
	}
	a.debugMu.Lock()
	var cfg debugconfig.Config
	if r.Method == http.MethodPut {
		cfg, err = debugconfig.Save(a.configDir, debugconfig.Config{Enabled: *input.Enabled, Revision: input.Revision})
	} else {
		cfg, err = debugconfig.Read(a.configDir)
	}
	if err == nil {
		a.debugConfig = cfg
	}
	a.debugMu.Unlock()
	if err != nil {
		if errors.Is(err, configstore.ErrConflict) {
			http.Error(w, "debug settings changed", http.StatusConflict)
		} else {
			http.Error(w, "could not access debug settings", http.StatusInternalServerError)
		}
		return
	}
	if r.Method == http.MethodPut {
		a.updates.notify("status")
	}
	jsonOut(w, debugSettingsResponse{Enabled: cfg.Enabled, Revision: cfg.Revision, Diagnostics: stats})
}

func (a *App) clearModelDiagnostics(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodDelete {
		http.Error(w, "method", http.StatusMethodNotAllowed)
		return
	}
	if err := modeltrace.ClearAll(a.dir); err != nil {
		http.Error(w, "could not clear model diagnostics", http.StatusInternalServerError)
		return
	}
	a.updates.diagnosticsCleared()
	stats, err := modeltrace.Stats(a.dir)
	if err != nil {
		http.Error(w, "could not read diagnostic storage", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	jsonOut(w, struct {
		Diagnostics modeltrace.StorageStats `json:"diagnostics"`
	}{Diagnostics: stats})
}

func (a *App) cleanModelDiagnostics() {
	modeltrace.Prune(a.dir)
	ticker := time.NewTicker(time.Hour)
	defer ticker.Stop()
	for {
		select {
		case <-a.ctx.Done():
			return
		case <-ticker.C:
			modeltrace.Prune(a.dir)
		}
	}
}

func (a *App) modelDiagnostics(w http.ResponseWriter, r *http.Request, sessionID, runID, id string) {
	w.Header().Set("Cache-Control", "no-store")
	if _, err := uuid.Parse(runID); err != nil {
		http.NotFound(w, r)
		return
	}
	if err := a.store.RequireRun(r.Context(), sessionID, runID); err != nil {
		runEventsError(w, r, err)
		return
	}
	if id == "" {
		records, err := modeltrace.List(a.dir, sessionID, runID)
		if err != nil {
			http.Error(w, "could not read model diagnostics", 500)
			return
		}
		jsonOut(w, records)
		return
	}
	record, err := modeltrace.Read(a.dir, sessionID, runID, id)
	if errors.Is(err, fs.ErrNotExist) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		http.Error(w, "could not read model diagnostic record", 500)
		return
	}
	jsonOut(w, record)
}
