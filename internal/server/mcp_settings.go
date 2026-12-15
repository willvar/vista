package server

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"os"
	"reflect"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"vista/internal/configstore"
	"vista/internal/mcpclient"
	"vista/internal/mcphost"
	"vista/internal/network"
	"vista/internal/workerproto"
)

type mcpCheck struct {
	Status    string    `json:"status"`
	CheckedAt time.Time `json:"checkedAt,omitzero"`
	ToolCount int       `json:"toolCount"`
	Error     string    `json:"error,omitempty"`
}

type mcpSetting struct {
	workerproto.MCPServer
	HasToken        bool     `json:"hasToken"`
	HasClientSecret bool     `json:"hasClientSecret"`
	HeaderNames     []string `json:"headerNames,omitempty"`
	Authorized      bool     `json:"authorized"`
	Check           mcpCheck `json:"check"`
}

type mcpConfigSnapshot struct {
	Servers          []mcpSetting `json:"servers"`
	MaxServers       int          `json:"maxServers"`
	DefaultDirectory string       `json:"defaultDirectory"`
}

func (a *App) mcpConfigSnapshotLocked() mcpConfigSnapshot {
	servers := make([]mcpSetting, 0, len(a.mcpServers))
	for _, config := range a.mcpServers {
		item := mcpSetting{MCPServer: config, HasToken: config.Token != "", HasClientSecret: config.ClientSecret != "", Check: a.mcpChecks[config.ID]}
		item.Token, item.ClientSecret = "", ""
		item.HeaderNames = slices.Sorted(maps.Keys(config.Headers))
		item.Headers = nil
		item.Authorized = config.OAuth && mcpclient.OAuthConfigured(a.configDir, config)
		if item.Check.Status == "" {
			item.Check.Status = "unchecked"
		}
		servers = append(servers, item)
	}
	directory, _ := os.Getwd()
	return mcpConfigSnapshot{servers, 4, directory}
}

// Each execution retains its configuration versions in the shared MCP host.
// Saving settings does not change a running execution's snapshot.
func (a *App) currentMCPServers() []workerproto.MCPServer {
	if !a.supportsMCP() {
		return nil
	}
	a.mcpMu.Lock()
	defer a.mcpMu.Unlock()
	policy, policyErr := a.globalNetworkPolicy()
	configs := make([]workerproto.MCPServer, 0, len(a.mcpServers))
	for _, config := range a.mcpServers {
		if !config.Disabled {
			config.Args = append([]string(nil), config.Args...)
			config.Headers = maps.Clone(config.Headers)
			if policyErr == nil && config.Transport == "http" {
				p := policy
				config.Network = &p
			}
			configs = append(configs, config)
		}
	}
	return configs
}

func (a *App) mcpIndexLocked(id string) int {
	for i, config := range a.mcpServers {
		if config.ID == id {
			return i
		}
	}
	return -1
}

// Names are display labels; changing one does not change the connection or its
// authorization, nor invalidate a check or login already in progress.
func sameMCPConnection(a, b workerproto.MCPServer) bool {
	a.Network, b.Network = nil, nil
	a.Name, b.Name = "", ""
	argsEqual := slices.Equal(a.Args, b.Args)
	a.Args, b.Args = nil, nil
	return argsEqual && reflect.DeepEqual(a, b)
}

