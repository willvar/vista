package provider

import (
	"context"
	"io"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"

	"vista/internal/network"
)

type catalogTestTransportFunc func(*http.Request) (*http.Response, error)

func (f catalogTestTransportFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func catalogTestTransport(f func(*http.Request) (*http.Response, error)) http.RoundTripper {
	return network.Transport{Base: catalogTestTransportFunc(f), Scope: network.ApplicationScope}
}

func TestModelCatalogDownloadPersistenceAndInvalidCache(t *testing.T) {
	original := CurrentModelCatalog()
	t.Cleanup(original.Activate)
	next, err := FetchModelCatalog(context.Background(), modelsDevDownloadClient(t, modelsDevTestSource))
	if err != nil {
		t.Fatal(err)
	}
	if CurrentModelCatalog() != original || next.Info().ModelCount != 5 || next.Info().ProviderCount != 2 {
		t.Fatalf("staged download changed active metadata or lost counts: %+v", next.Info())
	}
	dir := t.TempDir()
	if err := next.Save(dir); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(ModelCatalogPath(dir))
	if err != nil || strings.Contains(string(data), "untrusted.example") {
		t.Fatalf("cache retained untrusted endpoint or failed to save: %v", err)
	}
	if err := LoadModelCatalog(dir); err != nil {
		t.Fatal(err)
	}
	if name := ModelDisplayNameFor("opencode", "gpt-6.1-sol"); name != "New Sol name" {
		t.Fatalf("local catalog was not activated: %q", name)
	}
	revision := next.Info().Revision
	original.Activate() // A new process must load the persisted update again.
	if err := LoadModelCatalog(dir); err != nil || ModelCatalogRevision() != revision {
		t.Fatalf("reload catalog after restart: %v", err)
	}
	if err := os.WriteFile(ModelCatalogPath(dir), []byte(`{"source":"broken"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := LoadModelCatalog(dir); err == nil || ModelCatalogRevision() != revision {
		t.Fatal("invalid local catalog replaced the active good snapshot")
	}
}

func TestModelCatalogActivationIsSafeForConcurrentReaders(t *testing.T) {
	original := CurrentModelCatalog()
	t.Cleanup(original.Activate)
	next, err := FetchModelCatalog(context.Background(), modelsDevDownloadClient(t, modelsDevTestSource))
	if err != nil {
		t.Fatal(err)
	}
	var readers sync.WaitGroup
	for range 4 {
		readers.Go(func() {
			for range 300 {
				name := ModelDisplayNameFor("opencode", "gpt-6.1-sol")
				if name != "" && name != "New Sol name" && name != original.models["opencode"]["gpt-6.1-sol"].Name {
					t.Errorf("partially published metadata: %q", name)
				}
				_ = ModelReasoningOptionsFor("opencode", "deepseek-v4.1-flash-free")
				_ = CatalogModelIDs("opencode")
			}
		})
	}
	for range 100 {
		next.Activate()
		original.Activate()
	}
	readers.Wait()
}

func TestMissingCatalogClearsLoadedMetadata(t *testing.T) {
	original := CurrentModelCatalog()
	t.Cleanup(original.Activate)
	next, err := FetchModelCatalog(context.Background(), modelsDevDownloadClient(t, modelsDevTestSource))
	if err != nil {
		t.Fatal(err)
	}
	revision := next.Info().Revision
	dir := t.TempDir()
	if err := next.Save(dir); err != nil {
		t.Fatal(err)
	}
	if err := LoadModelCatalog(dir); err != nil {
		t.Fatal(err)
	}
	if err := LoadModelCatalog(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	if info := CurrentModelCatalog().Info(); info != (ModelCatalogInfo{}) {
		t.Fatalf("missing file left an active catalog: %+v", info)
	}
	// A later explicit reload must not be fooled by the earlier stat cache.
	if err := LoadModelCatalog(dir); err != nil || CurrentModelCatalog().Info().Revision != revision {
		t.Fatalf("catalog could not reload after reset: %v", err)
	}
}

func TestOpenRouterMediaCatalogSupplementsSpecializedModelsAndToleratesOutage(t *testing.T) {
	original := CurrentModelCatalog()
	t.Cleanup(original.Activate)
	imageBody := `{"data":[
		{"id":"black-forest-labs/flux-3-1-image","name":"FLUX 3.1 Image","input_modalities":[{"type":"text"},{"type":"image"}]},
		{"id":"plain/string-modality","name":"Plain Image","input_modalities":["text"]}
	]}`
	videoBody := `{"data":[
		{"id":"alibaba/happywan-prime","name":"HappyWan Prime","input_modalities":[{"type":"text"},{"type":"image"}]}
	]}`
	base := modelsDevDownloadClient(t, modelsDevTestSource)
	failVideo := false
	client := &http.Client{Transport: catalogTestTransport(func(r *http.Request) (*http.Response, error) {
		switch r.URL.String() {
		case openRouterImageModelsURL:
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(imageBody)), Header: make(http.Header)}, nil
		case openRouterVideoModelsURL:
			if failVideo {
				return &http.Response{StatusCode: 503, Body: io.NopCloser(strings.NewReader("unavailable")), Header: make(http.Header)}, nil
			}
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(videoBody)), Header: make(http.Header)}, nil
		default:
			return base.Transport.RoundTrip(r)
		}
	})}
	next, err := FetchModelCatalog(context.Background(), client)
	if err != nil {
		t.Fatal(err)
	}
	if next.Info().MediaRevision == "" {
		t.Fatal("expected non-empty MediaRevision for OpenRouter media catalog")
	}
	next.Activate()
	images := SpecializedModels("openrouter", "image")
	if !slices.ContainsFunc(images, func(m OutputMetadata) bool {
		return m.ID == "black-forest-labs/flux-3-1-image" && m.Name == "FLUX 3.1 Image" && slices.Equal(m.Input, []string{"text", "image"})
	}) {
		t.Fatalf("OpenRouter image model missing: %+v", images)
	}
	if kind := DeclaredModelKind("openrouter", "alibaba/happywan-prime"); kind != "video" {
		t.Fatalf("DeclaredModelKind for OpenRouter video = %q, want video", kind)
	}
	if row, ok := SpecializedModel("openrouter", "alibaba/happywan-prime", "video"); !ok || !slices.Equal(row.Input, []string{"text", "image"}) {
		t.Fatalf("SpecializedModel lookup failed: %+v, ok=%v", row, ok)
	}
	// Save & reload preserves OpenRouter media rows.
	dir := t.TempDir()
	if err := next.Save(dir); err != nil {
		t.Fatal(err)
	}
	original.Activate()
	if err := LoadModelCatalog(dir); err != nil {
		t.Fatal(err)
	}
	if _, ok := SpecializedModel("openrouter", "black-forest-labs/flux-3-1-image", "image"); !ok {
		t.Fatal("OpenRouter media rows were lost across save/reload")
	}
	// If OpenRouter video endpoint fails transiently, previously cached video rows
	// are preserved while the models.dev update still succeeds.
	failVideo = true
	refreshed, err := FetchModelCatalog(context.Background(), client)
	if err != nil {
		t.Fatalf("OpenRouter media outage broke FetchModelCatalog: %v", err)
	}
	refreshed.Activate()
	if _, ok := SpecializedModel("openrouter", "alibaba/happywan-prime", "video"); !ok {
		t.Fatal("transient OpenRouter video outage wiped cached video rows")
	}
}
