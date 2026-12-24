package server

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"vista/internal/appdirs"
	"vista/internal/buildinfo"
	"vista/internal/codexauth"
	"vista/internal/configstore"
	"vista/internal/copilotauth"
	"vista/internal/debugconfig"
	"vista/internal/instance"
	"vista/internal/mcphost"
	"vista/internal/modelcatalog"
	"vista/internal/modeltrace"
	"vista/internal/network"
	"vista/internal/platform"
	"vista/internal/provider"
	"vista/internal/store"
	"vista/internal/tools"
	"vista/internal/workerproto"
	"vista/licenses"
)

type worker struct {
	rpcMu           sync.Mutex
	pendingRPC      map[string]chan workerproto.Result
	cmd             *exec.Cmd
	inlineStop      func()
	inlineExit      <-chan error
	owner           store.WorkerOwner
	input           io.WriteCloser
	writeMu         sync.Mutex
	runMu           sync.Mutex // Serializes dispatch with cancellation for this Worker.
	dispatchedRunID string
	stopping        bool
	exiting         bool
	done            chan struct{}
	metrics         workerproto.Metrics
	overBudget      bool
}
type App struct {
	idleSnapshots          idleSnapshotCache
	workspaces             *workspaces
	namedWorkspace         bool
	mcpHost                *mcphost.Process
	memoryMu               sync.Mutex
	workerLimitsMu         sync.Mutex
	memoryConfig           memoryConfig
	background             sync.WaitGroup
	scheduleWake           chan struct{}
	scheduledSessions      sync.Map // First Run completion wakes the scheduler and updates history.
	closeContext           context.CancelFunc
	sessionMutations       sync.Map // Per-session HTTP/queued-dispatch serialization.
	sessionActionMu        sync.Mutex
	sessionActions         map[string]*pendingSessionAction
	storageMu              sync.Mutex
	transfers              resourceTransfers
	skillsMu               sync.Mutex
	agentSettingsMu        sync.Mutex
	debugMu                sync.Mutex
	debugConfig            debugconfig.Config
	diagnosticStats        func(string) (modeltrace.StorageStats, error)
	serverConfigMu         sync.Mutex
	environmentCheck       environmentCheck
	listenerPort           func() int
	listenerHost           string
	appHost                string // Empty for the standalone service.
	portChange             func(http.ResponseWriter, *http.Request, RuntimeConfig, string, bool)
	storageConfigMu        sync.Mutex
	storageMigrationMu     sync.Mutex
	storageMigrationID     string
	storageMigrationCancel context.CancelFunc
	migrationWake          chan struct{}
	storageStatus          resourceStorageStatus
	storageGeneration      uint64
	storageScanned         uint64
	storageWake            chan struct{}
	reclaimWake            chan struct{}
	storageScanCancel      context.CancelFunc
	credentialCache        provider.CredentialCache
	processingInventory    processingInventoryCache
	mu                     sync.Mutex
	admissionMu            sync.Mutex
	workers                map[string]*worker
	workerLauncher         func(context.Context, string) (*worker, *bufio.Scanner, error)
	workerOperations       map[string]*workerOperation
	workerStarting         int
	workersStopping        bool
	workerFailures         map[string]workerFailureWindow
	store                  *store.Store
	dir                    string
	configDir              string
	started                time.Time
	buildInfo              buildinfo.Metadata
	hostOS                 string
	ctx                    context.Context
	cancel                 context.CancelFunc
	updates                stateHub
	hub                    eventHub
	modelMu                sync.RWMutex
	modelCatalogUpdateMu   sync.Mutex
	modelCatalogClient     *http.Client
	modelCatalogStatusMu   sync.Mutex
	modelCatalogStatus     catalogUpdateStatus
	modelCatalogWake       chan struct{}
	providerLoginMu        sync.Mutex
	providerLogins         map[string]*providerLogin
	codexAuthClient        *codexauth.Client
	copilotAuthClient      *copilotauth.Client
	modelRevision          uint64
	modelDiscoverySequence uint64
	modelDiscoveries       map[string]uint64
	models                 modelCatalog
	baseModels             modelCatalog
	localModels            map[string][]modelcatalog.InventoryModel
	customInventories      map[string][]modelcatalog.InventoryModel
	copilotInventories     map[string][]modelcatalog.InventoryModel
	codexInventories       map[string]codexInventory
	mcpMu                  sync.Mutex
	mcpServers             []workerproto.MCPServer
	mcpChecks              map[string]mcpCheck
	mcpLogins              map[string]*mcpLogin
	searchMu               sync.RWMutex
	searchProviders        []workerproto.SearchProvider
	searchConfig           searchSettingsConfig
}

const iosAppHost = "ios-app"

// A Server process keeps its identity when a full reset replaces its App.
var processInstanceID = uuid.NewString()

