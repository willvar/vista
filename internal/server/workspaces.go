package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	slashpath "path"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"github.com/google/uuid"
	"vista/internal/configstore"
	"vista/internal/instance"
	"vista/internal/platform"
)

const (
	defaultWorkspace        = "default"
	workspacePrefix         = "/workspaces/"
	workspaceRegistry       = "/api/workspaces"
	legacyWorkspacePrefix   = "/profiles/"
	legacyWorkspaceRegistry = "/api/profiles"
	legacyWorkspaceTopic    = "profiles"
	// Retain the established directory for existing data and downgrades.
	workspaceDataDirectory = "profiles"
)

func isWorkspaceRoute(path string) bool {
	return strings.HasPrefix(path, workspacePrefix) || strings.HasPrefix(path, legacyWorkspacePrefix) ||
		path == workspaceRegistry || strings.HasPrefix(path, workspaceRegistry+"/") ||
		path == legacyWorkspaceRegistry || strings.HasPrefix(path, legacyWorkspaceRegistry+"/")
}

type workspaceEntry struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Icon string `json:"icon,omitempty"`
}

type workspaceRuntime struct {
	*appHandler
	unlock func()
}

// No active workspace on the server: the URL selects a runtime. The default
// runtime retains the original configuration, Store, routes and instance lock.
type workspaces struct {
	op        sync.Mutex // Registry changes and opening/closing named runtimes.
	mu        sync.RWMutex
	items     []workspaceEntry
	apps      map[string]*workspaceRuntime
	device    *App
	admission sync.Mutex
}

func openWorkspaces(app *App) (*workspaces, error) {
	p := &workspaces{device: app, apps: make(map[string]*workspaceRuntime), items: []workspaceEntry{{ID: defaultWorkspace}}}
	data, exists, err := configstore.Read(app.configDir, configstore.Workspaces)
	if err != nil {
		return nil, err
	}
	if !exists {
		return p, nil
	}
	// Ignore legacy archive markers without changing workspace IDs, data, or
	// the stored registry on startup. Every workspace still opens on demand.
	if err = json.Unmarshal(data, &p.items); err != nil || len(p.items) == 0 || p.items[0].ID != defaultWorkspace {
		return nil, errors.New("invalid workspace registry")
	}
	seen := map[string]bool{}
	for _, entry := range p.items {
		if seen[entry.ID] || entry.ID != defaultWorkspace && (!validWorkspaceID(entry.ID) || !validWorkspaceName(entry.Name)) || entry.ID == defaultWorkspace && entry.Name != "" && !validWorkspaceName(entry.Name) {
			return nil, errors.New("invalid workspace registry entry")
		}
		seen[entry.ID] = true
	}
	p.recoverWorkspaceDeletes()
	return p, nil
}

func validWorkspaceName(name string) bool {
	return name != "" && len(name) <= 200 && !strings.ContainsAny(name, "\x00\n\r")
}
func validWorkspaceID(id string) bool {
	parsed, err := uuid.Parse(id)
	return err == nil && parsed.String() == id
}

// These identifiers select bundled glyphs, not paths or URLs. An empty icon
// restores the built-in default. Readers may fall back on unknown future IDs.
func validWorkspaceIcon(icon string) bool {
	switch icon {
	case "", "home", "briefcase", "folder", "star", "calendar", "checklist", "chart", "table", "file", "notes",
		"clipboard", "clock", "target", "flag", "users", "message", "mail", "bell", "bookmark", "pin", "link",
		"paperclip", "inbox", "archive", "presentation", "store", "shopping", "code", "flask", "tools", "chip",
		"shield", "rocket", "terminal", "robot", "database", "server", "cloud", "desktop", "mobile", "network",
		"branch", "bug", "key", "lock", "search", "filter", "plug", "puzzle", "gauge", "bolt", "fingerprint",
		"activity", "microscope", "box", "book", "lightbulb", "palette", "camera", "movie", "music", "gamepad",
		"heart", "leaf", "globe", "compass", "plane", "pencil", "brush", "photo", "microphone", "headphones",
		"crop", "typography", "swatch", "layout", "shapes", "language", "map", "mountain", "ticket", "gift",
		"coffee":
		return true
	}
	return false
}

