package server

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"vista/internal/codexauth"
	"vista/internal/configstore"
	modelcfg "vista/internal/model"
	"vista/internal/modelcatalog"
	"vista/internal/network"
	"vista/internal/provider"
)

func codexTestApp(t *testing.T, ready <-chan struct{}) *App {
	t.Helper()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/accounts/deviceauth/usercode":
			fmt.Fprint(w, `{"device_auth_id":"private-device","user_code":"ABCD-EFGH","interval":"1"}`)
		case "/api/accounts/deviceauth/token":
			select {
			case <-ready:
			case <-r.Context().Done():
				return
			}
			fmt.Fprint(w, `{"authorization_code":"code","code_verifier":"verifier"}`)
		case "/oauth/token":
			claims, _ := json.Marshal(map[string]any{"exp": time.Now().Add(time.Hour).Unix(), "https://api.openai.com/auth": map[string]string{"chatgpt_account_id": "account"}})
			_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "header." + base64.RawURLEncoding.EncodeToString(claims) + ".signature", "refresh_token": "secret-refresh", "expires_in": 3600})
		default:
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(upstream.Close)
	transport := http.DefaultTransport
	http.DefaultTransport = catalogTestTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host == "chatgpt.com" && r.URL.Path == "/backend-api/codex/models" {
			body := `{"models":[
				{"slug":"gpt-5.4","display_name":"GPT-5.4 Codex","visibility":"list","context_window":272000,"supported_reasoning_levels":[{"effort":"low"},{"effort":"medium"},{"effort":"high"},{"effort":"xhigh"}],"service_tiers":["priority"]},
				{"slug":"gpt-6-luna","display_name":"GPT-6 Luna","visibility":"list","context_window":1050000,"supported_reasoning_levels":["low","high","max"]},
				{"slug":"hidden-codex","visibility":"hide"}
			]}`
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{"Content-Type": {"application/json"}}}, nil
		}
		return transport.RoundTrip(r)
	})
	t.Cleanup(func() { http.DefaultTransport = transport })
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	base := modelCatalog{}
	app := &App{configDir: dir, models: base, baseModels: base, codexAuthClient: &codexauth.Client{Issuer: upstream.URL, HTTP: upstream.Client()}}
	t.Cleanup(func() {
		app.providerLoginMu.Lock()
		defer app.providerLoginMu.Unlock()
		for _, login := range app.providerLogins {
			login.cancel()
		}
	})
	return app
}

func startTestCodexLogin(t *testing.T, app *App, input string) providerLogin {
	t.Helper()
	w := httptest.NewRecorder()
	app.startProviderLogin(w, httptest.NewRequest(http.MethodPost, "/api/provider-auth/codex", strings.NewReader(input)))
	if w.Code != 200 {
		t.Fatalf("start failed: %s", w.Body.String())
	}
	if strings.Contains(w.Body.String(), "private-device") || strings.Contains(w.Body.String(), "secret-refresh") {
		t.Fatal("secret in login response")
	}
	var login providerLogin
	if err := json.Unmarshal(w.Body.Bytes(), &login); err != nil {
		t.Fatal(err)
	}
	if login.ID == "" || login.UserCode != "ABCD-EFGH" {
		t.Fatalf("missing challenge: %s", w.Body.String())
	}
	return login
}

func awaitTestCodexLogin(t *testing.T, app *App, id string) providerLogin {
	t.Helper()
	app.background.Wait()
	w := httptest.NewRecorder()
	app.providerLoginStatus(w, httptest.NewRequest(http.MethodGet, "/api/provider-auth/codex/"+id, nil))
	var login providerLogin
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &login) != nil {
		t.Fatalf("read login status: %d %s", w.Code, w.Body)
	}
	return login
}