func Run(portOverride int, startRestart func(port int) (wait func() error, err error), options ...RunOptions) error {
	option := RunOptions{}
	if len(options) > 0 {
		option = options[0]
	}
	if option.Listener != nil {
		defer option.Listener.Close()
	}
	localAddress := ""
	if option.LocalAppToken != nil {
		addr, ok := localAppAddress(option.Listener)
		if !ok || startRestart != nil || option.ReservePortRestart != nil {
			return errors.New("the local app requires a fixed IPv4 loopback listener")
		}
		localAddress = addr
	}
	build, buildErr := buildinfo.Read()
	if buildErr != nil {
		log.Printf("binary hash unavailable: %v", buildErr)
	}
	configDir, err := appdirs.Config()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(configDir, 0700); err != nil {
		return fmt.Errorf("create configuration directory: %w", err)
	}
	dir, err := instance.Dir()
	if err != nil {
		return err
	}
	lock, err := instance.Lock(dir)
	if err != nil && option.WaitForInstance && platform.IsLockBusy(err) {
		err = waitInstanceLock(context.Background(), func() error { var nextErr error; lock, nextErr = instance.Lock(dir); return nextErr })
	}
	if err != nil {
		if platform.IsLockBusy(err) {
			return fmt.Errorf("Vista is already running: %w", err)
		}
		return fmt.Errorf("lock Vista instance: %w", err)
	}
	defer instance.Unlock(lock)
	if err := configstore.Migrate(configDir); err != nil {
		return fmt.Errorf("prepare configuration: %w", err)
	}
	network.SetConfigDir(configDir)
	config, err := LoadRuntimeConfig(configDir, portOverride)
	if err != nil {
		return err
	}
	socket := option.Listener
	if socket == nil {
		socket, err = net.Listen("tcp4", config.Address())
	}
	if err != nil {
		return fmt.Errorf("listen on %s: %w", config.Address(), err)
	}
	listener := &runtimeListener{listener: socket}
	defer listener.Close()
	parent := option.Parent
	if parent == nil {
		parent = context.Background()
	}
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	open := func() (*App, error) {
		app, err := loadApp(ctx, cancel, configDir, dir, build)
		if err != nil {
			return nil, err
		}
		app.workspaces, err = openWorkspaces(app)
		if err != nil {
			app.closeContext()
			_ = app.store.Close()
			return nil, err
		}
		app.workspaces.bindActivity(app)
		app.listenerPort = func() int { return listener.Addr().(*net.TCPAddr).Port }
		app.listenerHost = listener.Addr().(*net.TCPAddr).IP.String()
		if localAddress != "" {
			app.appHost = runtime.GOOS + "-app"
		}
		if err := app.start(); err != nil {
			app.closeContext()
			app.stopAll()
			app.background.Wait()
			_ = app.store.Close()
			return nil, err
		}
		return app, nil
	}
	app, err := open()
	if err != nil {
		return err
	}
	handler := newAppHandler(app, open)
	handler.reservePortRestart = option.ReservePortRestart
	defer handler.close()
	if startRestart != nil {
		handler.startRestart = func() (func() error, error) {
			return startRestart(listener.Addr().(*net.TCPAddr).Port)
		}
	}
	var frontend http.Handler = cors(handler)
	if localAddress != "" {
		frontend = protectAppLoopback(localAddress, option.LocalAppToken, frontend)
	}
	srv := &http.Server{Handler: frontend, ReadHeaderTimeout: 5 * time.Second, MaxHeaderBytes: 16 << 10}
	handler.restart = func() (string, error) {
		if localAddress != "" {
			// Reset replaces data, not the app's private origin or its listener.
			srv.SetKeepAlivesEnabled(false)
			srv.SetKeepAlivesEnabled(true)
			return "http://" + localAddress, nil
		}
		// The saved port was deleted. Resolve startup defaults and external
		// environment again, rather than carrying the previous CLI launch port.
		config, err := LoadRuntimeConfig(configDir, 0)
		if err != nil {
			return "", err
		}
		address := "http://" + config.ClientAddress()
		if config.Address() != listener.Addr().String() {
			next, err := net.Listen("tcp4", config.Address())
			if err != nil {
				return "", fmt.Errorf("listen after reset on %s: %w", config.Address(), err)
			}
			if err := instance.Write(dir, instance.Info{PID: os.Getpid(), Address: address}); err != nil {
				next.Close()
				return "", err
			}
			if err := listener.replace(next); err != nil {
				return "", err
			}
		}
		// All previous API work has drained; retire idle connections to the old
		// address. The reset response itself requests Connection: close.
		srv.SetKeepAlivesEnabled(false)
		srv.SetKeepAlivesEnabled(true)
		return address, nil
	}
	go func() {
		<-ctx.Done()
		shutdown, c := context.WithTimeout(context.Background(), 10*time.Second)
		defer c()
		_ = srv.Shutdown(shutdown)
	}()
	address := "http://" + config.ClientAddress()
	if localAddress != "" {
		address = "http://" + localAddress
	}
	if err := instance.Write(dir, instance.Info{PID: os.Getpid(), Address: address}); err != nil {
		return err
	}
	defer os.Remove(filepath.Join(dir, "instance.json"))
	if option.OnListening != nil {
		option.OnListening()
	}
	log.Printf("Vista listening on http://%s", listener.Addr())
	err = srv.Serve(listener)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

// loadApp opens one generation of user data. The HTTP listener and instance lock
// outlive it so a full reset can replace all configuration and state in place.
func loadApp(parent context.Context, cancel context.CancelFunc, configDir, dir string, build buildinfo.Metadata, scoped ...*workspaces) (_ *App, err error) {
	parent = network.WithConfigDir(appdirs.WithConfigDir(parent, configDir), configDir)
	st, err := store.Open(filepath.Join(dir, "vista.db"))
	if err != nil {
		return nil, err
	}
	defer func() {
		if err != nil {
			_ = st.Close()
		}
	}()
	owners, err := st.WorkerOwners(context.Background())
	if err != nil {
		return nil, fmt.Errorf("read Worker ownership records: %w", err)
	}
	for _, owner := range owners {
		if err := platform.KillOwnedSession(owner.PID, owner.StartTime); err != nil && !errors.Is(err, platform.ErrIdentityMismatch) {
			return nil, fmt.Errorf("clean up previous Worker for session %s: %w", owner.SessionID, err)
		}
		if err := st.ClearWorkerOwner(context.Background(), owner); err != nil {
			return nil, fmt.Errorf("clear previous Worker ownership record: %w", err)
		}
	}
	if err := mcphost.Recover(dir); err != nil {
		return nil, err
	}
	// Only uncommitted HTTP input is staged here. Old Workers are gone, so
	// abandoned uploads can be discarded without touching retained resources.
	if err := os.RemoveAll(filepath.Join(dir, "inputs")); err != nil {
		return nil, fmt.Errorf("discard interrupted image uploads: %w", err)
	}
	if err := os.RemoveAll(filepath.Join(dir, "shell-scripts")); err != nil {
		return nil, fmt.Errorf("discard interrupted shell scripts: %w", err)
	}
	if err := os.RemoveAll(filepath.Join(dir, "resource-staging")); err != nil {
		return nil, err
	}
	if err := st.RecoverExecutions(context.Background()); err != nil {
		return nil, fmt.Errorf("reconcile interrupted executions: %w", err)
	}
	if _, err := st.InterruptJobs(context.Background(), "", "Server restarted before the background job result was confirmed"); err != nil {
		return nil, fmt.Errorf("reconcile background jobs: %w", err)
	}
	if _, err := st.InterruptArtifacts(context.Background(), "", "Server restarted before output completeness was confirmed"); err != nil {
		return nil, fmt.Errorf("reconcile output artifacts: %w", err)
	}
	ctx, closeContext := context.WithCancel(parent)
	defer func() {
		if err != nil {
			closeContext()
		}
	}()
	if len(scoped) == 0 {
		if err := provider.LoadModelCatalog(configDir); err != nil {
			log.Printf("local model catalog unavailable: %v", err)
		}
	}
	models, err := modelcatalog.Load(configDir)
	if err != nil {
		return nil, err
	}
	mcpServers, err := loadMCPConfig(configDir)
	if err != nil {
		return nil, err
	}
	searchConfigs, err := searchProviders(len(scoped) > 0)
	if err != nil {
		return nil, err
	}
	searchSettings, err := loadSearchSettings(configDir)
	if err != nil {
		return nil, err
	}
	memorySettings, err := loadMemoryConfig(configDir)
	if err != nil {
		return nil, err
	}
	app := &App{memoryConfig: memorySettings, workers: map[string]*worker{}, workerFailures: map[string]workerFailureWindow{}, store: st, dir: dir, configDir: configDir, started: time.Now(), buildInfo: build, hostOS: platform.HostOS(), ctx: ctx, cancel: cancel, closeContext: closeContext, models: models, baseModels: models, localModels: map[string][]modelcatalog.InventoryModel{}, customInventories: map[string][]modelcatalog.InventoryModel{}, mcpServers: mcpServers, searchProviders: searchConfigs, searchConfig: searchSettings}
	if len(scoped) > 0 {
		app.workspaces = scoped[0]
		app.workspaces.bindActivity(app)
		app.namedWorkspace = true
	}
	app.initCatalogUpdates()
	return app, nil
}

func (a *App) start() error {
	items, err := a.store.RuntimeSessions(a.ctx)
	if err != nil {
		return err
	}
	a.scheduleWake = make(chan struct{}, 1)
	a.background.Go(a.cleanModelDiagnostics)
	a.background.Go(a.backfillMessageSearch)
	// Failed replenishment must not prevent read-only access or cleanup. A
	// missing pool closes write admission; it never falls back to a new pool.
	if err := a.reconcileCapacity(a.ctx); err != nil {
		log.Printf("resource storage requires recovery before accepting uploads")
	}
	if err := a.store.ResourceControl().Library.RecoverRawUploads(a.ctx); err != nil {
		return fmt.Errorf("recover interrupted uploads: %w", err)
	}
	a.storageWake = make(chan struct{}, 1)
	a.background.Go(a.syncResourceStorage)
	a.migrationWake = make(chan struct{}, 1)
	a.reclaimWake = make(chan struct{}, 1)
	a.background.Go(a.cleanResourceTransfers)
	a.background.Go(a.runResourceMigrations)
	a.wakeResourceMigration()
	a.background.Go(a.watchManagedFiles)
	a.startMCPHost()
	if !a.namedWorkspace {
		a.background.Go(func() { a.pollModelCatalog(a.ctx) })
	}
	a.refreshLocalModels(a.ctx)
	a.background.Go(func() { a.pollLocalModels(a.ctx) })
	a.background.Go(func() { a.refreshCustomModels(a.ctx) })
	a.background.Go(func() { a.pollCustomModels(a.ctx) })
	a.background.Go(func() { a.refreshCopilotModels(a.ctx) })
	a.background.Go(func() { a.pollCopilotModels(a.ctx) })
	a.background.Go(func() { a.refreshCodexModels(a.ctx) })
	a.background.Go(func() { a.pollCodexModels(a.ctx) })
	for _, item := range items {
		if item.Open {
			if err := a.startWorker(item.ID); err != nil {
				log.Printf("restore worker %s: %v", item.ID, err)
			} else {
				a.background.Go(func() {
					a.launchQueuedInput(item.ID)
					a.launchRuntimeContinuation(item.ID)
				})
			}
		}
	}
	a.background.Go(a.runSchedules)
	if a.workspaces != nil && !a.namedWorkspace {
		a.background.Go(a.workspaces.restoreScheduleWorkspaces)
	}
	return nil
}

func (a *App) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /licenses", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		http.ServeContent(w, r, "THIRD_PARTY_NOTICES", time.Time{}, strings.NewReader(licenses.Text))
	})
	mux.HandleFunc("/api/events", a.stateEvents)
	mux.HandleFunc("/api/schedules", a.schedulesHTTP)
	mux.HandleFunc("/api/schedules/", a.schedulesHTTP)
	mux.HandleFunc("/api/events/subscriptions", a.stateInterests)
	mux.HandleFunc("/api/status", a.status)
	mux.HandleFunc("/api/server-config", a.serverConfigHTTP)
	mux.HandleFunc("/api/network-config", a.networkConfigHTTP)
	mux.HandleFunc("/api/network-check", a.networkCheckHTTP)
	mux.HandleFunc("POST /api/environment-check", a.environmentCheckHTTP)
	// A cross-origin image load is a narrow, credential-free readiness signal
	// for a user-confirmed port move; it exposes no application state.
	mux.HandleFunc("/api/port-ready.svg", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "image/svg+xml")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Cross-Origin-Resource-Policy", "cross-origin")
		_, _ = io.WriteString(w, `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>`)
	})
	mux.HandleFunc("/api/memory-config", a.memorySettingsHTTP)
	mux.HandleFunc("/api/resource-storage", a.resourceStorage)
	mux.HandleFunc("/api/models", a.modelList)
	mux.HandleFunc("/api/model-catalog", a.modelCatalogHandler)
	mux.HandleFunc("/api/user-agent", a.userAgentSettings)
	mux.HandleFunc("/api/debug", a.debugSettings)
	mux.HandleFunc("/api/diagnostics", a.clearModelDiagnostics)
	mux.HandleFunc("/api/model-config", a.modelSettings)
	mux.HandleFunc("/api/generation-models", a.generationCandidates)
	mux.HandleFunc("/api/generation-roster", a.generationRosterAPI)
	mux.HandleFunc("/api/provider-config", a.providerSettings)
	mux.HandleFunc("/api/provider-config/impact", a.providerRemovalImpact)
	mux.HandleFunc("/api/provider-auth/codex", a.startProviderLogin)
	mux.HandleFunc("/api/provider-auth/codex/", a.providerLoginStatus)
	mux.HandleFunc("/api/provider-auth/copilot", a.startProviderLogin)
	mux.HandleFunc("/api/provider-auth/copilot/", a.providerLoginStatus)
	mux.HandleFunc("/api/agent-settings", a.agentSettings)
	mux.HandleFunc("/api/search-config", a.searchSettings)
	mux.HandleFunc("/api/mcp-config", a.mcpSettings)
	mux.HandleFunc("/api/mcp-servers/", a.mcpServerAction)
	mux.HandleFunc("/api/mcp-auth/", a.mcpLoginStatus)
	mux.HandleFunc("/api/skills", a.skillSettings)
	mux.HandleFunc("/api/skills/", a.skillSetting)
	mux.HandleFunc("/api/preferences", a.preferences)
	mux.HandleFunc("/api/statistics", a.statistics)
	mux.HandleFunc("/api/connection-statistics", a.connectionStatistics)
	mux.HandleFunc("/api/model-processing-tiers", a.modelProcessingTiers)
	mux.HandleFunc("/api/statistics/reset", a.resetStatistics)
	mux.HandleFunc("/api/activity", a.activity)
	mux.HandleFunc("/api/model-discovery", a.discoverCustomModels)
	mux.HandleFunc("/api/zen-model-discovery", a.discoverZenModels)
	mux.HandleFunc("/api/stop", a.stop)
	for _, root := range []string{"/api/drafts/{draft}/uploads", "/api/sessions/{session}/uploads"} {
		mux.HandleFunc(root, a.resourceTransfer)
		mux.HandleFunc(root+"/{upload}", a.resourceTransfer)
		mux.HandleFunc(root+"/{upload}/complete", a.resourceTransfer)
	}
	mux.HandleFunc("/api/drafts/", a.drafts)
	mux.HandleFunc("/api/sessions", a.sessions)
	mux.HandleFunc("/api/sessions/", a.session)
	mux.HandleFunc("GET "+replyFramePath+"{mode}", desktopReplyFrame)
	mux.HandleFunc("/assets/", a.asset)
	mux.HandleFunc("/", a.root)
	return cors(a.networkRequests(a.stateMutations(mux)))
}

