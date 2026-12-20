package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"vista/internal/provider"
	"vista/internal/workerproto"
)

func TestChildRequestsDelegationFromWaitingParent(t *testing.T) {
	for _, decision := range []string{"approve", "decline", "ignore"} {
		t.Run(decision, func(t *testing.T) {
			delegationConfigFixture(t)
			ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
			defer cancel()
			var reviews, leaves atomic.Int32
			parentWaiting := make(chan struct{})
			var parentTurns atomic.Int32
			model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				var wire struct {
					Messages []struct{ Role, Content string }
					Tools    []struct{ Function struct{ Name string } }
				}
				if err := json.NewDecoder(req.Body).Decode(&wire); err != nil || len(wire.Messages) < 2 {
					t.Errorf("invalid request: %v", err)
					w.WriteHeader(400)
					return
				}
				has := func(name string) bool {
					for _, tool := range wire.Tools {
						if tool.Function.Name == name {
							return true
						}
					}
					return false
				}
				last := wire.Messages[len(wire.Messages)-1].Content
				prompt := wire.Messages[1].Content
				switch prompt {
				case "main":
					switch parentTurns.Add(1) {
					case 1:
						continuationToolCalls(w, scriptedToolCall("review", "delegate", `{"task":"review changes"}`))
						return
					case 2:
						close(parentWaiting) // Child requests only after this turn was dispatched.
					}
					if has("resolve_delegation") {
						if reviews.Add(1) != 1 || !strings.Contains(last, "main/review") || !strings.Contains(last, "verify both") {
							t.Errorf("unexpected request: %s", last)
						}
						if decision != "ignore" {
							continuationToolCalls(w, scriptedToolCall("decision", "resolve_delegation", fmt.Sprintf(`{"taskId":"main/review","allow":%t}`, decision == "approve")))
							return
						}
					}
					if strings.Contains(last, "review finished") {
						continuationAnswer(w, "done")
						return
					}
				case "review changes":
					if last == prompt {
						if has("delegate") || !has("request_delegation") || has("question") {
							t.Error("unexpected default child authority")
						}
						select {
						case <-parentWaiting:
						case <-ctx.Done():
							return
						}
						continuationToolCalls(w, scriptedToolCall("request", "request_delegation", `{"plan":"split UI and server; verify both"}`))
						return
					}
					if has("delegate") != (decision == "approve") || has("request_delegation") || has("resolve_delegation") {
						t.Errorf("child tools after %s: %+v", decision, wire.Tools)
					}
					if strings.Contains(last, `"allowed":true`) {
						continuationToolCalls(w, scriptedToolCall("leaf", "delegate", `{"task":"check UI","allowDelegation":false}`))
						return
					}
					if strings.Contains(last, `"allowed":false`) || strings.Contains(last, "UI verified") {
						continuationAnswer(w, "review finished")
						return
					}
				case "check UI":
					leaves.Add(1)
					if has("delegate") || has("request_delegation") || has("resolve_delegation") {
						t.Error("explicit leaf received delegation tools")
					}
					continuationAnswer(w, "UI verified")
					return
				default:
					t.Errorf("unexpected task: %q", prompt)
				}
				continuationAnswer(w, "Waiting for reports")
			}))
			defer model.Close()
			answer, err := Run(ctx, continuationCommand(model.URL, "main"), func(result workerproto.Result) error {
				if result.Kind == "question" {
					t.Error("an internal decision reached the user")
				}
				return nil
			})
			if err != nil || answer != "done" || reviews.Load() != 1 || (leaves.Load() == 1) != (decision == "approve") {
				t.Fatalf("answer=%q reviews=%d leaves=%d error=%v", answer, reviews.Load(), leaves.Load(), err)
			}
		})
	}
}