func TestCodexLoginConnectReloadReauthenticateAndDisconnect(t *testing.T) {
	ready := make(chan struct{})
	close(ready)
	app := codexTestApp(t, ready)
	login := startTestCodexLogin(t, app, `{"name":"My Codex"}`)
	if result := awaitTestCodexLogin(t, app, login.ID); result.Status != "connected" {
		t.Fatalf("login failed: %+v", result)
	}
	ctx := context.Background()
	raw, _, err := modelcatalog.Read(app.configDir)
	if err != nil || len(raw.Models) != 1 {
		t.Fatalf("connection not saved: %v", err)
	}
	anchor := raw.Models[0]
	path := codexauth.Path(app.configDir, anchor.ConnectionID)
	if anchor.APIKey != "" {
		t.Fatal("tokens stored in models.json")
	}
	w := httptest.NewRecorder()
	app.modelSettings(w, httptest.NewRequest(http.MethodGet, "/api/model-config", nil))
	if strings.Contains(w.Body.String(), "signature") || strings.Contains(w.Body.String(), "secret-refresh") || !strings.Contains(w.Body.String(), `"credentialMode":"oauth"`) {
		t.Fatalf("incorrect public settings: %s", w.Body.String())
	}
	app.refreshCodexModels(ctx)
	live := app.modelsSnapshot()
	if len(live.Public()) != 2 || !anchor.ConnectionOnly() {
		t.Fatalf("Codex live models not discovered: %+v", live.Public())
	}
	for _, configured := range live.Public() {
		model, _, err := live.Resolve(configured.Key)
		if err != nil || model.CodexCredentialPath != path || model.ResponsesRoute != "codex" || model.Provider != "openai-responses" || model.APIKey != "" {
			t.Fatalf("incorrect executable Codex model: %s %v", configured.ID, err)
		}
		if configured.ID == "hidden-codex" {
			t.Fatal("hidden Codex model entered conversation picker")
		}
		if configured.ID == "gpt-5.4" && !slices.Equal(configured.ReasoningOptions, []string{"low", "medium", "high", "xhigh"}) {
			t.Fatalf("live Codex reasoning options missing: %v", configured.ReasoningOptions)
		}
	}
	selected := live.Models[1]
	if err := app.selectDefaultModel(ctx, selected.Key); err != nil {
		t.Fatal(err)
	}
	login = startTestCodexLogin(t, app, fmt.Sprintf(`{"key":%q,"name":"Renamed Codex"}`, anchor.Key))
	if result := awaitTestCodexLogin(t, app, login.ID); result.Status != "connected" {
		t.Fatalf("reconnect failed: %+v", result)
	}
	app.refreshCodexModels(ctx)
	reloaded := app.modelsSnapshot()
	if reloaded.Default != selected.Key || len(reloaded.Public()) != 2 || reloaded.Models[0].ConnectionID != anchor.ConnectionID {
		t.Fatalf("reconnect changed default or connection: default=%q want=%q models=%+v", reloaded.Default, selected.Key, reloaded.Public())
	}
	if err := app.changeProviderSettings(ctx, http.MethodPut, providerSettingsInput{Key: anchor.Key, Name: "Final name", Provider: "catalog", ProviderID: "openai-codex", CredentialMode: "oauth"}); err != nil {
		t.Fatal(err)
	}
	fallback := addProviderTestFallback(t, app)
	if err := app.changeProviderSettings(ctx, http.MethodDelete, providerSettingsInput{Key: anchor.Key}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("disconnect retained account credential")
	}
	if models := app.modelsSnapshot(); len(models.Models) != 1 || models.Models[0].Key != fallback || models.Default != fallback {
		t.Fatal("disconnect retained Codex inventory or lost the fallback")
	}
}

func TestCodexCanceledLoginCannotConnectLater(t *testing.T) {
	ready := make(chan struct{})
	app := codexTestApp(t, ready)
	login := startTestCodexLogin(t, app, `{}`)
	w := httptest.NewRecorder()
	app.providerLoginStatus(w, httptest.NewRequest(http.MethodDelete, "/api/provider-auth/codex/"+login.ID, nil))
	close(ready)
	if result := awaitTestCodexLogin(t, app, login.ID); result.Status != "canceled" {
		t.Fatalf("cancel failed: %+v", result)
	}
	if _, exists, _ := modelcatalog.Read(app.configDir); exists {
		t.Fatal("canceled login created a connection")
	}
	w = httptest.NewRecorder()
	app.providerSettings(w, httptest.NewRequest(http.MethodPost, "/api/provider-config", strings.NewReader(`{"provider":"catalog","providerId":"openai-codex","credentialMode":"oauth"}`)))
	if w.Code != 400 {
		t.Fatal("created account connection without login")
	}
}