// CORS is intentionally unrestricted; deployment controls access.
func cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/restart" || r.URL.Path == "/api/reset" {
			w.Header().Set("Cache-Control", "no-store")
		}
		headers := w.Header()
		origin := r.Header.Get("Origin")
		if origin == "" {
			origin = "*"
		}
		headers.Set("Access-Control-Allow-Origin", origin)
		headers.Set("Access-Control-Allow-Credentials", "true")
		headers.Set("Access-Control-Expose-Headers", "Allow, Content-Disposition, Content-Range, ETag, Location")
		headers.Set("Vary", "Origin")
		if r.Method == http.MethodOptions {
			method := r.Header.Get("Access-Control-Request-Method")
			if method == "" {
				method = "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS"
			}
			headers.Set("Access-Control-Allow-Methods", method)
			headers.Set("Access-Control-Allow-Headers", r.Header.Get("Access-Control-Request-Headers"))
			headers.Set("Access-Control-Max-Age", "3600")
			headers.Set("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers")
			headers.Set("Cache-Control", "no-store")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}
func jsonOut(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}
func (a *App) status(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != "GET" {
		http.Error(w, "method", 405)
		return
	}
	status, err := a.statusSnapshot(r.Context(), r.Host)
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}
	jsonOut(w, status)
}