func TestDelegationBudgetAndAncestry(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	registry := newDelegationRegistry()
	defer registry.close()
	r := registry.forRun("first")
	next := registry.forRun("next")
	work := func(ctx context.Context, _ string) (string, *workerproto.OutputRef, error) {
		<-ctx.Done()
		return "", nil, ctx.Err()
	}
	plan := planDelegation("review module A", "required", nil, 1)
	child, err := r.startPrepared(ctx, "main", "A", "required", plan, nil, work)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.startPrepared(ctx, child.TaskID, "repeat", "required", planDelegation("review\t module A", "required", nil, 2), nil, work); err == nil || !strings.Contains(err.Error(), "ancestor") {
		t.Fatalf("passed task unchanged: %v", err)
	}
	for i := 1; i < maxActiveSubagents; i++ {
		if _, err := r.start(ctx, child.TaskID, fmt.Sprint(i), work); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := next.start(ctx, "main", "full", work); err == nil || !strings.Contains(err.Error(), "concurrency") {
		t.Fatalf("session capacity bypass: %v", err)
	}
	if _, err := r.cancel(ctx, "main", child.TaskID); err != nil {
		t.Fatal(err)
	}
	immediate := func(context.Context, string) (string, *workerproto.OutputRef, error) { return "ok", nil, nil }
	for i := maxActiveSubagents; i < maxRunSubagents; i++ {
		if _, err := r.start(ctx, "main", fmt.Sprint(i), immediate); err != nil {
			t.Fatal(err)
		}
		r.wg.Wait()
	}
	if _, err := r.start(ctx, "main", "excess", immediate); err == nil || !strings.Contains(err.Error(), "budget") {
		t.Fatalf("run limit bypass: %v", err)
	}
	if _, err := next.start(ctx, "main", "fresh", immediate); err != nil {
		t.Fatal(err)
	}
	next.wg.Wait()
	scope := &runScope{delegations: next}
	scope.accountTurn(ctx, provider.Turn{Usage: &provider.ModelUsage{InputTokens: maxDelegationTokens - 2, OutputTokens: 1, CacheReadTokens: 10}}, nil, nil)
	if next.tokens != maxDelegationTokens-1 {
		t.Fatalf("incorrect usage: %d", next.tokens)
	}
	scope.accountTurn(ctx, provider.Turn{Text: "unreported"}, nil, nil)
	if _, err := next.start(ctx, "main", "over-budget", immediate); err == nil || !strings.Contains(err.Error(), "budget") {
		t.Fatalf("token limit bypass: %v", err)
	}
}

// Hold two child requests across different parent decision boundaries. Only
// the direct parent can decide, and cancellation must unblock the requester.
func TestDelegationDecisionIsolationAndCancellation(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	registry := newDelegationRegistry()
	defer registry.close()
	r := registry.forRun("first")
	start := func(name string) string {
		t.Helper()
		r.mu.Lock()
		changed := r.changed
		r.mu.Unlock()
		task, err := r.startPrepared(ctx, "main", name, "required", planDelegation(name, "required", nil, 1), nil, func(ctx context.Context, id string) (string, *workerproto.OutputRef, error) {
			allowed, err := r.request(ctx, id, "two independent reviews")
			return fmt.Sprint(allowed), nil, err
		})
		if err != nil {
			t.Fatal(err)
		}
		select {
		case <-changed:
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
		return task.TaskID
	}
	first := start("first")
	batch := r.pendingReviews("main")
	second := start("second")
	if len(batch) != 1 || r.decide("sibling", first, batch[first], true) == nil || registry.forRun("next").decide("main", first, batch[first], true) == nil {
		t.Fatal("wrong parent or run could grant delegation")
	}
	r.declineUnanswered("main", batch)
	if result, err := r.await(ctx, "main", []string{first}, nil); err != nil || result.Answer != "false" {
		t.Fatalf("first request was not declined: %+v, %v", result, err)
	}
	pending := r.pendingReviews("main")
	if len(pending) != 1 || pending[second] == nil {
		t.Fatal("late request resolved by an older batch")
	}
	if result, err := r.cancel(ctx, "main", second); err != nil || result.Status != "canceled" {
		t.Fatalf("cancel waiting child: %+v, %v", result, err)
	}
	if len(r.pendingReviews("main")) != 0 || r.decide("main", second, pending[second], true) == nil {
		t.Fatal("canceled request remained approvable")
	}
}