func requestProcessingTiersBody(t *testing.T, app *App, key string) string {
	t.Helper()
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet, "/api/model-processing-tiers?key="+key, nil)
	r = r.WithContext(network.WithOperation(network.WithConfigDir(r.Context(), app.configDir)))
	app.modelProcessingTiers(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("modelProcessingTiers(%q): status=%d body=%s", key, w.Code, w.Body.String())
	}
	return strings.TrimSpace(w.Body.String())
}

func TestCodexTierReadReusesDiscovery(t *testing.T) {
	ready := make(chan struct{})
	close(ready)
	app := codexTestApp(t, ready)
	login := startTestCodexLogin(t, app, `{}`)
	if result := awaitTestCodexLogin(t, app, login.ID); result.Status != "connected" {
		t.Fatalf("login failed: %+v", result)
	}
	app.ctx = t.Context()
	transport := http.DefaultTransport
	var requests atomic.Int32
	http.DefaultTransport = catalogTestTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host == "chatgpt.com" && r.URL.Path == "/backend-api/codex/models" {
			requests.Add(1)
			body := `{"models":[
				{"slug":"gpt-5.4","display_name":"GPT-5.4 Codex","visibility":"list","context_window":272000,"supported_reasoning_levels":[{"effort":"low"},{"effort":"medium"},{"effort":"high"},{"effort":"xhigh"}],"service_tiers":["priority"]},
				{"slug":"gpt-5.4-empty","display_name":"GPT-5.4 Empty","visibility":"list","service_tiers":[]},
				{"slug":"gpt-6-luna","display_name":"GPT-6 Luna","visibility":"list","context_window":1050000,"supported_reasoning_levels":["low","high","max"]},
				{"slug":"hidden-codex","visibility":"hide","service_tiers":["priority"]}
			]}`
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{"Content-Type": {"application/json"}}}, nil
		}
		return transport.RoundTrip(r)
	})
	t.Cleanup(func() { http.DefaultTransport = transport })

	app.refreshCodexModels(t.Context())
	if got := requests.Load(); got != 1 {
		t.Fatalf("refreshCodexModels made %d requests, want 1", got)
	}

	byID := map[string]modelInfo{}
	for _, model := range app.modelsSnapshot().Public() {
		byID[model.ID] = model
	}
	if len(byID) != 3 {
		t.Fatalf("expected 3 visible Codex models, got %+v", byID)
	}
	if !slices.Equal(byID["gpt-5.4"].ReasoningOptions, []string{"low", "medium", "high", "xhigh"}) {
		t.Fatalf("gpt-5.4 reasoning options = %v", byID["gpt-5.4"].ReasoningOptions)
	}
	if !slices.Equal(byID["gpt-5.4"].ProcessingTiers, []string{"standard", "fast"}) {
		t.Fatalf("gpt-5.4 public processing tiers = %v", byID["gpt-5.4"].ProcessingTiers)
	}
	if byID["gpt-5.4-empty"].ProcessingTiers != nil || byID["gpt-6-luna"].ProcessingTiers != nil {
		t.Fatalf("unexpected public tiers: empty=%v luna=%v", byID["gpt-5.4-empty"].ProcessingTiers, byID["gpt-6-luna"].ProcessingTiers)
	}

	// Subsequent processing-tier lookups for declared, declared-empty, and
	// omitted-tiers models all reuse the single discovery request.
	if got := requestProcessingTiersBody(t, app, byID["gpt-5.4"].Key); got != `{"processingTiers":["standard","fast"]}` {
		t.Fatalf("gpt-5.4 tiers = %s", got)
	}
	if got := requestProcessingTiersBody(t, app, byID["gpt-5.4-empty"].Key); got != `{"processingTiers":null}` {
		t.Fatalf("gpt-5.4-empty tiers = %s", got)
	}
	if got := requestProcessingTiersBody(t, app, byID["gpt-6-luna"].Key); got != `{"processingTiers":null}` {
		t.Fatalf("gpt-6-luna tiers = %s", got)
	}

	// Execution/selection validation reuses the same discovered tiers.
	resolvedFast, _, err := app.modelsSnapshot().ResolveEnabled(byID["gpt-5.4"].Key)
	if err != nil {
		t.Fatal(err)
	}
	resolvedFast = app.processingTierMetadata(t.Context(), resolvedFast)
	if err := provider.ApplyProcessingTier(&resolvedFast, "fast"); err != nil {
		t.Fatalf("ApplyProcessingTier(fast) on gpt-5.4 failed: %v", err)
	}
	resolvedEmpty, _, err := app.modelsSnapshot().ResolveEnabled(byID["gpt-5.4-empty"].Key)
	if err != nil {
		t.Fatal(err)
	}
	resolvedEmpty = app.processingTierMetadata(t.Context(), resolvedEmpty)
	if err := provider.ApplyProcessingTier(&resolvedEmpty, "fast"); err == nil {
		t.Fatal("ApplyProcessingTier(fast) accepted declared-empty Codex model")
	}

	if got := requests.Load(); got != 1 {
		t.Fatalf("discovery and tier lookups made %d Codex catalog requests, want 1", got)
	}
}