func (p *workspaces) entry(id string) (workspaceEntry, bool) {
	p.mu.RLock()
	defer p.mu.RUnlock()
	i := slices.IndexFunc(p.items, func(e workspaceEntry) bool { return e.ID == id })
	if i < 0 {
		return workspaceEntry{}, false
	}
	return p.items[i], true
}

func (p *workspaces) snapshot() []workspaceEntry {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return slices.Clone(p.items)
}

func (p *workspaces) scopedApps() []*App {
	p.mu.RLock()
	defer p.mu.RUnlock()
	out := []*App{p.device}
	for _, runtime := range p.apps {
		out = append(out, runtime.app)
	}
	return out
}

// A sibling only needs the device-wide activity bit, not the other workspace's
// session list or worker metrics. Use the existing coalesced state stream.
func (p *workspaces) bindActivity(app *App) {
	app.updates.mu.Lock()
	defer app.updates.mu.Unlock()
	app.updates.onStatus = func() {
		for _, sibling := range p.scopedApps() {
			if sibling != app {
				sibling.updates.notify("activity")
			}
		}
	}
}

func (a *App) hasSessionActivity(ctx context.Context) (bool, error) {
	active, err := a.store.HasSessionActivity(ctx)
	if err != nil || active || a.workspaces == nil {
		return active, err
	}
	for _, sibling := range a.workspaces.scopedApps() {
		if sibling == a || sibling.ctx.Err() != nil {
			continue
		}
		active, err := sibling.store.HasSessionActivity(ctx)
		if err != nil && sibling.ctx.Err() != nil {
			continue
		}
		if err != nil || active {
			return active, err
		}
	}
	return false, nil
}

func (p *workspaces) notify() {
	for _, a := range p.scopedApps() {
		a.updates.notify("workspaces", legacyWorkspaceTopic)
	}
}

func (p *workspaces) configDir(id string) string {
	return filepath.Join(p.device.configDir, workspaceDataDirectory, id)
}

func (p *workspaces) open(id string) (*workspaceRuntime, error) {
	// Caller holds op; capacity reads only the short-lived map lock.
	if runtime := p.apps[id]; runtime != nil {
		return runtime, nil
	}
	if err := p.device.ctx.Err(); err != nil {
		return nil, err
	}
	root := p.configDir(id)
	for _, dir := range []string{filepath.Dir(root), root} {
		info, err := os.Lstat(dir)
		if err != nil || !info.IsDir() || !platform.PrivateMode(info.Mode()) {
			return nil, errors.New("Workspace directory is missing or is not private")
		}
	}
	state := filepath.Join(root, "state")
	if info, err := os.Lstat(state); err == nil && (!info.IsDir() || !platform.PrivateMode(info.Mode())) {
		return nil, errors.New("invalid workspace state directory")
	}
	lock, err := instance.Lock(state)
	if err != nil {
		return nil, err
	}
	release := true
	defer func() {
		if release {
			instance.Unlock(lock)
		}
	}()
	if err = configstore.Migrate(root); err != nil {
		return nil, err
	}
	app, err := loadApp(p.device.ctx, func() {}, root, state, p.device.buildInfo, p)
	if err != nil {
		return nil, err
	}
	app.appHost = p.device.appHost
	app.listenerPort, app.listenerHost = p.device.listenerPort, p.device.listenerHost
	h := newAppHandler(app, nil)
	runtime := &workspaceRuntime{appHandler: h, unlock: func() { instance.Unlock(lock) }}
	p.mu.Lock()
	p.apps[id] = runtime
	p.mu.Unlock()
	release = false
	if err = app.start(); err != nil {
		p.closeRuntime(id)
		return nil, err
	}
	return runtime, nil
}