func (a *App) statusSnapshot(ctx context.Context, host string) (map[string]any, error) {
	branching, err := a.store.Branching(ctx)
	if err != nil {
		return nil, err
	}
	counts, err := a.store.SessionCounts(ctx)
	if err != nil {
		return nil, err
	}
	a.mu.Lock()
	count := len(a.workers)
	residentBytes := platform.RSS() + a.residentMemoryLocked()
	workerMetrics := make([]map[string]any, 0, count)
	for id, worker := range a.workers {
		pid := 0 // In-process Workers have no independent PID or RSS sample.
		if worker.cmd != nil && worker.cmd.Process != nil {
			pid = worker.cmd.Process.Pid
		}
		workerMetrics = append(workerMetrics, map[string]any{"sessionId": id, "pid": pid, "memory": worker.metrics})
	}
	a.mu.Unlock()
	unavailable := counts.Open - count
	if unavailable < 0 {
		unavailable = 0
	}
	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)
	models := a.modelsSnapshot()
	defaultModel, defaultKey, _ := models.ResolveEnabled("")
	providerName := defaultModel.ProviderID
	if providerName == "" {
		providerName = defaultModel.Provider
	}
	defaultModelLabel := defaultKey
	for _, item := range models.Models {
		if item.Key != defaultKey || item.ProviderID != "custom" && item.Provider != "openai-chat" && item.Provider != "openai-responses" {
			continue
		}
		if item.Name != "" {
			providerName = item.Name
			defaultModelLabel = item.Name + "/" + item.ID
		}
		break
	}
	var mcpHostStatus any
	if a.mcpHost != nil {
		pid, metrics := a.mcpHost.Status()
		mcpHostStatus = map[string]any{"pid": pid, "memory": metrics}
	}
	debug := a.currentDebugConfig()
	return map[string]any{"state": "running", "branching": branching, "debugMode": debug.Enabled, "debugRevision": debug.Revision, "instanceId": processInstanceID, "pid": os.Getpid(), "version": buildinfo.Version, "binaryHash": a.buildInfo.BinaryHash, "sourceCommit": a.buildInfo.SourceCommit, "sourceModified": a.buildInfo.SourceModified, "hostOS": a.hostOS, "address": "http://" + host, "provider": providerName, "model": defaultModel.ID, "defaultModel": defaultModelLabel, "defaultModelKey": defaultKey, "uptimeSeconds": int(time.Since(a.started).Seconds()), "sessions": map[string]int{"total": counts.Total, "open": counts.Open, "closed": counts.Total - counts.Open, "running": counts.Running, "idle": counts.Open - counts.Running, "unavailable": unavailable, "workers": count}, "managedBackgroundProcesses": counts.Jobs, "eventStreams": a.hub.subscriberCount() + a.updates.count(), "eventStreamLimit": maxEventStreams + maxStateEventStreams, "memory": map[string]uint64{"heapBytes": mem.HeapAlloc, "rssBytes": platform.RSS(), "peakRssBytes": platform.PeakRSS()}, "capacity": map[string]any{"config": a.memorySettings(), "residentBytes": residentBytes}, "workerMetrics": workerMetrics, "mcpHost": mcpHostStatus, "sampledAt": time.Now().UTC().Format(time.RFC3339Nano)}, nil
}