func TestCodexTierDiscoveryStaleResponseCannotOverwriteNewerState(t *testing.T) {
	ready := make(chan struct{})
	close(ready)
	app := codexTestApp(t, ready)
	login := startTestCodexLogin(t, app, `{}`)
	if result := awaitTestCodexLogin(t, app, login.ID); result.Status != "connected" {
		t.Fatalf("login failed: %+v", result)
	}
	app.ctx = t.Context()

	firstStarted := make(chan struct{})
	releaseFirst := make(chan struct{})
	var callNum atomic.Int32
	transport := http.DefaultTransport
	http.DefaultTransport = catalogTestTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host == "chatgpt.com" && r.URL.Path == "/backend-api/codex/models" {
			n := callNum.Add(1)
			if n == 1 {
				close(firstStarted)
				<-releaseFirst
				body := `{"models":[{"slug":"gpt-5.4","visibility":"list","service_tiers":["priority"]}]}`
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{"Content-Type": {"application/json"}}}, nil
			}
			body := `{"models":[{"slug":"gpt-5.4","visibility":"list","service_tiers":[]}]}`
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{"Content-Type": {"application/json"}}}, nil
		}
		return transport.RoundTrip(r)
	})
	t.Cleanup(func() { http.DefaultTransport = transport })

	doneFirst := make(chan struct{})
	go func() {
		defer close(doneFirst)
		app.refreshCodexModels(t.Context())
	}()
	<-firstStarted

	// Newer refresh completes while the earlier refresh is still blocked in flight.
	app.refreshCodexModels(t.Context())
	models := app.modelsSnapshot().Public()
	if len(models) != 1 || models[0].ID != "gpt-5.4" || models[0].ProcessingTiers != nil {
		t.Fatalf("newer discovery state mismatch: %+v", models)
	}
	key := models[0].Key
	if got := requestProcessingTiersBody(t, app, key); got != `{"processingTiers":null}` {
		t.Fatalf("newer tier lookup = %s, want null", got)
	}

	// Releasing the earlier refresh must not overwrite the newer empty declaration.
	close(releaseFirst)
	<-doneFirst
	if got := requestProcessingTiersBody(t, app, key); got != `{"processingTiers":null}` {
		t.Fatalf("stale discovery overwrote newer tiers: %s", got)
	}
	if after := app.modelsSnapshot().Public(); len(after) != 1 || after[0].ProcessingTiers != nil {
		t.Fatalf("stale discovery overwrote public models: %+v", after)
	}
	if got := callNum.Load(); got != 2 {
		t.Fatalf("expected 2 catalog requests total, got %d", got)
	}
}

