package server

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path/filepath"

	"vista/internal/agentconfig"
	"vista/internal/tools"
)

const agentSettingsTopic = "agent-settings"

// Keep instruction text and paths out of shared snapshots and acknowledgements.
type agentSettingsState struct {
	DelegationEnabled bool   `json:"delegationEnabled"`
	HTMLReplies       bool   `json:"htmlReplies"`
	Version           string `json:"version"`
}

func agentPreferences(settings agentconfig.Settings, version string) agentSettingsState {
	return agentSettingsState{DelegationEnabled: settings.DelegationEnabled, HTMLReplies: settings.HTMLReplies, Version: version}
}

func (a *App) readVersionedAgentSettings() (agentconfig.Settings, string, error) {
	// Pair the value with the revision under the same lock as the commit.
	a.agentSettingsMu.Lock()
	defer a.agentSettingsMu.Unlock()
	settings, err := agentconfig.ReadSettings(a.configDir)
	return settings, a.stateVersion(agentSettingsTopic), err
}

func (a *App) agentSettings(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		instructions, err := agentconfig.ReadSnapshot(a.configDir)
		if err != nil {
			http.Error(w, fmt.Sprintf("could not read global instructions: %v", err), http.StatusInternalServerError)
			return
		}
		settings, version, err := a.readVersionedAgentSettings()
		if err != nil {
			http.Error(w, fmt.Sprintf("could not read agent settings: %v", err), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		jsonOut(w, map[string]any{"instructions": instructions.Content, "instructionsSha256": instructions.SHA256, "instructionsPath": agentconfig.InstructionsPath(a.configDir), "delegationEnabled": settings.DelegationEnabled, "automaticTitles": settings.AutomaticTitles, "htmlReplies": settings.HTMLReplies, "version": version})
	case http.MethodPut:
		var input struct {
			Instructions      *string         `json:"instructions"`
			ExpectedSHA256    string          `json:"expectedSha256"`
			DelegationEnabled json.RawMessage `json:"delegationEnabled"`
			AutomaticTitles   json.RawMessage `json:"automaticTitles"`
			HTMLReplies       json.RawMessage `json:"htmlReplies"`
		}
		decoder := json.NewDecoder(r.Body)
		decoder.DisallowUnknownFields()
		if err := decoder.Decode(&input); err != nil {
			http.Error(w, "invalid agent settings request", http.StatusBadRequest)
			return
		}
		if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
			http.Error(w, "invalid agent settings request", http.StatusBadRequest)
			return
		}
		if input.Instructions == nil && input.DelegationEnabled == nil && input.AutomaticTitles == nil && input.HTMLReplies == nil {
			http.Error(w, "instructions, delegationEnabled, automaticTitles or htmlReplies are required", http.StatusBadRequest)
			return
		}
		if input.Instructions != nil && input.ExpectedSHA256 == "" || input.Instructions == nil && input.ExpectedSHA256 != "" {
			http.Error(w, "instruction writes require expectedSha256 from GET /api/agent-settings", http.StatusBadRequest)
			return
		}
		if input.Instructions != nil && input.ExpectedSHA256 != "missing" {
			if decoded, err := hex.DecodeString(input.ExpectedSHA256); err != nil || len(decoded) != 32 {
				http.Error(w, "expectedSha256 must be a SHA-256 digest or missing", http.StatusBadRequest)
				return
			}
		}
		delegation, err := agentconfig.OptionalBool("delegationEnabled", input.DelegationEnabled)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		automaticTitles, err := agentconfig.OptionalBool("automaticTitles", input.AutomaticTitles)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		htmlReplies, err := agentconfig.OptionalBool("htmlReplies", input.HTMLReplies)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		// Serialize instruction edits locally; section edits also hold the shared store lock.
		a.agentSettingsMu.Lock()
		defer a.agentSettingsMu.Unlock()
		shared := delegation != nil || htmlReplies != nil
		settingsChanged := shared || automaticTitles != nil
		if settingsChanged && input.Instructions != nil {
			if _, err := agentconfig.ReadSettings(a.configDir); err != nil {
				http.Error(w, fmt.Sprintf("could not read agent settings: %v", err), http.StatusInternalServerError)
				return
			}
		}
		var instructionsSHA256 string
		if input.Instructions != nil {
			stateDir := a.dir
			if stateDir == "" {
				stateDir = filepath.Join(a.configDir, "state")
			}
			result, err := agentconfig.WriteChecked(r.Context(), stateDir, a.configDir, input.ExpectedSHA256, *input.Instructions)
			if err != nil {
				if errors.Is(err, tools.ErrConflict) {
					http.Error(w, "global instructions changed; reload before saving", http.StatusConflict)
				} else {
					http.Error(w, fmt.Sprintf("could not save global instructions: %v", err), http.StatusInternalServerError)
				}
				return
			}
			instructionsSHA256 = result.SHA256
		}
		var saved agentconfig.Settings
		if settingsChanged {
			saved, err = agentconfig.UpdateSettings(a.configDir, delegation, automaticTitles, htmlReplies)
			if err != nil {
				http.Error(w, fmt.Sprintf("could not save agent settings: %v", err), http.StatusInternalServerError)
				return
			}
		}
		if shared {
			a.updates.notify(agentSettingsTopic)
			// A versioned acknowledgement lets the writer reject a late response
			// when another client has already pushed a newer setting.
			jsonOut(w, struct {
				agentSettingsState
				InstructionsSHA256 string `json:"instructionsSha256,omitempty"`
			}{agentPreferences(saved, a.stateVersion(agentSettingsTopic)), instructionsSHA256})
		} else if input.Instructions != nil {
			jsonOut(w, map[string]string{"instructionsSha256": instructionsSHA256})
		} else {
			w.WriteHeader(http.StatusNoContent)
		}
	default:
		http.Error(w, "method", http.StatusMethodNotAllowed)
	}
}