func (a *App) modelList(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" {
		http.Error(w, "method", 405)
		return
	}
	snapshot, err := a.publicModelsSnapshot(r.Context())
	if err != nil {
		http.Error(w, "could not read model preferences", http.StatusInternalServerError)
		return
	}
	jsonOut(w, snapshot)
}
func (a *App) stop(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		http.Error(w, "method", 405)
		return
	}
	w.WriteHeader(202)
	go a.cancel()
}
func (a *App) sessions(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	switch r.Method {
	case "GET":
		page, paginated, err := parsePagination(r.URL.Query())
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		var filter []bool
		sort := store.SessionSort(r.URL.Query().Get("sort"))
		if len(r.URL.Query()["sort"]) > 1 || !sort.Valid() || (r.URL.Query().Has("sort") && !paginated) {
			http.Error(w, "sort requires pagination and must be created-desc, created-asc, updated-desc, updated-asc or title-asc", http.StatusBadRequest)
			return
		}
		if value, present := r.URL.Query()["open"]; present {
			if len(value) != 1 || (value[0] != "true" && value[0] != "false") {
				http.Error(w, "open must be true or false", http.StatusBadRequest)
				return
			}
			filter = []bool{value[0] == "true"}
		}
		if paginated {
			query := r.URL.Query()
			if len(query["search"]) > 1 || len(query.Get("search")) > 1024 || len(query["untitledLabel"]) > 1 || len(query.Get("untitledLabel")) > 200 {
				http.Error(w, "invalid search", http.StatusBadRequest)
				return
			}
			version := a.stateVersion("sessions")
			search := store.SessionSearch{Text: query.Get("search"), UntitledLabel: query.Get("untitledLabel"), Sort: sort}
			items, err := a.sessionPage(r.Context(), page, search, filter...)
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			jsonOut(w, struct {
				store.SessionPage
				Version string `json:"version"`
			}{items, version})
			return
		}
		items, err := a.store.List(r.Context(), filter...)
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		jsonOut(w, items)
	case "POST":
		r.Body = http.MaxBytesReader(w, r.Body, 4096)
		var input struct {
			Title            string `json:"title"`
			ModelOverrideKey string `json:"modelOverrideKey"`
		}
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
			http.Error(w, "invalid body", 400)
			return
		}
		input.Title = strings.TrimSpace(input.Title)
		if len(input.Title) > 200 {
			http.Error(w, "title too long", 400)
			return
		}
		if input.Title == "" {
			input.Title = "New session"
		}
		var override string
		modelRevision := a.modelSelectionRevision()
		if input.ModelOverrideKey != "" {
			var err error
			override, err = a.conversationOverride(r.Context(), input.ModelOverrideKey)
			if err != nil {
				http.Error(w, err.Error(), 400)
				return
			}
		}
		id := uuid.NewString()
		item, err := a.store.Create(r.Context(), id, input.Title)
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		if override != "" {
			item, err = a.saveSessionModelSelection(r.Context(), id, store.SessionSelectionPatch{ModelOverrideKey: &override, ManualModelKey: &override}, modelRevision)
		} else {
			item, err = a.initializeSessionSelection(r.Context(), id)
		}
		if err != nil {
			_ = a.store.Delete(r.Context(), id)
			if errors.Is(err, errModelSelectionChanged) {
				http.Error(w, err.Error(), http.StatusConflict)
				return
			}
			http.Error(w, "could not initialize session preferences", 500)
			return
		}
		if err := a.startWorker(id); err != nil {
			_ = a.store.Delete(r.Context(), id)
			http.Error(w, err.Error(), 503)
			return
		}
		w.WriteHeader(201)
		jsonOut(w, item)
	default:
		http.Error(w, "method", 405)
	}
}
func (a *App) session(w http.ResponseWriter, r *http.Request) {
	part := strings.TrimPrefix(r.URL.Path, "/api/sessions/")
	bits := strings.Split(part, "/")
	if len(bits) == 0 {
		http.NotFound(w, r)
		return
	}
	id, err := uuid.Parse(bits[0])
	if err != nil {
		http.NotFound(w, r)
		return
	}
	if len(bits) == 3 && bits[1] == "session-action" {
		a.confirmSessionAction(w, r, id.String(), bits[2])
		return
	}
	if len(bits) >= 2 && bits[1] == "group" {
		switch {
		case len(bits) == 2 && r.Method == http.MethodDelete:
			a.changeConversation(w, r, id.String(), true)
		case len(bits) == 3 && bits[2] == "close" && r.Method == http.MethodPost:
			a.changeConversation(w, r, id.String(), false)
		default:
			http.NotFound(w, r)
		}
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		unlock := a.lockSessionMutation(id.String())
		defer unlock()
	}
	item, err := a.store.Get(r.Context(), id.String())
	if errors.Is(err, store.ErrNotFound) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}
	if len(bits) == 4 && bits[1] == "messages" && (bits[3] == "revert" && r.Method == http.MethodPost || bits[3] == "draft" && r.Method == http.MethodGet) {
		messageID, err := uuid.Parse(bits[2])
		if err != nil {
			http.NotFound(w, r)
			return
		}
		if bits[3] == "draft" {
			result, err := a.messageDraft(r.Context(), item.ID, messageID.String())
			if err != nil {
				revertHTTPError(w, err)
				return
			}
			jsonOut(w, result)
			return
		}
		a.revertMessage(w, r, item.ID, messageID.String())
		return
	}
	if len(bits) >= 2 && bits[1] == "history-versions" {
		a.historyVersions(w, r, item.ID, bits[2:])
		return
	}
	if len(bits) == 2 && bits[1] == "branches" && r.Method == http.MethodGet {
		branches, err := a.store.Branches(r.Context(), item.ID)
		if err != nil {
			revertHTTPError(w, err)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		jsonOut(w, branches)
		return
	}
	if len(bits) == 2 && bits[1] == "branch-preference" && r.Method == http.MethodPut {
		changed, err := a.store.PreferBranch(r.Context(), item.ID)
		switch {
		case errors.Is(err, store.ErrClosed):
			http.Error(w, "branch is closed", http.StatusConflict)
		case errors.Is(err, store.ErrNotFound):
			http.NotFound(w, r)
		case err != nil:
			http.Error(w, "could not save preferred branch", http.StatusInternalServerError)
		default:
			if changed {
				a.updates.notify("sessions")
			}
			w.WriteHeader(http.StatusNoContent)
		}
		return
	}
	if len(bits) >= 3 && bits[1] == "inputs" {
		a.inputQueue(w, r, item.ID, bits[2:])
		return
	}
	if len(bits) == 3 && bits[1] == "resources" {
		a.sessionResource(w, r, item.ID, bits[2])
		return
	}
	if (len(bits) == 4 || len(bits) == 5) && bits[1] == "runs" && bits[3] == "diagnostics" && r.Method == http.MethodGet {
		id := ""
		if len(bits) == 5 {
			id = bits[4]
		}
		a.modelDiagnostics(w, r, item.ID, bits[2], id)
		return
	}
	if len(bits) == 4 && bits[1] == "runs" && bits[3] == "stop-agent" && r.Method == http.MethodPost {
		if !item.Open {
			http.Error(w, "session is closed", http.StatusConflict)
			return
		}
		a.stopAgent(w, r, item.ID, bits[2])
		return
	}
	if len(bits) == 2 && bits[1] == "selection" && r.Method == http.MethodPatch {
		a.sessionSelection(w, r, item.ID)
		return
	}
	if len(bits) == 2 && bits[1] == "context" && r.Method == http.MethodGet {
		a.compactionStatus(w, r, item.ID)
		return
	}
	if len(bits) == 2 && bits[1] == "context-usage" && r.Method == http.MethodGet {
		a.contextUsage(w, r, item.ID)
		return
	}
	if len(bits) == 2 && bits[1] == "compact" && r.Method == http.MethodPost {
		a.compactSession(w, r, item.ID)
		return
	}
	if r.Method == http.MethodPatch && len(bits) == 1 {
		r.Body = http.MaxBytesReader(w, r.Body, 1024)
		var input struct {
			Title  *string `json:"title"`
			Pinned *bool   `json:"pinned"`
		}
		decoder := json.NewDecoder(r.Body)
		decoder.DisallowUnknownFields()
		if decoder.Decode(&input) != nil || decoder.Decode(new(any)) != io.EOF {
			http.Error(w, "invalid session update", 400)
			return
		}
		if (input.Title == nil) == (input.Pinned == nil) {
			http.Error(w, "provide either title or pinned", 400)
			return
		}
		if input.Title != nil {
			title := strings.TrimSpace(*input.Title)
			if title == "" || len(title) > 200 || strings.ContainsAny(title, "\r\n") {
				http.Error(w, "title must be one line and at most 200 bytes", 400)
				return
			}
			event, err := a.store.Rename(r.Context(), item.ID, title)
			if errors.Is(err, store.ErrNotFound) {
				http.NotFound(w, r)
				return
			}
			if err != nil {
				http.Error(w, err.Error(), 500)
				return
			}
			item.Title, item.TitleThroughSequence = title, event.Sequence
			a.notifySessionTitle(event.SessionID)
		} else {
			if err := a.store.SetPinned(r.Context(), item.ID, *input.Pinned); err != nil {
				http.Error(w, err.Error(), 500)
				return
			}
			item.Pinned = *input.Pinned
			a.updates.notify("sessions")
		}
		jsonOut(w, item)
		return
	}
	if r.Method == "DELETE" && len(bits) == 1 {
		branches, err := a.store.Branches(r.Context(), item.ID)
		if err != nil {
			revertHTTPError(w, err)
			return
		}
		for _, branch := range branches {
			if branch.ParentID == item.ID || branch.RootID == item.ID && branch.ID != item.ID {
				http.Error(w, store.ErrBranchHasChildren.Error(), 409)
				return
			}
		}
		if err := a.store.SetOpen(r.Context(), item.ID, false); err != nil {
			http.Error(w, "could not close session", http.StatusInternalServerError)
			return
		}
		a.stopWorker(item.ID)
		paths, err := a.store.ArtifactPaths(r.Context(), item.ID)
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		if err := a.store.Delete(r.Context(), item.ID); err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		a.removeSessionOutputs(item.ID, paths)
		w.WriteHeader(204)
		return
	}
	if len(bits) == 2 && bits[1] == "resources" && r.Method == http.MethodPost {
		a.uploadResource(w, r, item.ID)
		return
	}
	if len(bits) == 4 && bits[1] == "messages" && bits[3] == "attachments" && r.Method == http.MethodGet {
		messageID, err := uuid.Parse(bits[2])
		if err != nil {
			http.NotFound(w, r)
			return
		}
		refs, err := a.store.MessageResources(r.Context(), item.ID, messageID.String())
		if err != nil {
			http.Error(w, "could not read message attachments", 500)
			return
		}
		jsonOut(w, refs)
		return
	}
	if len(bits) == 5 && bits[1] == "messages" && bits[3] == "images" && r.Method == "GET" {
		messageID, parseErr := uuid.Parse(bits[2])
		index, indexErr := strconv.Atoi(bits[4])
		if parseErr != nil || indexErr != nil || index < 0 {
			http.NotFound(w, r)
			return
		}
		refs, err := a.store.MessageResources(r.Context(), item.ID, messageID.String())
		if err != nil {
			http.Error(w, "could not read message image", 500)
			return
		}
		if index >= len(refs) {
			http.NotFound(w, r)
			return
		}
		a.serveResource(w, r, refs[index])
		return
	}
	if len(bits) == 2 && bits[1] == "artifacts" && r.Method == "GET" {
		artifacts, err := a.store.Artifacts(r.Context(), item.ID)
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		jsonOut(w, artifacts)
		return
	}
	if len(bits) == 4 && bits[1] == "artifacts" && bits[3] == "output" && r.Method == "GET" {
		artifactID, parseErr := uuid.Parse(bits[2])
		if parseErr != nil {
			http.NotFound(w, r)
			return
		}
		artifact, err := a.store.GetArtifact(r.Context(), item.ID, artifactID.String())
		if errors.Is(err, store.ErrNotFound) {
			http.NotFound(w, r)
			return
		}
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		if tools.IsStagedOutput(artifact.OutputPath) {
			http.Error(w, "staged attachment has no text output", http.StatusUnsupportedMediaType)
			return
		}
		a.outputPage(w, r, artifact.ID, artifact.OutputPath, artifact.Complete)
		return
	}
	if len(bits) == 2 && bits[1] == "jobs" && r.Method == "GET" {
		jobs, err := a.store.Jobs(r.Context(), item.ID)
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		for i := range jobs {
			a.jobSize(&jobs[i])
		}
		jsonOut(w, jobs)
		return
	}
	if (len(bits) == 3 || len(bits) == 4) && bits[1] == "jobs" {
		jobID, parseErr := uuid.Parse(bits[2])
		if parseErr != nil {
			http.NotFound(w, r)
			return
		}
		job, jobErr := a.store.GetJob(r.Context(), item.ID, jobID.String())
		if errors.Is(jobErr, store.ErrNotFound) {
			http.NotFound(w, r)
			return
		}
		if jobErr != nil {
			http.Error(w, jobErr.Error(), 500)
			return
		}
		if len(bits) == 3 {
			if r.Method != http.MethodGet {
				http.Error(w, "method", http.StatusMethodNotAllowed)
				return
			}
			a.jobSize(&job)
			jsonOut(w, job)
			return
		}
		if bits[3] == "stop" && r.Method == "POST" {
			if job.Status != "starting" && job.Status != "running" {
				http.Error(w, "background job is not active", 409)
				return
			}
			if !item.Open || a.sendWorker(item.ID, workerproto.Command{Action: "stop_job", RunID: job.RunID, JobID: job.ID}) != nil {
				http.Error(w, "Worker is unavailable", 503)
				return
			}
			w.WriteHeader(202)
			return
		}
		if bits[3] == "output" && r.Method == "GET" {
			a.jobOutput(w, r, job)
			return
		}
	}
	if r.Method == http.MethodGet && (len(bits) == 5 && bits[1] == "runs" && bits[3] == "events" || len(bits) == 6 && bits[1] == "runs" && bits[3] == "turns" && bits[5] == "events") {
		runID, err := uuid.Parse(bits[2])
		if err != nil {
			http.NotFound(w, r)
			return
		}
		if len(bits) == 5 {
			a.runEvent(w, r, item.ID, runID.String(), bits[4])
		} else {
			a.runTurnEvents(w, r, item.ID, runID.String(), bits[4])
		}
		return
	}
	if len(bits) == 4 && bits[1] == "runs" && (bits[3] == "overview" || bits[3] == "main-outputs") && r.Method == "GET" {
		runID, err := uuid.Parse(bits[2])
		if err != nil {
			http.NotFound(w, r)
			return
		}
		if bits[3] == "main-outputs" {
			a.mainOutputs(w, r, item.ID, runID.String())
		} else {
			a.runOverview(w, r, item.ID, runID.String())
		}
		return
	}
	if len(bits) == 4 && bits[1] == "runs" && bits[3] == "model-output" && r.Method == "GET" {
		runID, parseErr := uuid.Parse(bits[2])
		if parseErr != nil {
			http.NotFound(w, r)
			return
		}
		turn, turnErr := strconv.ParseInt(r.URL.Query().Get("turn"), 10, 32)
		if turnErr != nil || turn <= 0 {
			http.Error(w, "invalid model turn", 400)
			return
		}
		offset, full, err := parseOutputRequest(r)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		var page store.ModelOutputPage
		if full {
			page, err = a.store.ReadFullModelOutput(r.Context(), item.ID, runID.String(), int32(turn))
		} else {
			page, err = a.store.ReadModelOutput(r.Context(), item.ID, runID.String(), int32(turn), offset, 4096)
		}
		if errors.Is(err, store.ErrNotFound) {
			http.NotFound(w, r)
			return
		}
		if errors.Is(err, store.ErrModelOutputRange) {
			http.Error(w, "invalid model output range", 416)
			return
		}
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		jsonOut(w, page)
		return
	}
	if r.Method != "POST" || len(bits) != 2 {
		if r.Method == "GET" && len(bits) == 2 {
			switch bits[1] {
			case "checkpoint":
				point, err := a.store.Checkpoint(r.Context(), item.ID)
				if errors.Is(err, store.ErrNotFound) {
					http.NotFound(w, r)
					return
				}
				if err != nil {
					http.Error(w, err.Error(), http.StatusInternalServerError)
					return
				}
				w.Header().Set("Cache-Control", "no-store")
				jsonOut(w, point)
				return
			case "snapshot":
				a.conversationSnapshot(w, r, item.ID)
				return
			case "messages":
				a.messages(w, r, item.ID)
				return
			case "message-window":
				a.messageWindow(w, r, item.ID)
				return
			case "inputs":
				inputs, err := a.store.RecentInputs(r.Context(), item.ID)
				if err != nil {
					http.Error(w, err.Error(), 500)
					return
				}
				jsonOut(w, inputs)
				return
			case "events":
				a.eventStream(w, r, item.ID, item.BranchRootID)
				return
			case "event-page":
				a.eventPage(w, r, item.ID)
				return
			}
		}
		http.Error(w, "method", 405)
		return
	}
	switch bits[1] {
	case "read":
		a.readSession(w, r, item.ID)
		return
	case "messages":
		a.submitMessage(w, r, item.ID)
		return
	case "cancel":
		if !item.Open {
			http.Error(w, "session is closed", 409)
			return
		}
		runID, lookupErr := a.store.RunningRunID(r.Context(), item.ID)
		if errors.Is(lookupErr, store.ErrNotFound) {
			http.Error(w, "session is idle", 409)
			return
		}
		if lookupErr != nil {
			http.Error(w, "could not find running execution", 500)
			return
		}
		if err := a.store.RequestRunCancellation(r.Context(), item.ID, runID); err != nil {
			http.Error(w, "could not pause pending inputs", 500)
			return
		}
		a.notifySession(item.ID, "sessions")
		if sendErr := a.cancelRun(r.Context(), item.ID, runID); sendErr != nil {
			http.Error(w, "Worker is unavailable", 503)
			return
		}
		w.WriteHeader(202)
		return
	case "close":
		err = a.store.SetOpen(r.Context(), item.ID, false)
		if err == nil {
			a.stopWorker(item.ID)
		}
	case "open":
		if !item.Open {
			if err = a.startWorker(item.ID); err == nil {
				err = a.store.SetOpen(r.Context(), item.ID, true)
			}
		}
	case "retry":
		if !item.Open {
			http.Error(w, "session is closed", 409)
			return
		}
		a.mu.Lock()
		if a.workerFailures != nil {
			delete(a.workerFailures, item.ID)
		}
		a.mu.Unlock()
		err = a.startWorker(item.ID)
		if err == nil {
			a.background.Go(func() {
				a.launchQueuedInput(item.ID)
				a.launchRuntimeContinuation(item.ID)
			})
		}
	default:
		http.NotFound(w, r)
		return
	}
	if err != nil {
		http.Error(w, err.Error(), 503)
		return
	}
	w.WriteHeader(204)
}

