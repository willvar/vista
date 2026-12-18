//go:build linux

package worker

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	modelcfg "vista/internal/model"
	"vista/internal/provider"
	"vista/internal/workerproto"
)

func TestWorkerLoadsCatalogUpdatesAtExecutionBoundariesAndAfterRestart(t *testing.T) {
	root := t.TempDir()
	summaries := make(chan bool, 4)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			Reasoning map[string]string `json:"reasoning"`
		}
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error(err)
		}
		summaries <- request.Reasoning["summary"] == "auto"
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"type\":\"response.output_text.delta\",\"item_id\":\"msg\",\"delta\":\"done\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[]}}\n\n")
	}))
	defer upstream.Close()
	input, results := startWorkerFixture(t, root)
	run := func(input *json.Encoder, results <-chan workerproto.Result, id string, wantSummary bool) {
		t.Helper()
		command := workerproto.Command{RunID: id, Prompt: "say done", Model: modelcfg.Model{Provider: "openai-responses", ProviderID: "custom", ID: "vista-catalog-runtime", APIKey: "fixture", BaseURL: upstream.URL}}
		if err := input.Encode(command); err != nil {
			t.Fatal(err)
		}
		deadline := time.After(5 * time.Second)
		for {
			select {
			case result, ok := <-results:
				if !ok {
					t.Fatal("Worker exited during catalog test")
				}
				if result.AckID != "" {
					if err := input.Encode(workerproto.Command{Action: "ack", RunID: id, AckID: result.AckID}); err != nil {
						t.Fatal(err)
					}
				}
				if result.RunID == id && result.Kind == "" {
					if result.Status != "succeeded" {
						t.Fatalf("run %s: %+v", id, result)
					}
					if got := <-summaries; got != wantSummary {
						t.Fatalf("run %s summary requested=%v, want %v", id, got, wantSummary)
					}
					return
				}
			case <-deadline:
				t.Fatal("Worker did not finish catalog test")
			}
		}
	}
	run(input, results, "before-update", false)
	configDir := filepath.Join(root, "vista")
	if err := os.MkdirAll(configDir, 0700); err != nil {
		t.Fatal(err)
	}
	providers := map[string]map[string]provider.CatalogModel{
		"openai": {
			"vista-catalog-runtime": {Name: "Runtime model", API: "openai-responses", Input: []string{"text"}, Output: []string{"text"}, ContextWindow: 100000, MaxTokens: 8192, Reasoning: true},
		},
	}
	provBytes, err := json.Marshal(providers)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(provBytes)
	snapshot, err := json.Marshal(map[string]any{
		"source":     "models.dev",
		"schema":     2,
		"revision":   hex.EncodeToString(digest[:]),
		"modelCount": 1,
		"providers":  providers,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(provider.ModelCatalogPath(configDir), snapshot, 0600); err != nil {
		t.Fatal(err)
	}
	run(input, results, "after-update", true)
	newInput, newResults := startWorkerFixture(t, root)
	run(newInput, newResults, "after-worker-restart", true)
	workspace := filepath.Join(configDir, "workspace")
	if err := os.Mkdir(workspace, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("VISTA_WORKER_ACK_HELPER_CONFIG_DIR", workspace)
	workspaceInput, workspaceResults := startWorkerFixture(t, root)
	run(workspaceInput, workspaceResults, "workspace-uses-device-download", true)
	if err := os.WriteFile(provider.ModelCatalogPath(configDir), []byte("invalid"), 0600); err != nil {
		t.Fatal(err)
	}
	run(input, results, "after-corrupt-cache", true)
	if err := os.Remove(provider.ModelCatalogPath(configDir)); err != nil {
		t.Fatal(err)
	}
	run(input, results, "after-removing-download", false)
	if err := os.WriteFile(provider.ModelCatalogPath(workspace), snapshot, 0600); err != nil {
		t.Fatal(err)
	}
	run(workspaceInput, workspaceResults, "workspace-uses-own-download", true)
}