func (a *App) mcpSettings(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == http.MethodGet {
		a.mcpMu.Lock()
		defer a.mcpMu.Unlock()
		jsonOut(w, a.mcpConfigSnapshotLocked())
		return
	}
	if r.Method != http.MethodPost && r.Method != http.MethodPut && r.Method != http.MethodPatch && r.Method != http.MethodDelete {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if a.rejectUnsupportedMCP(w) {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
	var input struct {
		workerproto.MCPServer
		ClearToken        bool `json:"clearToken"`
		ClearClientSecret bool `json:"clearClientSecret"`
	}
	if err := decodeSettingsRequest(r.Body, &input); err != nil {
		http.Error(w, "invalid MCP settings", http.StatusBadRequest)
		return
	}
	if input.Network != nil {
		http.Error(w, "MCP network policy is configured in network settings", http.StatusBadRequest)
		return
	}
	a.mcpMu.Lock()
	defer a.mcpMu.Unlock()
	if r.Method == http.MethodPost && input.ID == "" {
		input.ID = uuid.NewString()
	}
	if input.ID == "" {
		http.Error(w, "MCP server ID is required", http.StatusBadRequest)
		return
	}
	index := a.mcpIndexLocked(input.ID)
	if r.Method == http.MethodPost && index >= 0 {
		http.Error(w, "MCP server ID already exists", http.StatusConflict)
		return
	}
	if r.Method != http.MethodPost && index < 0 {
		http.Error(w, "MCP server not found", http.StatusNotFound)
		return
	}
	next := append([]workerproto.MCPServer(nil), a.mcpServers...)
	var previous workerproto.MCPServer
	if index >= 0 {
		previous = next[index]
	}
	var current workerproto.MCPServer
	switch r.Method {
	case http.MethodDelete:
		next = append(next[:index], next[index+1:]...)
	case http.MethodPatch:
		next[index].Disabled = input.Disabled
		current = next[index]
	default:
		config := input.MCPServer
		config.Name = strings.TrimSpace(config.Name)
		if config.Transport == "stdio" {
			config.Endpoint, config.Token, config.ClientID, config.ClientSecret, config.OAuth = "", "", "", "", false
			config.Headers = nil
		} else {
			config.Command, config.Directory, config.Args = "", "", nil
			if config.Headers == nil {
				config.Headers = maps.Clone(previous.Headers)
			} else {
				for name, value := range config.Headers {
					if value != "" {
						continue
					}
					for savedName, savedValue := range previous.Headers {
						if strings.EqualFold(name, savedName) {
							config.Headers[name] = savedValue
							break
						}
					}
				}
			}
			if config.OAuth {
				config.Token = ""
				if config.ClientSecret == "" && !input.ClearClientSecret && config.ClientID == previous.ClientID && config.Endpoint == previous.Endpoint && previous.OAuth {
					config.ClientSecret = previous.ClientSecret
				}
			} else {
				config.ClientID, config.ClientSecret = "", ""
				if config.Token == "" && !input.ClearToken && !previous.OAuth {
					config.Token = previous.Token
				}
			}
		}
		if err := mcpclient.ValidateConfig(config); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		for i, existing := range next {
			if i != index && existing.Name == config.Name {
				http.Error(w, "MCP server name already exists", http.StatusConflict)
				return
			}
		}
		if index >= 0 {
			next[index] = config
		} else {
			if len(next) >= 4 {
				http.Error(w, "at most four MCP servers are supported", http.StatusBadRequest)
				return
			}
			next = append(next, config)
		}
		current = config
	}
	if err := writeMCPConfig(a.configDir, next); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	a.mcpServers = next
	defer a.refreshMCPHost()
	changed := !sameMCPConnection(previous, current)
	if changed && r.Method != http.MethodPatch {
		delete(a.mcpChecks, input.ID)
	}
	if changed {
		a.cancelMCPLoginLocked(input.ID)
	} else {
		for _, login := range a.mcpLogins {
			if login.ServerID == input.ID {
				login.Name = current.Name
			}
		}
	}
	// A change in OAuth identity invalidates the saved authorization. Other
	// edits and the enable switch preserve it.
	if previous.OAuth && (!current.OAuth || current.Endpoint != previous.Endpoint || current.ClientID != previous.ClientID || current.ClientSecret != previous.ClientSecret) {
		if err := mcpclient.RemoveOAuth(a.configDir, input.ID); err != nil {
			http.Error(w, "configuration saved, but saved OAuth credentials could not be removed", http.StatusInternalServerError)
			return
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

func writeMCPConfig(dir string, configs []workerproto.MCPServer) error {
	if err := validateMCPConfig(configs); err != nil {
		return err
	}
	if configs == nil {
		configs = []workerproto.MCPServer{}
	}
	data, err := json.Marshal(configs)
	if err != nil {
		return err
	}
	if len(data) > 8<<10 {
		return errors.New("MCP configuration exceeds 8 KiB")
	}
	return configstore.Write(dir, configstore.MCP, data)
}

func (a *App) mcpServerAction(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/api/mcp-servers/"), "/")
	if len(parts) != 2 || (parts[1] != "check" && parts[1] != "login") {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if a.rejectUnsupportedMCP(w) {
		return
	}
	a.mcpMu.Lock()
	index := a.mcpIndexLocked(parts[0])
	if index < 0 {
		a.mcpMu.Unlock()
		http.NotFound(w, r)
		return
	}
	config := a.mcpServers[index]
	if parts[1] == "login" {
		a.startMCPLoginLocked(w, config)
		a.mcpMu.Unlock()
		return
	}
	a.mcpMu.Unlock()
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	if config.Transport == "http" {
		policy, err := network.FromContext(network.WithConfigDir(ctx, a.configDir))
		if err != nil {
			http.Error(w, "network configuration unavailable", 503)
			return
		}
		ctx = network.WithPolicy(ctx, policy)
	}
	tools, err := a.checkMCP(ctx, config)
	check := mcpCheck{Status: "available", CheckedAt: time.Now().UTC(), ToolCount: len(tools)}
	if err != nil {
		check.Status, check.Error = "error", mcpError(err, config)
		if config.OAuth && !mcpclient.OAuthConfigured(a.configDir, config) {
			check.Status = "authorization_required"
		}
	}
	a.modelMu.RLock()
	if config.Transport == "http" {
		observed, firstErr := network.FromContext(ctx)
		current, currentErr := a.globalNetworkPolicy()
		if firstErr != nil || currentErr != nil || network.Fingerprint(observed) != network.Fingerprint(current) {
			a.modelMu.RUnlock()
			http.Error(w, "network configuration changed during the check; retry", http.StatusConflict)
			return
		}
	}
	a.mcpMu.Lock()
	index = a.mcpIndexLocked(config.ID)
	if index < 0 || !sameMCPConnection(a.mcpServers[index], config) {
		a.mcpMu.Unlock()
		a.modelMu.RUnlock()
		http.Error(w, "MCP configuration changed during the check; retry", http.StatusConflict)
		return
	}
	if a.mcpChecks == nil {
		a.mcpChecks = map[string]mcpCheck{}
	}
	if r.Context().Err() == nil {
		a.mcpChecks[config.ID] = check
	}
	a.mcpMu.Unlock()
	a.modelMu.RUnlock()
	jsonOut(w, struct {
		Check mcpCheck         `json:"check"`
		Tools []mcpclient.Tool `json:"tools"`
	}{check, tools})
}

func (a *App) checkMCP(ctx context.Context, config workerproto.MCPServer) ([]mcpclient.Tool, error) {
	if config.Transport == "http" {
		policy, err := network.FromContext(network.WithConfigDir(ctx, a.configDir))
		if err != nil {
			return nil, err
		}
		config.Network = &policy
	}
	if a.mcpHost == nil {
		return nil, errors.New("MCP host is unavailable")
	}
	a.refreshMCPHost()
	host, err := a.mcpHost.Endpoint(ctx)
	if err != nil {
		return nil, err
	}
	lease, err := mcphost.Acquire(ctx, host, a.dir, []mcphost.Definition{{Config: config}})
	if err != nil {
		return nil, err
	}
	defer lease.Close()
	return lease.Inspect(ctx, config)
}

func mcpError(err error, config workerproto.MCPServer) string {
	message := err.Error()
	for _, secret := range []string{config.Token, config.ClientSecret} {
		if secret != "" {
			message = strings.ReplaceAll(message, secret, "[redacted]")
		}
	}
	for _, secret := range config.Headers {
		if secret != "" {
			message = strings.ReplaceAll(message, secret, "[redacted]")
		}
	}
	if runes := []rune(message); len(runes) > 2048 {
		message = string(runes[:2048]) + "…"
	}
	return message
}