func TestCodexTiersScopedByConnectionCredentialAndNetwork(t *testing.T) {
	makeCred := func(accountID, suffix string) codexauth.Credential {
		claims, _ := json.Marshal(map[string]any{
			"exp":                         time.Now().Add(time.Hour).Unix(),
			"https://api.openai.com/auth": map[string]string{"chatgpt_account_id": accountID},
		})
		return codexauth.Credential{
			AccessToken:  "header." + base64.RawURLEncoding.EncodeToString(claims) + "." + suffix,
			RefreshToken: "refresh-" + suffix,
			AccountID:    accountID,
			ExpiresAt:    time.Now().Add(time.Hour),
		}
	}

	t.Run("two_connections_isolated", func(t *testing.T) {
		var activeAccount atomic.Pointer[string]
		acctA, acctB := "acct-a", "acct-b"
		activeAccount.Store(&acctA)

		ready := make(chan struct{})
		close(ready)
		app := codexTestApp(t, ready)
		oauthServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/api/accounts/deviceauth/usercode":
				fmt.Fprint(w, `{"device_auth_id":"dev","user_code":"ABCD-EFGH","interval":"1"}`)
			case "/api/accounts/deviceauth/token":
				fmt.Fprint(w, `{"authorization_code":"code","code_verifier":"verifier"}`)
			case "/oauth/token":
				acct := *activeAccount.Load()
				cred := makeCred(acct, acct)
				_ = json.NewEncoder(w).Encode(map[string]any{"access_token": cred.AccessToken, "refresh_token": cred.RefreshToken, "expires_in": 3600})
			default:
				w.WriteHeader(404)
			}
		}))
		t.Cleanup(oauthServer.Close)
		app.codexAuthClient = &codexauth.Client{Issuer: oauthServer.URL, HTTP: oauthServer.Client()}

		loginA := startTestCodexLogin(t, app, `{"name":"Codex A"}`)
		if res := awaitTestCodexLogin(t, app, loginA.ID); res.Status != "connected" {
			t.Fatalf("login A failed: %+v", res)
		}
		activeAccount.Store(&acctB)
		loginB := startTestCodexLogin(t, app, `{"name":"Codex B"}`)
		if res := awaitTestCodexLogin(t, app, loginB.ID); res.Status != "connected" {
			t.Fatalf("login B failed: %+v", res)
		}
		app.ctx = t.Context()

		var requests atomic.Int32
		transport := http.DefaultTransport
		http.DefaultTransport = catalogTestTransport(func(r *http.Request) (*http.Response, error) {
			if r.URL.Host == "chatgpt.com" && r.URL.Path == "/backend-api/codex/models" {
				requests.Add(1)
				body := `{"models":[{"slug":"gpt-5.4","visibility":"list","service_tiers":[]}]}`
				if r.Header.Get("chatgpt-account-id") == "acct-a" {
					body = `{"models":[{"slug":"gpt-5.4","visibility":"list","service_tiers":["priority"]}]}`
				}
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{"Content-Type": {"application/json"}}}, nil
			}
			return transport.RoundTrip(r)
		})
		t.Cleanup(func() { http.DefaultTransport = transport })

		app.refreshCodexModels(t.Context())
		if got := requests.Load(); got != 2 {
			t.Fatalf("refreshCodexModels for 2 connections made %d requests, want 2", got)
		}

		keysByName := map[string]string{}
		for _, m := range app.modelsSnapshot().Public() {
			if m.ID == "gpt-5.4" {
				keysByName[m.Name] = m.Key
			}
		}
		if keysByName["Codex A"] == "" || keysByName["Codex B"] == "" {
			t.Fatalf("missing Codex models: %+v", keysByName)
		}
		if got := requestProcessingTiersBody(t, app, keysByName["Codex A"]); got != `{"processingTiers":["standard","fast"]}` {
			t.Fatalf("Codex A tiers = %s", got)
		}
		if got := requestProcessingTiersBody(t, app, keysByName["Codex B"]); got != `{"processingTiers":null}` {
			t.Fatalf("Codex B tiers = %s (leaked from Codex A?)", got)
		}
		if got := requests.Load(); got != 2 {
			t.Fatalf("subsequent lookups triggered extra requests: total=%d want 2", got)
		}
	})

	t.Run("credential_change_and_reconnect_invalidate_prior_tiers", func(t *testing.T) {
		ready := make(chan struct{})
		close(ready)
		app := codexTestApp(t, ready)
		login := startTestCodexLogin(t, app, `{"name":"My Codex"}`)
		if res := awaitTestCodexLogin(t, app, login.ID); res.Status != "connected" {
			t.Fatalf("login failed: %+v", res)
		}
		raw, _, err := modelcatalog.Read(app.configDir)
		if err != nil || len(raw.Models) != 1 {
			t.Fatalf("read config: %v", err)
		}
		anchor := raw.Models[0]
		credPath := codexauth.Path(app.configDir, anchor.ConnectionID)
		app.ctx = t.Context()

		var requests atomic.Int32
		transport := http.DefaultTransport
		http.DefaultTransport = catalogTestTransport(func(r *http.Request) (*http.Response, error) {
			if r.URL.Host == "chatgpt.com" && r.URL.Path == "/backend-api/codex/models" {
				requests.Add(1)
				body := `{"models":[{"slug":"gpt-5.4","visibility":"list","service_tiers":[]}]}`
				if r.Header.Get("chatgpt-account-id") == "account" {
					body = `{"models":[{"slug":"gpt-5.4","visibility":"list","service_tiers":["priority"]}]}`
				}
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{"Content-Type": {"application/json"}}}, nil
			}
			return transport.RoundTrip(r)
		})
		t.Cleanup(func() { http.DefaultTransport = transport })

		app.refreshCodexModels(t.Context())
		key := app.modelsSnapshot().Public()[0].Key
		if got := requestProcessingTiersBody(t, app, key); got != `{"processingTiers":["standard","fast"]}` {
			t.Fatalf("initial tiers = %s", got)
		}
		if got := requests.Load(); got != 1 {
			t.Fatalf("initial request count = %d, want 1", got)
		}

		// Replacing the credential on disk must not reuse the prior account's tiers.
		if err := codexauth.Save(t.Context(), credPath, makeCred("account-b", "new-acct")); err != nil {
			t.Fatal(err)
		}
		if got := requestProcessingTiersBody(t, app, key); got != `{"processingTiers":null}` {
			t.Fatalf("replaced credential leaked old tiers: %s", got)
		}
		if got := requests.Load(); got != 2 {
			t.Fatalf("credential replacement should re-query upstream once: got %d", got)
		}

		// Re-authenticating the same connection via OAuth (keeping the same name)
		// clears prior codexInventories immediately before background refresh.
		if err := codexauth.Save(t.Context(), credPath, makeCred("account", "orig")); err != nil {
			t.Fatal(err)
		}
		app.refreshCodexModels(t.Context())
		app.ctx = nil // Prevent automatic background refresh during reconnect assertion.
		reconnect := startTestCodexLogin(t, app, fmt.Sprintf(`{"key":%q,"name":"My Codex"}`, anchor.Key))
		if res := awaitTestCodexLogin(t, app, reconnect.ID); res.Status != "connected" {
			t.Fatalf("reconnect failed: %+v", res)
		}
		app.modelMu.RLock()
		remaining := len(app.codexInventories)
		app.modelMu.RUnlock()
		if remaining != 0 {
			t.Fatalf("reconnect retained %d prior Codex inventory entries", remaining)
		}
	})

	t.Run("network_profile_edit_invalidates_scope_and_drops_stale", func(t *testing.T) {
		ready := make(chan struct{})
		close(ready)
		app := codexTestApp(t, ready)
		profile := network.Profile{ID: "p1", Name: "Proxy 1", Protocol: "http", Server: "proxy-a.example", Port: 8080, Authentication: "none"}
		netBytes, _ := json.Marshal(network.Settings{Profiles: []network.Profile{profile}})
		if err := configstore.Write(app.configDir, configstore.Network, netBytes); err != nil {
			t.Fatal(err)
		}
		login := startTestCodexLogin(t, app, `{"name":"Proxied Codex","proxyId":"p1"}`)
		if res := awaitTestCodexLogin(t, app, login.ID); res.Status != "connected" {
			t.Fatalf("login failed: %+v", res)
		}

		var blockNextProxyA atomic.Bool
		staleStarted := make(chan struct{})
		releaseStale := make(chan struct{})
		var requests atomic.Int32
		transport := http.DefaultTransport
		http.DefaultTransport = catalogTestTransport(func(r *http.Request) (*http.Response, error) {
			if r.URL.Host == "chatgpt.com" && r.URL.Path == "/backend-api/codex/models" {
				requests.Add(1)
				policy, err := network.ConnectionPolicy(r.Context())
				if err != nil || policy.Profile == nil {
					t.Errorf("missing bound proxy policy: policy=%+v err=%v", policy, err)
				}
				server := ""
				if policy.Profile != nil {
					server = policy.Profile.Server
				}
				if server == "proxy-a.example" && blockNextProxyA.CompareAndSwap(true, false) {
					close(staleStarted)
					<-releaseStale
				}
				body := `{"models":[{"slug":"gpt-5.4","visibility":"list","service_tiers":[]}]}`
				switch server {
				case "proxy-a.example":
					body = `{"models":[{"slug":"gpt-5.4","visibility":"list","service_tiers":["priority"]}]}`
				case "proxy-c.example":
					body = `{"models":[{"slug":"gpt-5.4","visibility":"list","service_tiers":["flex"]}]}`
				}
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{"Content-Type": {"application/json"}}}, nil
			}
			return transport.RoundTrip(r)
		})
		t.Cleanup(func() { http.DefaultTransport = transport })

		app.refreshCodexModels(t.Context())
		key := app.modelsSnapshot().Public()[0].Key
		if got := requestProcessingTiersBody(t, app, key); got != `{"processingTiers":["standard","fast"]}` {
			t.Fatalf("proxy-a tiers = %s", got)
		}
		if got := requests.Load(); got != 1 {
			t.Fatalf("proxy-a request count = %d, want 1", got)
		}

		// Start a slow discovery over proxy-a, then edit p1 to proxy-b via HTTP API.
		blockNextProxyA.Store(true)
		staleDone := make(chan struct{})
		go func() {
			defer close(staleDone)
			app.refreshCodexModels(t.Context())
		}()
		<-staleStarted

		view := networkTestView(t, app)
		profile.Server = "proxy-b.example"
		updateBody, _ := json.Marshal(networkConfigInput{Config: network.Settings{Profiles: []network.Profile{profile}}, Revision: view.Revision})
		w := httptest.NewRecorder()
		app.networkConfigHTTP(w, httptest.NewRequest(http.MethodPut, "/api/network-config", bytes.NewReader(updateBody)))
		if w.Code != http.StatusOK {
			t.Fatalf("network update failed: %d %s", w.Code, w.Body.String())
		}

		// Releasing the in-flight proxy-a discovery must not repopulate proxy-a tiers.
		close(releaseStale)
		<-staleDone
		app.modelMu.RLock()
		invCount := len(app.codexInventories)
		app.modelMu.RUnlock()
		if invCount != 0 {
			t.Fatalf("stale proxy-a discovery repopulated %d entries after proxy edit", invCount)
		}

		// Refresh under proxy-b -> declared empty tiers, no extra lookup request.
		app.refreshCodexModels(t.Context())
		key = app.modelsSnapshot().Public()[0].Key
		beforeLookup := requests.Load()
		if got := requestProcessingTiersBody(t, app, key); got != `{"processingTiers":null}` {
			t.Fatalf("proxy-b tiers = %s", got)
		}
		if requests.Load() != beforeLookup {
			t.Fatalf("proxy-b lookup did not reuse discovery: before=%d after=%d", beforeLookup, requests.Load())
		}

		// Even an out-of-band network.json edit changes network.Fingerprint and
		// prevents reusing proxy-b's cached tiers under proxy-c.
		profile.Server = "proxy-c.example"
		netBytes, _ = json.Marshal(network.Settings{Profiles: []network.Profile{profile}})
		if err := configstore.Write(app.configDir, configstore.Network, netBytes); err != nil {
			t.Fatal(err)
		}
		if got := requestProcessingTiersBody(t, app, key); got != `{"processingTiers":["standard","flex"]}` {
			t.Fatalf("proxy-c tiers = %s, want flex", got)
		}
	})
}

