package provider

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/klauspost/compress/zstd"
	modelcfg "vista/internal/model"
)

const modelsDevTestSource = `{
 "opencode":{"id":"opencode","models":{
  "deepseek-v4.1-flash-free":{"id":"deepseek-v4.1-flash-free","name":"DeepSeek V4.1 Flash Free","limit":{"context":200000,"output":32000},"modalities":{"input":["text","image"],"output":["text"]},"reasoning":true,"reasoning_options":[{"type":"effort","values":["low","high","max"]}],"tool_call":true,"provider":{"api":"https://untrusted.example/v1"}},
  "gpt-6.1-sol":{"id":"gpt-6.1-sol","name":"New Sol name","limit":{"context":1050000,"output":128000},"modalities":{"input":["text","image"],"output":["text"]},"reasoning":true,"reasoning_options":[{"type":"effort","values":["low","high"]}],"tool_call":true,"provider":{"npm":"@ai-sdk/openai"}},
  "big-pickle":{"id":"big-pickle","name":"Big Pickle","limit":{"context":200000,"output":32000},"modalities":{"input":["text"],"output":["text"]},"reasoning":true,"reasoning_options":[],"tool_call":true},
  "minimax-m2.5-free":{"id":"minimax-m2.5-free","name":"MiniMax-M2.5 Free","limit":{"context":204800,"output":131072},"modalities":{"input":["text"],"output":["text"]},"reasoning":true,"reasoning_options":[],"tool_call":true,"provider":{"npm":"@ai-sdk/anthropic"}},
  "picture":{"id":"picture","name":"Picture","modalities":{"input":["text"],"output":["image"]},"tool_call":false}
 }},
 "opencode-go":{"id":"opencode-go","models":{
  "deepseek-v4.1-flash-free":{"id":"deepseek-v4.1-flash-free","name":"Separate Go variant","limit":{"context":100000,"output":16000},"modalities":{"input":["text"],"output":["text"]},"reasoning":false,"tool_call":true}
 }}
}`