func (a *App) jobOutput(w http.ResponseWriter, r *http.Request, job store.Job) {
	a.outputPage(w, r, job.ID, job.OutputPath, job.Status != "starting" && job.Status != "running")
}

func validOutputPath(stateDir, outputPath string) bool {
	root := filepath.Join(stateDir, "outputs")
	rel, err := filepath.Rel(root, outputPath)
	return err == nil && rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func (a *App) openOutput(outputPath string) (*os.File, error) {
	if !validOutputPath(a.dir, outputPath) {
		return nil, errors.New("invalid output path")
	}
	rootPath := filepath.Join(a.dir, "outputs")
	root, err := os.OpenRoot(rootPath)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	rel, err := filepath.Rel(rootPath, outputPath)
	if err != nil {
		return nil, err
	}
	return root.Open(rel)
}

func (a *App) removeOutput(outputPath string) error {
	if !validOutputPath(a.dir, outputPath) {
		return errors.New("invalid output path")
	}
	rootPath := filepath.Join(a.dir, "outputs")
	root, err := os.OpenRoot(rootPath)
	if err != nil {
		return err
	}
	defer root.Close()
	rel, err := filepath.Rel(rootPath, outputPath)
	if err != nil {
		return err
	}
	return root.Remove(rel)
}

func (a *App) outputPage(w http.ResponseWriter, r *http.Request, id, outputPath string, complete bool) {
	if !validOutputPath(a.dir, outputPath) {
		http.Error(w, "invalid output path", 500)
		return
	}
	offset, full, err := parseOutputRequest(r)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	file, err := a.openOutput(outputPath)
	if err != nil {
		http.Error(w, "output unavailable", 404)
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || offset > info.Size() {
		http.Error(w, "invalid output range", 416)
		return
	}
	if raw := r.URL.Query().Get("limit"); raw != "" {
		limit, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || limit < 1 || limit > 65536 || full {
			http.Error(w, "invalid output limit", http.StatusBadRequest)
			return
		}
		a.outputRange(w, file, id, offset, limit, info.Size(), complete)
		return
	}
	length := min(int64(4096), info.Size()-offset)
	if full {
		length = info.Size()
	}
	buf := make([]byte, length)
	n, err := file.ReadAt(buf, offset)
	if (err != nil && err != io.EOF) || int64(n) != length {
		http.Error(w, "output read failed", 500)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	jsonOut(w, map[string]any{"id": id, "jobId": id, "offset": offset, "nextOffset": offset + length, "availableBytes": info.Size(), "content": strings.ToValidUTF8(string(buf), "�"), "complete": complete})
}
func (a *App) root(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	if (path != "/" && path != "/index.html" && path != "/settings" && path != "/settings/models" && path != "/settings/network" && path != "/settings/about" && path != "/settings/general" && path != "/settings/personalization" && path != "/settings/search" && path != "/settings/storage" && path != "/settings/mcp" && path != "/settings/skills" && path != "/settings/statistics" && path != "/settings/schedules" && path != "/schedules" && path != "/sessions" && !strings.HasPrefix(path, "/sessions/")) || (r.Method != "GET" && r.Method != "HEAD") {
		http.NotFound(w, r)
		return
	}
	if strings.HasPrefix(path, "/sessions/") {
		if _, err := uuid.Parse(strings.TrimPrefix(path, "/sessions/")); err != nil {
			http.NotFound(w, r)
			return
		}
	}
	a.serveFrontendFile(w, r, "index.html", false)
}
func (a *App) asset(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" && r.Method != "HEAD" {
		http.Error(w, "method", 405)
		return
	}
	a.serveFrontendFile(w, r, strings.TrimPrefix(r.URL.Path, "/"), true)
}
