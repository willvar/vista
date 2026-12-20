package server

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
)

type publicModelCatalog struct {
	ConversationDefault    string      `json:"conversationDefault"`
	Default                string      `json:"default"`
	Models                 []modelInfo `json:"models"`
	ShowUnrecognizedModels bool        `json:"showUnrecognizedModels"`
	SettingsRevision       string      `json:"settingsRevision"`
}

// Distinguish persisted connection edits from inventory/preference updates.
// The server epoch prevents a restarted process from reusing an old version.
func (a *App) modelSettingsVersion(revision uint64) string {
	return a.updates.snapshot().Epoch + ":" + strconv.FormatUint(revision, 10)
}

func (a *App) publicModelsSnapshot(ctx context.Context) (publicModelCatalog, error) {
	prefs, err := a.store.Preferences(ctx)
	if err != nil {
		return publicModelCatalog{}, err
	}
	a.modelMu.RLock()
	models, revision := a.models, a.modelRevision
	configured := models
	configured.Default = a.baseModels.Default
	a.modelMu.RUnlock()
	items := models.Public()
	for i := range items {
		m := &items[i]
		m.DefaultReasoningEffort = defaultReasoningEffort(prefs, m.Key, m.ID, m.ReasoningOptions)
	}
	return publicModelCatalog{Default: initialVisibleModelKey(models, prefs.ShowUnrecognizedModels), ConversationDefault: configuredChatKey(configured, prefs.ShowUnrecognizedModels), Models: items, ShowUnrecognizedModels: prefs.ShowUnrecognizedModels, SettingsRevision: a.modelSettingsVersion(revision)}, nil
}

func (a *App) addStateSnapshots(ctx context.Context, host string, point *stateCheckpoint, previous stateCheckpoint) error {
	changed := func(topic string) bool { return point.Revisions[topic] != previous.Revisions[topic] }
	if changed("models") {
		models, err := a.publicModelsSnapshot(ctx)
		if err != nil {
			return err
		}
		point.Models = &models
	}
	if changed("catalog") {
		catalog := a.modelCatalogInfo()
		point.Catalog = &catalog
	}
	if changed("provider-login") {
		logins := a.providerLoginUpdates()
		point.ProviderLogins = &logins
	}
	if changed("mcp") {
		mcp := a.mcpStateSnapshot()
		point.MCP = &mcp
	}
	if changed("storage") {
		storage := a.resourceStorageSnapshot()
		point.Storage = &storage
	}
	if changed("server-config") {
		version := point.Epoch + ":" + strconv.FormatUint(point.Revisions["server-config"], 10)
		// Invalid or unreadable settings are a view-local HTTP error. Keep the
		// revision for recovery without closing the shared application stream
		// or broadcasting file contents, paths or diagnostic messages.
		if config, err := a.serverConfigSnapshot(host, version); err == nil {
			point.ServerConfig = &config
		}
	}
	if changed(agentSettingsTopic) {
		version := point.Epoch + ":" + strconv.FormatUint(point.Revisions[agentSettingsTopic], 10)
		// A concurrent commit belongs to a later checkpoint, not this revision.
		if settings, current, err := a.readVersionedAgentSettings(); err == nil && current == version {
			preferences := agentPreferences(settings, version)
			point.AgentSettings = &preferences
		}
	}
	if changed("network") {
		version := point.Epoch + ":" + strconv.FormatUint(point.Revisions["network"], 10)
		if config, err := a.networkConfigSnapshot(version); err == nil {
			point.Network = &config
		}
	}
	if changed("workspaces") && a.workspaces != nil {
		point.Workspaces = a.workspaces.snapshot()
	}
	if changed("schedules") {
		version := point.Epoch + ":" + strconv.FormatUint(point.Revisions["schedules"], 10)
		if snapshot, err := a.scheduleSnapshot(ctx, version); err == nil {
			point.Schedules = &snapshot
		}
	}
	if changed("diagnostics") {
		point.Diagnostics = a.updates.diagnosticChanges(previous.Revisions["diagnostics"], point.Revisions["diagnostics"])
	}
	return nil
}

// Preserve revisions when omitting large payloads: the browser repairs only
// those missing snapshots over HTTP. Normal heartbeats repeat no payloads.
func (point *stateCheckpoint) limitPayload() error {
	data, err := json.Marshal(point)
	if err != nil || len(data) <= maxStateSnapshotBytes {
		return err
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return err
	}
	omit := map[string]func(){
		"workspaces": func() { point.Workspaces = nil },
		"schedules":  func() { point.Schedules = nil },
		"models":     func() { point.Models = nil }, "diagnostics": func() { point.Diagnostics = nil },
		"sessions": func() { point.Sessions = nil }, "sessionWindow": func() { point.SessionWindow = nil },
		"mcp": func() { point.MCP = nil }, "catalog": func() { point.Catalog = nil },
		"providerLogins": func() { point.ProviderLogins = nil }, "storage": func() { point.Storage = nil },
		"network": func() { point.Network = nil },
		"status":  func() { point.Status = nil }, "serverConfig": func() { point.ServerConfig = nil },
	}
	for len(data) > maxStateSnapshotBytes {
		largest := ""
		for key := range omit {
			if len(fields[key]) > len(fields[largest]) {
				largest = key
			}
		}
		if largest == "" {
			return errors.New("state metadata exceeds SSE frame budget")
		}
		omit[largest]()
		delete(omit, largest)
		delete(fields, largest)
		data, err = json.Marshal(fields)
		if err != nil {
			return err
		}
	}
	return nil
}