func modelsDevDownloadClient(t *testing.T, modelsDevSource string) *http.Client {
	t.Helper()
	encoder, err := zstd.NewWriter(nil)
	if err != nil {
		t.Fatal(err)
	}
	compressed := encoder.EncodeAll([]byte(modelsDevSource), nil)
	encoder.Close()
	return &http.Client{Transport: catalogTestTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.String() == openRouterImageModelsURL || r.URL.String() == openRouterVideoModelsURL {
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"data":[]}`)), Header: make(http.Header)}, nil
		}
		if r.URL.String() != modelsDevCatalogURL && r.URL.String() != openCodeModelsCatalogURL && r.URL.String() != stencilCatalogURL || r.Header.Get("Authorization") != "" {
			t.Errorf("incorrect models.dev endpoint or unexpected credential: %s", r.URL)
		}
		body := []byte(modelsDevSource)
		if r.URL.Host == "catalog.stencil.so" {
			body = compressed
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(bytes.NewReader(body)), Header: make(http.Header)}, nil
	})}
}

func TestModelsDevCatalogAcceptsMoreThan256Providers(t *testing.T) {
	const providerCount = 328
	var source map[string]any
	if err := json.Unmarshal([]byte(modelsDevTestSource), &source); err != nil {
		t.Fatal(err)
	}
	models := source["opencode"].(map[string]any)["models"]
	source = map[string]any{}
	for i := range providerCount {
		id := fmt.Sprintf("provider-%03d", i)
		source[id] = map[string]any{"id": id, "models": models}
	}
	data, err := json.Marshal(source)
	if err != nil {
		t.Fatal(err)
	}
	original := CurrentModelCatalog()
	t.Cleanup(original.Activate)
	next, err := FetchModelCatalog(context.Background(), modelsDevDownloadClient(t, string(data)))
	if err != nil {
		t.Fatal(err)
	}
	if CurrentModelCatalog() != original || len(next.data.Providers) != providerCount || next.data.ModelCount != 4*providerCount {
		t.Fatalf("large models.dev catalog lost providers/models or changed active metadata: %+v", next.Info())
	}
	dir := t.TempDir()
	if err := next.Save(dir); err != nil {
		t.Fatal(err)
	}
	if err := LoadModelCatalog(dir); err != nil {
		t.Fatal(err)
	}
	if CurrentModelCatalog().Info() != next.Info() {
		t.Fatal("large models.dev catalog did not survive save/reload")
	}
	for i := range providerCount {
		id := fmt.Sprintf("provider-%03d", i)
		row, ok := CatalogModelMetadata(id, "gpt-6.1-sol")
		if !ok || row.Name != "New Sol name" || row.ContextWindow != 1050000 {
			t.Fatalf("lost models.dev metadata after reload: %s %+v", id, row)
		}
	}
}

func TestModelCatalogUsesExplicitModelsDevControlsAndRoutes(t *testing.T) {
	original := CurrentModelCatalog()
	t.Cleanup(original.Activate)
	next, err := FetchModelCatalog(context.Background(), modelsDevDownloadClient(t, modelsDevTestSource))
	if err != nil {
		t.Fatal(err)
	}
	if CurrentModelCatalog() != original || next.Info().Revision == "" {
		t.Fatal("staged catalog changed the current catalog or omitted the revision")
	}
	next.Activate()
	free, ok := CatalogModelMetadata("opencode", "deepseek-v4.1-flash-free")
	if !ok || free.Name != "DeepSeek V4.1 Flash Free" || free.ContextWindow != 200000 || free.MaxTokens != 32000 || !slices.Equal(free.Input, []string{"text", "image"}) {
		t.Fatalf("exact Free metadata missing: %+v", free)
	}
	if got := ModelReasoningOptionsFor("opencode", "deepseek-v4.1-flash-free"); !slices.Equal(got, []string{"low", "high", "max"}) {
		t.Fatalf("Free reasoning options: %v", got)
	}
	route, err := ResolveCatalogModel("opencode", "deepseek-v4.1-flash-free")
	if err != nil || route.Protocol != "openai-chat" || route.BaseURL != "https://opencode.ai/zen/v1" {
		t.Fatalf("new model did not use Vista's route: %+v, %v", route, err)
	}
	request := modelcfg.Model{Provider: route.Protocol, ProviderID: "opencode", ID: "deepseek-v4.1-flash-free"}
	if err := ApplyReasoningEffort(&request, "max"); err != nil || request.ReasoningEffort != "max" {
		t.Fatalf("new model effort cannot be encoded: %+v, %v", request, err)
	}
	goFree, _ := CatalogModelMetadata("opencode-go", "deepseek-v4.1-flash-free")
	if goFree.ContextWindow != 100000 || goFree.Reasoning || len(goFree.Input) != 1 {
		t.Fatalf("provider metadata crossed boundaries: %+v", goFree)
	}
	if sol, err := ResolveCatalogModel("opencode", "gpt-6.1-sol"); err != nil || sol.Protocol != "openai-responses" {
		t.Fatalf("models.dev npm discriminator lost for gpt-6.1-sol: %+v, err=%v", sol, err)
	}
	if mm, err := ResolveCatalogModel("opencode", "minimax-m2.5-free"); err != nil || mm.Protocol != "anthropic" {
		t.Fatalf("models.dev npm discriminator lost for minimax-m2.5-free: %+v, err=%v", mm, err)
	}
	if got := ModelReasoningOptionsFor("opencode", "gpt-6.1-sol"); !slices.Equal(got, []string{"low", "high"}) {
		t.Fatalf("explicit models.dev efforts mismatch: %v", got)
	}
	if got := ModelReasoningOptionsFor("opencode", "big-pickle"); len(got) != 0 {
		t.Fatalf("empty reasoning controls exposed values: %v", got)
	}
	if got := ModelDisplayNameFor("opencode", "gpt-6.1-sol"); got != "New Sol name" {
		t.Fatalf("models.dev display name mismatch: %q", got)
	}
	if slices.Contains(next.TextModelIDs("opencode"), "picture") {
		t.Fatal("image-only model entered the text picker")
	}
	free.ReasoningOptions[0].Values[0] = "mutated"
	if again, _ := CatalogModelMetadata("opencode", "deepseek-v4.1-flash-free"); again.ReasoningOptions[0].Values[0] != "low" {
		t.Fatal("metadata shared a mutable reasoning slice")
	}
}

func TestModelsDevUpdateSurvivesReloadAndRemovesDeletedRows(t *testing.T) {
	original := CurrentModelCatalog()
	t.Cleanup(original.Activate)
	next, err := FetchModelCatalog(context.Background(), modelsDevDownloadClient(t, modelsDevTestSource))
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := next.Save(dir); err != nil {
		t.Fatal(err)
	}
	if err := LoadModelCatalog(dir); err != nil {
		t.Fatal(err)
	}
	if CurrentModelCatalog().Info() != next.Info() {
		t.Fatal("saved snapshot did not restore the same catalog")
	}
	data, _ := os.ReadFile(ModelCatalogPath(dir))
	if strings.Contains(string(data), "untrusted.example") {
		t.Fatal("online endpoint was persisted as model metadata")
	}
	replacement := strings.ReplaceAll(modelsDevTestSource, "deepseek-v4.1-flash-free", "new-free-model")
	updated, err := FetchModelCatalog(context.Background(), modelsDevDownloadClient(t, replacement))
	if err != nil || updated.Info().Revision == next.Info().Revision {
		t.Fatalf("models.dev update not detected: %v", err)
	}
	if _, ok := updated.model("opencode", "deepseek-v4.1-flash-free"); ok {
		t.Fatal("removed models.dev row leaked from previous snapshot")
	}
	if err := updated.Save(dir); err != nil {
		t.Fatal(err)
	}
	if err := LoadModelCatalog(dir); err != nil || CurrentModelCatalog().Info() != updated.Info() {
		t.Fatalf("disk reload was skipped: %v", err)
	}
	original.Activate()
	if err := LoadModelCatalog(dir); err != nil {
		t.Fatal(err)
	}
	if _, ok := CatalogModelMetadata("opencode", "new-free-model"); !ok {
		t.Fatal("new process failed to restore online metadata")
	}
}

func TestModelsDevCatalogRejectsInvalidDataWithoutActivation(t *testing.T) {
	original := CurrentModelCatalog()
	for name, data := range map[string]string{
		"empty":            `{}`,
		"truncated":        `{"opencode":`,
		"identity":         strings.Replace(modelsDevTestSource, `"id":"deepseek-v4.1-flash-free"`, `"id":"another-model"`, 1),
		"providerIdentity": strings.Replace(modelsDevTestSource, `"id":"opencode"`, `"id":"another-provider"`, 1),
		"limits":           strings.Replace(modelsDevTestSource, `"context":200000`, `"context":-1`, 1),
	} {
		t.Run(name, func(t *testing.T) {
			_, err := FetchModelCatalog(context.Background(), modelsDevDownloadClient(t, data))
			if err == nil || CurrentModelCatalog() != original {
				t.Fatalf("invalid models.dev catalog changed active metadata: %v", err)
			}
		})
	}
}

func TestModelsDevRevisionIgnoresMirrorFormattingAndScores(t *testing.T) {
	base, err := decodeModelsDevCatalog([]byte(modelsDevTestSource))
	if err != nil {
		t.Fatal(err)
	}
	var content map[string]any
	if err := json.Unmarshal([]byte(modelsDevTestSource), &content); err != nil {
		t.Fatal(err)
	}
	content["opencode"].(map[string]any)["tps"] = 123
	formatted, err := json.MarshalIndent(content, "", "    ")
	if err != nil {
		t.Fatal(err)
	}
	mirror, err := decodeModelsDevCatalog(formatted)
	if err != nil || mirror.Revision != base.Revision {
		t.Fatalf("equivalent mirror changed the revision: %v", err)
	}
	changed, err := decodeModelsDevCatalog([]byte(strings.Replace(modelsDevTestSource, `"context":200000`, `"context":100000`, 1)))
	if err != nil || changed.Revision == base.Revision {
		t.Fatalf("changed metadata retained the same revision: %v", err)
	}
}

func TestModelsDevPreservesProviderNamesThroughReload(t *testing.T) {
	original := CurrentModelCatalog()
	t.Cleanup(original.Activate)
	source := `{
	 "kilo":{"id":"kilo","name":"Kilo Gateway","models":{
	  "google/gemini-3-flash":{"id":"google/gemini-3-flash","name":"Gemini 3 Flash","limit":{"context":1000000,"output":65536},"modalities":{"input":["text","image"],"output":["text"]},"reasoning":true,"tool_call":true}
	 }}
	}`
	next, err := FetchModelCatalog(context.Background(), modelsDevDownloadClient(t, source))
	if err != nil {
		t.Fatal(err)
	}
	if got := next.ProviderName("kilo"); got != "Kilo Gateway" {
		t.Fatalf("provider display name not retained: %q", got)
	}
	dir := t.TempDir()
	if err := next.Save(dir); err != nil {
		t.Fatal(err)
	}
	if err := LoadModelCatalog(dir); err != nil {
		t.Fatal(err)
	}
	if got := CatalogProviderName("kilo"); got != "Kilo Gateway" {
		t.Fatalf("provider display name lost after reload: %q", got)
	}
	// Schema-2 snapshots without providerNames remain loadable and fall back cleanly.
	data, err := os.ReadFile(ModelCatalogPath(dir))
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]any
	if err := json.Unmarshal(data, &raw); err != nil {
		t.Fatal(err)
	}
	raw["schema"] = 2
	delete(raw, "providerNames")
	legacy, err := json.Marshal(raw)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(ModelCatalogPath(dir), legacy, 0600); err != nil {
		t.Fatal(err)
	}
	if err := LoadModelCatalog(dir); err != nil || CatalogProviderName("kilo") != "" {
		t.Fatalf("schema-2 snapshot failed reload: %v %q", err, CatalogProviderName("kilo"))
	}
}
