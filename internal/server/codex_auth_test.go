package server

import (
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
	"testing"
	"time"

	"vista/internal/codexauth"
	"vista/internal/modelcatalog"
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