func (p *workspaces) closeRuntime(id string) {
	runtime := p.apps[id]
	if runtime == nil {
		return
	}
	// Keep this instance in the capacity calculation until its workers drain.
	runtime.close()
	p.detachRuntime(id, runtime)
}

func (p *workspaces) detachRuntime(id string, runtime *workspaceRuntime) {
	p.admission.Lock()
	p.mu.Lock()
	delete(p.apps, id)
	p.mu.Unlock()
	p.admission.Unlock()
	runtime.unlock()
}

func (p *workspaces) close() {
	p.op.Lock()
	defer p.op.Unlock()
	for id := range p.apps {
		p.closeRuntime(id)
	}
}

func (p *workspaces) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	requestPath := r.URL.Path
	if suffix, ok := strings.CutPrefix(requestPath, legacyWorkspaceRegistry); ok && (suffix == "" || strings.HasPrefix(suffix, "/")) {
		requestPath = workspaceRegistry + suffix
	}
	if requestPath == workspaceRegistry || strings.HasPrefix(requestPath, workspaceRegistry+"/") {
		p.manage(w, r, requestPath)
		return
	}
	legacyPath, legacy := strings.CutPrefix(requestPath, legacyWorkspacePrefix)
	if legacy {
		requestPath = workspacePrefix + legacyPath
	}
	id, path, _ := strings.Cut(strings.TrimPrefix(requestPath, workspacePrefix), "/")
	if path != "" && slashpath.Clean(path) != strings.TrimSuffix(path, "/") {
		http.NotFound(w, r)
		return
	}
	if !validWorkspaceID(id) {
		http.Error(w, "Unknown workspace", 404)
		return
	}
	if isWorkspaceRoute("/" + path) {
		http.NotFound(w, r)
		return
	}
	if path == "api/reset" || path == "api/restart" || path == "api/stop" || path == "api/server-config" && r.Method != http.MethodGet {
		http.Error(w, "Use the default workspace for Vista-wide controls", 409)
		return
	}
	p.op.Lock()
	if !slices.ContainsFunc(p.items, func(entry workspaceEntry) bool { return entry.ID == id }) {
		p.op.Unlock()
		if path == "api/events" {
			http.Error(w, "This workspace no longer exists", http.StatusGone)
		} else if r.Method == http.MethodGet && !strings.HasPrefix(path, "api/") {
			http.Redirect(w, r, "/", http.StatusFound)
		} else {
			http.NotFound(w, r)
		}
		return
	}
	// A document request needn't open the database. The SPA uses this URL as
	// its base and its authenticated data path opens the workspace on demand.
	if !strings.HasPrefix(path, "api/") {
		p.op.Unlock()
		if legacy && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
			target := *r.URL
			target.Path, target.RawPath = requestPath, ""
			http.Redirect(w, r, target.RequestURI(), http.StatusFound)
			return
		}
		next := r.Clone(r.Context())
		next.URL.Path = "/" + path
		next.URL.RawPath = ""
		p.device.root(w, next)
		return
	}
	runtime, err := p.open(id)
	if err != nil {
		p.op.Unlock()
		http.Error(w, "Could not open this workspace: "+err.Error(), 503)
		return
	}
	p.op.Unlock()
	next := r.Clone(r.Context())
	next.URL.Path = "/" + path
	next.URL.RawPath = ""
	runtime.ServeHTTP(w, next)
}

