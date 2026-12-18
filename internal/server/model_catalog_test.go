package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/klauspost/compress/zstd"
	"vista/internal/configstore"
	"vista/internal/modelcatalog"
	"vista/internal/network"
	"vista/internal/provider"
)

type catalogTestTransportFunc func(*http.Request) (*http.Response, error)

func (f catalogTestTransportFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func catalogTestTransport(f func(*http.Request) (*http.Response, error)) http.RoundTripper {
	return network.Transport{Base: catalogTestTransportFunc(f)}
}

const updatedModelsDevSource = `{"openai":{"id":"openai","models":{
 "vista-models-dev-model":{"id":"vista-models-dev-model","name":"models.dev model","reasoning":true,"reasoning_options":[{"type":"effort","values":["low","high","max"]}],"tool_call":true,"limit":{"context":200000,"output":32000},"modalities":{"input":["text","image"],"output":["text"]}},
 "gpt-6-luna":{"id":"gpt-6-luna","name":"Updated Luna","reasoning":true,"reasoning_options":[{"type":"effort","values":["low","max"]}],"tool_call":true,"limit":{"context":2000000,"output":128000},"modalities":{"input":["text","image"],"output":["text"]}},
 "vista-new-model":{"id":"vista-new-model","name":"New Model","reasoning":false,"tool_call":true,"limit":{"context":100000,"output":8192},"modalities":{"input":["text"],"output":["text"]}}
}}}`

func catalogTestClient(modelsDev string) *http.Client {
	return &http.Client{Transport: catalogTestTransport(func(r *http.Request) (*http.Response, error) {
		if r.Header.Get("Authorization") != "" {
			return nil, fmt.Errorf("catalog fetch included a credential")
		}
		if r.URL.Host == "openrouter.ai" {
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"data":[]}`)), Header: make(http.Header)}, nil
		}
		if r.URL.Host == "models.dev" || r.URL.Host == "models.opencode.ai" {
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(modelsDev)), Header: make(http.Header)}, nil
		}
		if r.URL.Host == "catalog.stencil.so" {
			encoder, err := zstd.NewWriter(nil)
			if err != nil {
				return nil, err
			}
			defer encoder.Close()
			return &http.Response{StatusCode: 200, Body: io.NopCloser(bytes.NewReader(encoder.EncodeAll([]byte(modelsDev), nil))), Header: make(http.Header)}, nil
		}
		return &http.Response{StatusCode: 404, Body: io.NopCloser(strings.NewReader("unexpected host")), Header: make(http.Header)}, nil
	})}
}

func catalogUpdateTestApp(t *testing.T) *App {
	t.Helper()
	app := directoryTestApp(t)
	raw := []byte(`{"default":"saved","models":[{"key":"saved","connectionId":"openai-connection","name":"My OpenAI","provider":"catalog","providerId":"openai","id":"gpt-6-luna","apiKey":"private-model-credential"}]}`)
	if err := configstore.Write(app.configDir, configstore.Models, raw); err != nil {
		t.Fatal(err)
	}
	resolved, err := modelcatalog.Load(app.configDir)
	if err != nil {
		t.Fatal(err)
	}
	app.baseModels, app.models = resolved, resolved
	app.modelCatalogClient = catalogTestClient(updatedModelsDevSource)
	original := provider.CurrentModelCatalog()
	t.Cleanup(original.Activate)
	return app
}

func TestFirstCatalogDownloadRestoresSavedModel(t *testing.T) {
	app := directoryTestApp(t)
	original := provider.CurrentModelCatalog()
	t.Cleanup(original.Activate)
	if err := provider.LoadModelCatalog(app.configDir); err != nil {
		t.Fatal(err)
	}
	// Older saved pins have no connection ID, but must still load before there
	// is metadata to resolve their model and route.
	raw := []byte(`{"default":"saved","models":[{"key":"saved","provider":"catalog","providerId":"openai","id":"gpt-6-luna","apiKey":"fixture"}]}`)
	if err := configstore.Write(app.configDir, configstore.Models, raw); err != nil {
		t.Fatal(err)
	}
	resolved, err := modelcatalog.Load(app.configDir)
	if err != nil || resolved.Default != "saved" || !resolved.DefaultMissing() {
		t.Fatalf("empty catalog could not retain the saved model: %+v (%v)", resolved, err)
	}
	app.baseModels, app.models = resolved, resolved
	app.modelCatalogClient = &http.Client{Transport: catalogTestTransport(func(*http.Request) (*http.Response, error) {
		return nil, fmt.Errorf("offline test")
	})}
	if changed, err := app.checkModelCatalog(context.Background(), true); changed || err == nil {
		t.Fatalf("offline first check: changed=%v err=%v", changed, err)
	}
	if info := app.modelCatalogInfo(); info.ModelCatalogInfo != (provider.ModelCatalogInfo{}) || info.CheckError == "" {
		t.Fatalf("failed first check should leave an empty catalog: %+v", info)
	}
	if _, err := os.Stat(provider.ModelCatalogPath(app.configDir)); !os.IsNotExist(err) {
		t.Fatalf("failed first check created a catalog: %v", err)
	}
	app.modelCatalogClient = catalogTestClient(updatedModelsDevSource)
	if changed, err := app.checkModelCatalog(context.Background(), false); !changed || err != nil {
		t.Fatalf("first successful download: changed=%v err=%v", changed, err)
	}
	if info := app.modelCatalogInfo(); info.ModelCount != 3 || info.Revision == "" || info.UpdatedAt == "" || info.CheckError != "" {
		t.Fatalf("first successful download did not install models.dev: %+v", info)
	}
	if current := app.modelsSnapshot(); current.Default != "saved" || current.DefaultMissing() {
		t.Fatalf("download did not restore the saved choice: %+v", current)
	}
}

func TestModelCatalogAPIUpdatesLiveModelsAndPersistsWithoutChangingConnections(t *testing.T) {
	app := catalogUpdateTestApp(t)
	modelsDev := strings.Replace(updatedModelsDevSource, `"low","max"`, `"low","max","persistent"`, 1)
	app.modelCatalogClient = catalogTestClient(modelsDev)
	before := map[string][]byte{}
	for _, name := range []string{configstore.Filename, configstore.KeyFilename} {
		data, err := os.ReadFile(filepath.Join(app.configDir, name))
		if err != nil {
			t.Fatal(err)
		}
		before[name] = data
	}
	response := httptest.NewRecorder()
	app.modelCatalogHandler(response, httptest.NewRequest(http.MethodPost, "/api/model-catalog", nil))
	var result struct {
		modelCatalogInfo
		Changed bool `json:"changed"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil || response.Code != 200 || !result.Changed || result.ModelCount != 3 || result.UpdatedAt == "" || result.Revision == "" || result.CheckError != "" {
		t.Fatalf("update result: %d %s (%v)", response.Code, response.Body, err)
	}
	models := app.modelsSnapshot().Public()
	if len(models) != 3 {
		t.Fatalf("new built-in model missing after update: %+v", models)
	}
	for _, model := range models {
		if model.Key == "saved" && (model.ModelName != "Updated Luna" || model.Context != 2000000 || strings.Join(model.ReasoningOptions, ",") != "low,max") {
			t.Fatalf("existing connection retained stale metadata: %+v", model)
		}
	}
	for name, original := range before {
		after, err := os.ReadFile(filepath.Join(app.configDir, name))
		if err != nil || !bytes.Equal(original, after) {
			t.Fatal("catalog update rewrote model connections")
		}
	}
	cache, err := os.ReadFile(provider.ModelCatalogPath(app.configDir))
	if err != nil || strings.Contains(string(cache), "private-model-credential") {
		t.Fatalf("invalid persisted metadata: %v", err)
	}
	response = httptest.NewRecorder()
	app.modelCatalogHandler(response, httptest.NewRequest(http.MethodGet, "/api/model-catalog", nil))
	if response.Code != 200 || !strings.Contains(response.Body.String(), result.Revision) || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("catalog status: %d %s", response.Code, response.Body)
	}
	response = httptest.NewRecorder()
	app.modelCatalogHandler(response, httptest.NewRequest(http.MethodPost, "/api/model-catalog", nil))
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"changed":false`) {
		t.Fatalf("unchanged update: %d %s", response.Code, response.Body)
	}
	app.modelCatalogClient = catalogTestClient(strings.Replace(modelsDev, `"context":200000`, `"context":300000`, 1))
	response = httptest.NewRecorder()
	app.modelCatalogHandler(response, httptest.NewRequest(http.MethodPost, "/api/model-catalog", nil))
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"changed":true`) || provider.CurrentModelCatalog().Info().Revision == result.Revision {
		t.Fatalf("models.dev update: %d %s", response.Code, response.Body)
	}
	for _, model := range app.modelsSnapshot().Public() {
		if model.ID == "vista-models-dev-model" && model.Context != 300000 {
			t.Fatalf("models.dev update left stale model metadata: %+v", model)
		}
	}
}

func TestModelCatalogRetiresModelWithoutRetiringConnection(t *testing.T) {
	for _, tc := range []struct{ provider, retired string }{
		{"openrouter", "ai21/jamba-large-1.7"},
		{"openai", "gpt-6-luna"},
	} {
		t.Run(tc.provider, func(t *testing.T) {
			app := catalogUpdateTestApp(t)
			original := provider.CurrentModelCatalog()
			metadata := strings.ReplaceAll(updatedModelsDevSource, `"openai"`, `"`+tc.provider+`"`)
			metadata = strings.ReplaceAll(metadata, "gpt-6-luna", tc.retired)
			initial, err := provider.FetchModelCatalog(context.Background(), catalogTestClient(metadata))
			if err != nil {
				t.Fatal(err)
			}
			initial.Activate()
			raw := []byte(fmt.Sprintf(`{"default":"saved","models":[{"key":"saved","connectionId":"saved-connection","provider":"catalog","providerId":%q,"id":%q,"apiKey":"retained-test-key"}]}`, tc.provider, tc.retired))
			if err := configstore.Write(app.configDir, configstore.Models, raw); err != nil {
				t.Fatal(err)
			}
			app.modelCatalogClient = catalogTestClient(strings.ReplaceAll(metadata, tc.retired, "replacement"))
			response := httptest.NewRecorder()
			app.modelCatalogHandler(response, httptest.NewRequest(http.MethodPost, "/api/model-catalog", nil))
			if response.Code != 200 {
				t.Fatalf("valid directory update rejected: %d %s", response.Code, response.Body)
			}
			original.Activate()
			if err := provider.LoadModelCatalog(app.configDir); err != nil {
				t.Fatal(err)
			}
			reloaded, err := modelcatalog.Load(app.configDir)
			if err != nil {
				t.Fatal(err)
			}
			for _, catalog := range []modelCatalog{app.modelsSnapshot(), reloaded} {
				if _, _, err := catalog.ResolveEnabled("saved"); err == nil || catalog.Default != "saved" {
					t.Fatal("retired choice remained executable or was silently changed")
				}
				found := false
				for _, row := range catalog.Public() {
					if row.ID == tc.retired {
						t.Fatal("retired choice is still in the picker")
					}
					if row.ID == "vista-new-model" && row.ConnectionID == "saved-connection" {
						model, _, err := catalog.ResolveEnabled(row.Key)
						found = err == nil && model.APIKey == "retained-test-key"
					}
				}
				if !found {
					t.Fatal("remaining model lost its saved connection")
				}
			}
			if err := app.changeProviderSettings(context.Background(), http.MethodPut, providerSettingsInput{Key: "saved", Name: "Renamed", Provider: "catalog", ProviderID: tc.provider}); err != nil {
				t.Fatalf("old connection is no longer editable: %v", err)
			}
			if err := app.changeProviderSettings(context.Background(), http.MethodPost, providerSettingsInput{Provider: "catalog", ProviderID: "anthropic", APIKey: "separate-test-key"}); err != nil {
				t.Fatalf("could not save a provider absent from the current inventory: %v", err)
			}
			saved, _, err := modelcatalog.Read(app.configDir)
			if err != nil || saved.Default != "saved" || len(saved.Models) != 2 || saved.Models[0].ConnectionID != "saved-connection" || saved.Models[0].Name != "Renamed" || saved.Models[0].APIKey != "retained-test-key" || !saved.Models[1].ConnectionOnly() {
				t.Fatalf("retained connection, retired selection or empty-inventory account was lost: %v", err)
			}
		})
	}
}

func TestModelCatalogFailurePreservesActiveDirectoryAndCache(t *testing.T) {
	for _, failure := range []string{"download", "compression", "empty-metadata", "invalid-metadata", "save"} {
		t.Run(failure, func(t *testing.T) {
			app := catalogUpdateTestApp(t)
			original := provider.CurrentModelCatalog()
			if err := original.Save(app.configDir); err != nil {
				t.Fatal(err)
			}
			before, _ := os.ReadFile(provider.ModelCatalogPath(app.configDir))
			switch failure {
			case "download":
				app.modelCatalogClient = &http.Client{Transport: catalogTestTransport(func(*http.Request) (*http.Response, error) {
					return &http.Response{StatusCode: 503, Body: io.NopCloser(strings.NewReader("offline"))}, nil
				})}
			case "invalid-metadata":
				app.modelCatalogClient = catalogTestClient(`{"openai":`)
			case "empty-metadata":
				app.modelCatalogClient = catalogTestClient(`{}`)
			case "compression":
				app.modelCatalogClient = &http.Client{Transport: catalogTestTransport(func(r *http.Request) (*http.Response, error) {
					if r.URL.Host == "openrouter.ai" {
						return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"data":[]}`)), Header: make(http.Header)}, nil
					}
					return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader("bad response"))}, nil
				})}
			case "save":
				if err := os.Remove(provider.ModelCatalogPath(app.configDir)); err != nil {
					t.Fatal(err)
				}
				if err := os.Mkdir(provider.ModelCatalogPath(app.configDir), 0700); err != nil {
					t.Fatal(err)
				}
			}
			response := httptest.NewRecorder()
			app.modelCatalogHandler(response, httptest.NewRequest(http.MethodPost, "/api/model-catalog", nil))
			if response.Code < 400 || provider.CurrentModelCatalog() != original || app.modelRevision != 0 {
				t.Fatalf("failed update was published: %d %s", response.Code, response.Body)
			}
			if strings.Contains(response.Body.String(), "private-model-credential") {
				t.Fatal("update error exposed a credential")
			}
			if failure != "save" {
				after, _ := os.ReadFile(provider.ModelCatalogPath(app.configDir))
				if string(after) != string(before) {
					t.Fatal("failed update replaced the saved catalog")
				}
			}
		})
	}
}

func TestModelCatalogConcurrentUpdateAndCancellation(t *testing.T) {
	app := catalogUpdateTestApp(t)
	entered := make(chan struct{})
	var enter sync.Once
	app.modelCatalogClient = &http.Client{Transport: catalogTestTransport(func(r *http.Request) (*http.Response, error) {
		enter.Do(func() { close(entered) })
		<-r.Context().Done()
		return nil, r.Context().Err()
	})}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	first := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		app.modelCatalogHandler(first, httptest.NewRequest(http.MethodPost, "/api/model-catalog", nil).WithContext(ctx))
	}()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("update did not start")
	}
	second := httptest.NewRecorder()
	app.modelCatalogHandler(second, httptest.NewRequest(http.MethodPost, "/api/model-catalog", nil))
	if second.Code != 409 {
		t.Fatalf("overlapping update accepted: %d", second.Code)
	}
	status := httptest.NewRecorder()
	app.modelCatalogHandler(status, httptest.NewRequest(http.MethodGet, "/api/model-catalog", nil))
	if status.Code != 200 || len(app.modelsSnapshot().Models) == 0 {
		t.Fatal("download blocked catalog reads")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("update ignored cancellation")
	}
	if app.modelRevision != 0 {
		t.Fatal("cancelled download was installed")
	}
}

func TestModelsDevZenDiscoverySelectionAndRestart(t *testing.T) {
	const freeID = "deepseek-v4.1-flash-free"
	const anchor = "deepseek-v4-flash"
	original := provider.CurrentModelCatalog()
	t.Cleanup(original.Activate)
	transport := http.DefaultTransport
	http.DefaultTransport = catalogTestTransport(func(r *http.Request) (*http.Response, error) {
		ids := []map[string]string{{"id": anchor}}
		if !strings.Contains(r.URL.Path, "/go/") {
			ids = append(ids, map[string]string{"id": freeID})
		}
		data, _ := json.Marshal(map[string]any{"data": ids})
		return &http.Response{StatusCode: 200, Body: io.NopCloser(bytes.NewReader(data)), Header: make(http.Header)}, nil
	})
	t.Cleanup(func() { http.DefaultTransport = transport })
	app := directoryTestApp(t)
	raw := modelCatalog{Default: "zen", Models: []configuredModel{
		{Key: "zen", ConnectionID: "zen", Provider: "catalog", ProviderID: "opencode", ID: anchor, APIKey: "fixture-key"},
		{Key: "go", ConnectionID: "go", Provider: "catalog", ProviderID: "opencode-go", ID: anchor, APIKey: "fixture-key"},
	}}
	write := func(catalog modelCatalog) {
		t.Helper()
		data, _ := json.Marshal(catalog)
		if err := configstore.Write(app.configDir, configstore.Models, data); err != nil {
			t.Fatal(err)
		}
	}
	write(raw)
	base, err := modelcatalog.Load(app.configDir)
	if err != nil {
		t.Fatal(err)
	}
	app.models, app.baseModels = base, base
	modelsDevSource := fmt.Sprintf(`{
		"opencode":{"id":"opencode","models":{
			%q:{"id":%q,"name":"Anchor","tool_call":true,"limit":{"context":1000000,"output":128000},"modalities":{"input":["text"],"output":["text"]}},
			%q:{"id":%q,"name":"models.dev model","reasoning":true,"reasoning_options":[{"type":"effort","values":["low","high","max"]}],"tool_call":true,"limit":{"context":200000,"output":32000},"modalities":{"input":["text","image"],"output":["text"]}}
		}},
		"opencode-go":{"id":"opencode-go","models":{
			%q:{"id":%q,"name":"Anchor","tool_call":true,"limit":{"context":1000000,"output":128000},"modalities":{"input":["text"],"output":["text"]}}
		}}
	}`, anchor, anchor, freeID, freeID, anchor, anchor)
	app.modelCatalogClient = catalogTestClient(modelsDevSource)
	response := httptest.NewRecorder()
	app.modelCatalogHandler(response, httptest.NewRequest(http.MethodPost, "/api/model-catalog", nil))
	if response.Code != http.StatusOK {
		t.Fatalf("Zen catalog update: %d %s", response.Code, response.Body)
	}
	var selected string
	for _, model := range app.modelsSnapshot().Public() {
		if model.ID != freeID {
			continue
		}
		if model.ProviderID != "opencode" || model.Context != 200000 || model.Provider != "openai-chat" || strings.Join(model.ReasoningOptions, ",") != "low,high,max" {
			t.Fatalf("Free model acquired the wrong account, route or metadata: %+v", model)
		}
		selected = model.Key
	}
	if selected == "" {
		t.Fatal("models.dev model was not discovered without reconnecting Zen")
	}
	saved, err := modelcatalog.SelectDefault(raw, app.modelsSnapshot(), selected)
	if err != nil {
		t.Fatal(err)
	}
	write(saved)
	original.Activate()
	if err := provider.LoadModelCatalog(app.configDir); err != nil {
		t.Fatal(err)
	}
	reloaded, err := modelcatalog.Load(app.configDir)
	if err != nil {
		t.Fatal(err)
	}
	request, _, err := reloaded.Resolve("")
	if err != nil || request.ID != freeID || request.Provider != "openai-chat" || request.OutputLimit != 32000 {
		t.Fatalf("saved models.dev selection cannot run after restart: id=%s provider=%s output=%d error=%v", request.ID, request.Provider, request.OutputLimit, err)
	}
	_, err = modelcatalog.ChangeConnection(context.Background(), modelCatalog{}, false, http.MethodPost,
		modelcatalog.ConnectionInput{Provider: "catalog", ProviderID: "opencode", APIKey: "new-fixture-key", IDs: []string{freeID}})
	if err != nil {
		t.Fatalf("a new Zen connection cannot select a models.dev model: %v", err)
	}
}