func TestProcessingTierFallbackForFailedCodexAndOpenRouterAndUnknown(t *testing.T) {
	t.Run("failed_codex_discovery_falls_back_on_absence", func(t *testing.T) {
		ready := make(chan struct{})
		close(ready)
		app := codexTestApp(t, ready)
		login := startTestCodexLogin(t, app, `{}`)
		if res := awaitTestCodexLogin(t, app, login.ID); res.Status != "connected" {
			t.Fatalf("login failed: %+v", res)
		}
		app.refreshCodexModels(t.Context())
		var pinnedKey string
		for _, m := range app.modelsSnapshot().Public() {
			if m.ID == "gpt-5.4" {
				pinnedKey = m.Key
			}
		}
		if pinnedKey == "" {
			t.Fatal("missing gpt-5.4")
		}
		if err := app.selectDefaultModel(t.Context(), pinnedKey); err != nil {
			t.Fatal(err)
		}
		// Simulate fresh startup with the pinned Codex default before any live discovery succeeds.
		app.modelMu.Lock()
		app.codexInventories = nil
		app.rebuildModelsLocked()
		app.modelMu.Unlock()
		app.ctx = t.Context()

		var failUpstream atomic.Bool
		failUpstream.Store(true)
		var requests atomic.Int32
		transport := http.DefaultTransport
		http.DefaultTransport = catalogTestTransport(func(r *http.Request) (*http.Response, error) {
			if r.URL.Host == "chatgpt.com" && r.URL.Path == "/backend-api/codex/models" {
				requests.Add(1)
				if failUpstream.Load() {
					return &http.Response{StatusCode: http.StatusInternalServerError, Body: io.NopCloser(strings.NewReader(`{"error":"down"}`)), Header: http.Header{"Content-Type": {"application/json"}}}, nil
				}
				body := `{"models":[{"slug":"gpt-5.4","visibility":"list","service_tiers":["priority"]}]}`
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{"Content-Type": {"application/json"}}}, nil
			}
			return transport.RoundTrip(r)
		})
		t.Cleanup(func() { http.DefaultTransport = transport })

		app.refreshCodexModels(t.Context())
		app.modelMu.RLock()
		hasInv := len(app.codexInventories) > 0
		app.modelMu.RUnlock()
		if hasInv {
			t.Fatal("failed Codex discovery populated codexInventories")
		}

		// Upstream recovers: absence triggers standalone fallback and caches the result.
		failUpstream.Store(false)
		if got := requestProcessingTiersBody(t, app, pinnedKey); got != `{"processingTiers":["standard","fast"]}` {
			t.Fatalf("fallback after failed discovery = %s", got)
		}
		if got := requestProcessingTiersBody(t, app, pinnedKey); got != `{"processingTiers":["standard","fast"]}` {
			t.Fatalf("cached fallback read = %s", got)
		}
		if got := requests.Load(); got != 2 {
			t.Fatalf("expected 1 failed discovery + 1 cached fallback request, got %d", got)
		}
	})

	t.Run("openrouter_and_unknown_remain_intact", func(t *testing.T) {
		dir := t.TempDir()
		if err := os.Chmod(dir, 0700); err != nil {
			t.Fatal(err)
		}
		catalog := modelCatalog{Models: []configuredModel{
			{
				Key:          "or-astra",
				ConnectionID: "or-conn",
				Provider:     "openai-chat",
				ProviderID:   "openrouter",
				ID:           "openai/gpt-6-astra",
				BaseURL:      "https://openrouter.ai/api/v1",
				APIKey:       "or-token",
			},
			{
				Key:            "custom-local",
				ConnectionID:   "custom-conn",
				Provider:       "openai-chat",
				ProviderID:     "custom",
				ID:             "my-model",
				BaseURL:        "https://custom.example/v1",
				APIKey:         "custom-token",
				Authentication: "bearer",
				ResponsesRoute: modelcfg.ResponsesRouteUnknown,
			},
		}}
		app := &App{configDir: dir, ctx: t.Context(), models: catalog, baseModels: catalog}

		var orRequests atomic.Int32
		transport := http.DefaultTransport
		http.DefaultTransport = catalogTestTransport(func(r *http.Request) (*http.Response, error) {
			if r.URL.Host == "openrouter.ai" && r.URL.Path == "/api/v1/models/openai/gpt-6-astra/endpoints" {
				orRequests.Add(1)
				body := `{"data":{"endpoints":[{"tag":"openai/ultrafast","service_tier":"ultrafast"}]}}`
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{"Content-Type": {"application/json"}}}, nil
			}
			return transport.RoundTrip(r)
		})
		t.Cleanup(func() { http.DefaultTransport = transport })

		if got := requestProcessingTiersBody(t, app, "or-astra"); got != `{"processingTiers":["standard","ultrafast"]}` {
			t.Fatalf("OpenRouter tiers = %s", got)
		}
		if got := requestProcessingTiersBody(t, app, "or-astra"); got != `{"processingTiers":["standard","ultrafast"]}` {
			t.Fatalf("OpenRouter cached tiers = %s", got)
		}
		if got := orRequests.Load(); got != 1 {
			t.Fatalf("OpenRouter requests = %d, want 1", got)
		}
		if got := requestProcessingTiersBody(t, app, "custom-local"); got != `{"processingTiers":null}` {
			t.Fatalf("custom model tiers = %s", got)
		}
		if got := orRequests.Load(); got != 1 {
			t.Fatalf("custom lookup unexpectedly hit upstream: %d", got)
		}
	})
}