func (p *workspaces) manage(w http.ResponseWriter, r *http.Request, path string) {
	id, itemPath := strings.CutPrefix(path, workspaceRegistry+"/")
	switch r.Method {
	case http.MethodGet:
		if !itemPath {
			jsonOut(w, p.snapshot())
		} else if entry, ok := p.entry(id); ok {
			jsonOut(w, entry)
		} else {
			http.NotFound(w, r)
		}
		return
	case http.MethodDelete:
		if itemPath {
			p.deleteWorkspace(w, r, id)
			return
		}
	}
	created := r.Method == http.MethodPost && !itemPath
	if !created && !(r.Method == http.MethodPatch && itemPath) {
		http.Error(w, "method", http.StatusMethodNotAllowed)
		return
	}
	var input struct {
		Name *string `json:"name"`
		Icon *string `json:"icon"`
	}
	if decodeSettingsRequest(http.MaxBytesReader(w, r.Body, 4096), &input) != nil ||
		created && input.Name == nil || input.Name == nil && input.Icon == nil {
		http.Error(w, "Provide workspace settings", http.StatusBadRequest)
		return
	}
	var name string
	if input.Name != nil {
		name = strings.TrimSpace(*input.Name)
		if !validWorkspaceName(name) {
			http.Error(w, "Enter a name of at most 200 bytes", http.StatusBadRequest)
			return
		}
	}
	if input.Icon != nil && !validWorkspaceIcon(*input.Icon) {
		http.Error(w, "Choose a built-in workspace icon", http.StatusBadRequest)
		return
	}
	p.op.Lock()
	defer p.op.Unlock()
	if p.device.ctx.Err() != nil {
		http.Error(w, "Vista is stopping", 503)
		return
	}
	items := p.snapshot()
	var entry workspaceEntry
	var createdPath string
	index := len(items)
	if created {
		entry.ID = uuid.NewString()
		createdPath = p.configDir(entry.ID)
		if err := p.createDirectory(createdPath); err != nil {
			http.Error(w, "Could not create workspace: "+err.Error(), 500)
			return
		}
		items = append(items, entry)
	} else {
		index = slices.IndexFunc(items, func(e workspaceEntry) bool { return e.ID == id })
		if index < 0 {
			http.NotFound(w, r)
			return
		}
		entry = items[index]
	}
	if input.Name != nil {
		entry.Name = name
	}
	if input.Icon != nil {
		entry.Icon = *input.Icon
	}
	if entry == items[index] && !created {
		jsonOut(w, entry)
		return
	}
	items[index] = entry
	if err := p.saveRegistry(items); err != nil {
		if created {
			_ = os.RemoveAll(createdPath)
		} // Only the fresh, unregistered directory.
		http.Error(w, "Could not save the workspace registry", 500)
		return
	}
	if created {
		w.WriteHeader(http.StatusCreated)
	}
	jsonOut(w, entry)
}

func (p *workspaces) saveRegistry(items []workspaceEntry) error {
	data, err := json.Marshal(items)
	if err != nil {
		return err
	}
	if err := configstore.Write(p.device.configDir, configstore.Workspaces, data); err != nil {
		return err
	}
	p.mu.Lock()
	p.items = items
	p.mu.Unlock()
	p.notify()
	return nil
}

func (p *workspaces) createDirectory(path string) (err error) {
	dir := filepath.Dir(path)
	if err = os.Mkdir(dir, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || !platform.PrivateMode(info.Mode()) {
		return errors.New("invalid workspaces directory")
	}
	if err = os.Mkdir(path, 0700); err != nil {
		return err
	}
	defer func() {
		if err != nil {
			_ = os.RemoveAll(path)
		}
	}()
	// An explicitly empty catalog avoids inheriting environment credentials.
	return configstore.Write(path, configstore.Models, []byte(`{"default":"","models":[]}`))
}

func (a *App) deviceConfigDir() string {
	if a.workspaces != nil {
		return a.workspaces.device.configDir
	}
	return a.configDir
}

func (a *App) admissionLock() *sync.Mutex {
	if a.workspaces != nil {
		return &a.workspaces.admission
	}
	return &a.admissionMu
}

func (a *App) activeExecutions(ctx context.Context, own int) (int, error) {
	if a.workspaces == nil {
		return own, nil
	}
	for _, sibling := range a.workspaces.scopedApps() {
		if sibling == a {
			continue
		}
		counts, err := sibling.store.SessionCounts(ctx)
		if err != nil {
			return 0, fmt.Errorf("check workspace capacity: %w", err)
		}
		own += counts.Running
	}
	return own, nil
}
