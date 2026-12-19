package generation

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"vista/internal/model"
	"vista/internal/network"
)

func target(id, kind, base string) model.GenerationTarget {
	return model.GenerationTarget{Kind: kind, Model: model.Model{ProviderID: id, BaseURL: base, APIKey: "fixture-key", ID: "fixture-model", Network: &network.Policy{}}}
}

const clawRouterCatalogFixture = `{"version":"clawrouter.client-catalog.v1","providers":[{"id":"openai","allowed":true,"executable":true,"nativeBaseUrl":"/v1/native/openai","routes":[{"path":"/v1/decisions","requestFormat":"openai.decisions","methods":["POST"]}],"models":[{"id":"openai/gpt-image-2.5-flare","displayName":"GPT Image 2.5 Flare","capabilities":["image.generation"],"pricing":{"unit":"image_token","generation":{"maxPromptCharacters":32000,"maxImages":10,"dimensionMultiple":16,"minPixels":65536,"maxPixels":10000000,"maxEdge":3840,"maxAspectRatio":3}}},{"id":"openai/gpt-6-luna","upstream":"gpt-6-luna","capabilities":["llm.decisions"]}],"offers":[{"endpoint":"images_generations","modelId":"openai/gpt-image-2.5-flare","transport":"http","routeKind":"unified","route":"/v1/images/generations","eligible":true,"affordability":"request-dependent"}]}]}`

func TestDecisionTypesAndErrors(t *testing.T) {
	for _, valid := range []bool{true, false} {
		h := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/systemone" || r.Method != http.MethodPost {
				http.NotFound(w, r)
				return
			}
			var in wire
			_ = json.NewDecoder(r.Body).Decode(&in)
			if text(in, "questions", "boolean", "type") != "noul" || text(in, "state") != "evidence" {
				t.Error("wrong decision request")
			}
			if valid {
				io.WriteString(w, `{"answers":{"boolean":{"noul":0.8},"category":{"choice":"A"},"quality":{"score":0.75}}}`)
			} else {
				io.WriteString(w, `{"answers":{"boolean":{"error":"unavailable"}}}`)
			}
		}))
		out, err := Decide(t.Context(), target("openrouter", model.DecisionOutput, h.URL), "evidence", []Question{{"boolean", "boolean", "Test?", nil}, {"category", "choice", "Category?", []string{"A", "B"}}, {"quality", "score", "Quality?", []string{"bad", "good"}}})
		h.Close()
		if (err == nil) != valid || (len(out) > 0) != valid {
			t.Fatalf("valid=%v error=%v body=%s", valid, err, out)
		}
	}
}

func TestCanceledVideoDoesNotResubmit(t *testing.T) {
	started := make(chan struct{})
	var mu sync.Mutex
	var calls int
	h := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		calls++
		n := calls
		mu.Unlock()
		if n == 1 {
			io.WriteString(w, `{"request_id":"original"}`)
			close(started)
			return
		}
		<-r.Context().Done()
	}))
	defer h.Close()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	wait := make(chan error, 1)
	go func() {
		_, err := Generate(ctx, target("xai", model.VideoOutput, h.URL), Input{Prompt: "test"})
		wait <- err
	}()
	<-started
	cancel()
	if err := <-wait; !errors.Is(err, context.Canceled) {
		t.Fatalf("unexpected cancellation: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if calls != 1 {
		t.Fatalf("sent %d requests to provider after cancellation", calls)
	}
}

func TestFirstFrameRejectionDoesNotSubmit(t *testing.T) {
	h := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Error("unexpected media request"); w.WriteHeader(400) }))
	defer h.Close()
	for _, id := range []string{"deepinfra", "xai"} {
		cfg := target(id, model.VideoOutput, h.URL)
		if id == "xai" {
			cfg.InputModalities = []string{"text"}
		}
		if _, err := Generate(t.Context(), cfg, Input{Prompt: "clip", Frame: []byte("image"), FrameType: "image/png"}); err == nil {
			t.Fatal("text-only route accepted a frame")
		}
	}
}

