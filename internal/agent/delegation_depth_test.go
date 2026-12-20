package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"vista/internal/agentconfig"
	"vista/internal/provider"
	"vista/internal/workerproto"
)

func delegationConfigFixture(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", root)
	dir := filepath.Join(root, "vista")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestDelegationBranchGrantsAndRunSnapshot(t *testing.T) {
	for _, tc := range []struct {
		name                    string
		initialDepth, nextDepth int // Zero means disabled. Positive depths are chosen by the parent.
	}{
		{"off", 0, 0},
		{"direct child", 1, 1},
		{"nested", 3, 3},
		{"safety bound", agentconfig.MaxDelegationDepth, agentconfig.MaxDelegationDepth},
		{"disable applies next run", 3, 0},
		{"enable applies next run", 0, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := delegationConfigFixture(t)
			if tc.initialDepth == 0 {
				if err := agentconfig.WriteSettings(dir, agentconfig.Settings{DelegationEnabled: false}); err != nil {
					t.Fatal(err)
				}
			}
			var runNumber atomic.Int32
			var blocked, reached atomic.Int32
			model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var request struct {
					Messages []struct{ Role, Content string }
					Tools    []struct{ Function struct{ Name string } }
				}
				if err := json.NewDecoder(r.Body).Decode(&request); err != nil || len(request.Messages) < 2 {
					t.Errorf("invalid mock request: %v", err)
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				depth, err := strconv.Atoi(strings.TrimPrefix(request.Messages[1].Content, "level "))
				if err != nil {
					t.Errorf("invalid depth prompt: %v", err)
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				limit := tc.initialDepth
				if runNumber.Load() == 2 {
					limit = tc.nextDepth
				}
				hasDelegate := false
				for _, tool := range request.Tools {
					hasDelegate = hasDelegate || tool.Function.Name == "delegate"
				}
				if hasDelegate != (depth < limit) {
					t.Errorf("delegate schema at depth %d limit %d: present=%v", depth, limit, hasDelegate)
				}
				if depth > limit {
					t.Errorf("created Agent beyond depth %d: %d", limit, depth)
					continuationAnswer(w, "unexpected descendant")
					return
				}
				if request.Messages[len(request.Messages)-1].Role == "user" && !runtimeNoticeOnWire(request.Messages[len(request.Messages)-1].Role, request.Messages[len(request.Messages)-1].Content) {
					if depth == 0 && runNumber.Load() == 1 && tc.initialDepth != tc.nextDepth {
						if err := agentconfig.WriteSettings(dir, agentconfig.Settings{DelegationEnabled: tc.nextDepth != 0}); err != nil {
							t.Errorf("change settings during run: %v", err)
							w.WriteHeader(http.StatusInternalServerError)
							return
						}
					}
					if depth == limit {
						reached.Add(1)
					}
					// Even at the leaf, deliberately return an unoffered delegate
					// call to verify the execution guard, not just schema filtering.
					arguments, _ := json.Marshal(map[string]any{"task": fmt.Sprintf("level %d", depth+1), "allowDelegation": depth+1 < limit || limit == agentconfig.MaxDelegationDepth})
					continuationEvent(w, mcpToolEvent(fmt.Sprintf("child-%d", depth+1), "delegate", string(arguments)))
					return
				}
				result := request.Messages[len(request.Messages)-1].Content
				var started delegationResult
				if json.Unmarshal([]byte(result), &started) == nil && started.Status == "running" {
					continuationAnswer(w, "Waiting for child")
					return
				}
				if depth == limit {
					if !strings.Contains(result, "delegation is not allowed") {
						t.Errorf("unoffered delegate was not blocked: %s", result)
					} else {
						blocked.Add(1)
					}
				} else if !strings.Contains(result, fmt.Sprintf("level %d complete", depth+1)) {
					t.Errorf("missing descendant result at depth %d: %s", depth, result)
				}
				continuationAnswer(w, fmt.Sprintf("level %d complete", depth))
			}))
			defer model.Close()
			for number := int32(1); number <= 2; number++ {
				runNumber.Store(number)
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				answer, err := Run(ctx, continuationCommand(model.URL, "level 0"), func(workerproto.Result) error { return nil })
				cancel()
				if err != nil || answer != "level 0 complete" {
					t.Fatalf("run %d: answer=%q error=%v", number, answer, err)
				}
			}
			if reached.Load() != 2 || blocked.Load() != 2 {
				t.Fatalf("leaf depth and execution guard: reached=%d blocked=%d", reached.Load(), blocked.Load())
			}
		})
	}
}

func TestDelegationRejectsUnofferedTools(t *testing.T) {
	for _, runtime := range []*toolRuntime{
		{},
		{scope: &runScope{delegationDisabled: true, delegations: newDelegationRegistry()}},
		{scope: &runScope{delegations: newDelegationRegistry()}, depth: 1},
	} {
		for _, name := range []string{"delegate", "cancel_agent", "request_delegation", "resolve_delegation"} {
			var call provider.ToolCall
			call.Function.Name, call.Function.Arguments = name, `{"task":"must not start"}`
			if _, err := runtime.execute(t.Context(), call); err == nil {
				t.Fatalf("accepted %s at depth %d", name, runtime.depth)
			}
		}
	}
}