func TestComfyUIRandomizesSamplerSeedsAndSupportsCustomFields(t *testing.T) {
	var seen []map[string]any
	var mu sync.Mutex
	h := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/upload/image":
			io.WriteString(w, `{"name":"uploaded.png","subfolder":"","type":"input"}`)
		case r.Method == http.MethodPost && r.URL.Path == "/prompt":
			var body struct {
				Prompt map[string]any `json:"prompt"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Errorf("decode prompt: %v", err)
			}
			mu.Lock()
			seen = append(seen, body.Prompt)
			mu.Unlock()
			io.WriteString(w, `{"prompt_id":"job-1"}`)
		case r.Method == http.MethodGet && r.URL.Path == "/history/job-1":
			io.WriteString(w, `{"job-1":{"outputs":{"9":{"videos":[{"filename":"out.mp4","type":"output"}]}}}}`)
		case r.Method == http.MethodGet && r.URL.Path == "/view":
			io.WriteString(w, "video-bytes")
		default:
			http.NotFound(w, r)
		}
	}))
	defer h.Close()

	workflow := `{
		"1":{"class_type":"CLIPTextEncodeFlux","inputs":{"t5xxl":"","clip_l":""}},
		"2":{"class_type":"LoadImage","inputs":{"ref_image":""}},
		"3":{"class_type":"KSampler","inputs":{"seed":42,"steps":20}},
		"4":{"class_type":"RandomNoise","inputs":{"noise_seed":99}},
		"5":{"class_type":"SamplerCustom","inputs":{"seed":["4",0]}},
		"9":{"class_type":"SaveVideo","inputs":{}}
	}`

	runOnce := func(randomize string) map[string]any {
		t.Helper()
		cfg := model.GenerationTarget{
			Kind:    model.VideoOutput,
			Model:   model.Model{ProviderID: "comfy", BaseURL: h.URL, ID: "workflow", Network: &network.Policy{}},
			Options: json.RawMessage(`{"workflow":` + workflow + `,"promptNode":"1","promptField":"t5xxl","imageNode":"2","imageField":"ref_image","outputNode":"9"` + randomize + `}`),
		}
		c, err := newRequest(t.Context(), cfg)
		if err != nil {
			t.Fatal(err)
		}
		c.wait = time.Millisecond
		asset, err := c.generate(Input{Prompt: "A lantern in rain", Frame: []byte("png"), FrameType: "image/png"})
		if err != nil {
			t.Fatal(err)
		}
		asset.Body.Close()
		mu.Lock()
		defer mu.Unlock()
		return seen[len(seen)-1]
	}

	first := runOnce("")
	second := runOnce("")
	if text(first, "1", "inputs", "t5xxl") != "A lantern in rain" {
		t.Fatalf("custom promptField was not injected: %#v", first["1"])
	}
	if text(first, "2", "inputs", "ref_image") != "uploaded.png" {
		t.Fatalf("custom imageField was not injected: %#v", first["2"])
	}
	s1, ok1 := getValue(first, "3", "inputs", "seed").(float64)
	s2, ok2 := getValue(second, "3", "inputs", "seed").(float64)
	n1, ok3 := getValue(first, "4", "inputs", "noise_seed").(float64)
	if !ok1 || !ok2 || !ok3 || s1 <= 0 || s2 <= 0 || n1 <= 0 || (s1 == 42 && s2 == 42) || s1 == s2 {
		t.Fatalf("expected randomized positive seeds across runs, got s1=%v s2=%v n1=%v", s1, s2, n1)
	}
	linked, ok := getValue(first, "5", "inputs", "seed").([]any)
	if !ok || len(linked) != 2 || linked[0] != "4" {
		t.Fatalf("linked seed input was overwritten: %#v", first["5"])
	}

	fixed := runOnce(`,"randomizeSeed":false`)
	if getValue(fixed, "3", "inputs", "seed") != float64(42) || getValue(fixed, "4", "inputs", "noise_seed") != float64(99) {
		t.Fatalf("randomizeSeed=false mutated seeds: %#v %#v", fixed["3"], fixed["4"])
	}
}
