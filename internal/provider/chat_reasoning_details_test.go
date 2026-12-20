package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	modelcfg "vista/internal/model"
)

func TestChatReasoningFragmentsMergeAndReplay(t *testing.T) {
	for _, providerID := range []string{"openrouter", "custom-relay"} {
		t.Run(providerID, func(t *testing.T) {
			requests := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests++
				var input struct {
					Messages []map[string]json.RawMessage `json:"messages"`
				}
				if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
					t.Error(err)
				}
				w.Header().Set("Content-Type", "text/event-stream")
				if requests == 1 {
					for range 1800 {
						fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning":"细节","reasoning_details":[{"type":"reasoning.text","id":"thought","index":0,"format":"test-v1","text":"细节"}]}}]}`+"\n\n")
					}
					fmt.Fprint(w, `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"read-1","type":"function","function":{"name":"read_file","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}`+"\n\ndata: [DONE]\n\n")
					return
				}
				if len(input.Messages) != 3 {
					t.Errorf("continuation messages: %d", len(input.Messages))
					return
				}
				var details []struct {
					Text   string `json:"text"`
					ID     string `json:"id"`
					Format string `json:"format"`
				}
				if err := json.Unmarshal(input.Messages[1]["reasoning_details"], &details); err != nil || len(details) != 1 || details[0].Text != strings.Repeat("细节", 1800) || details[0].ID != "thought" || details[0].Format != "test-v1" {
					t.Errorf("replayed reasoning changed: blocks=%d err=%v", len(details), err)
				}
				fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}]}`+"\n\ndata: [DONE]\n\n")
			}))
			defer server.Close()
			model := modelcfg.Model{Provider: "openai-chat", ProviderID: providerID, ID: "fixture", BaseURL: server.URL + "/v1", APIKey: "test-key"}
			if providerID == "custom-relay" {
				model.Custom = true
				model.Authentication = "bearer"
			}
			messages := []ChatMessage{{Role: "user", Content: "Read the file"}}
			var visible strings.Builder
			first, err := ModelTurnStreamWithReasoning(context.Background(), model, messages, nil, nil, func(text string) error { visible.WriteString(text); return nil })
			if err != nil || len(first.ReasoningDetails) != 1 || len(first.Calls) != 1 || visible.String() != strings.Repeat("细节", 1800) {
				t.Fatalf("stream: blocks=%d visible=%d err=%v", len(first.ReasoningDetails), visible.Len(), err)
			}
			messages = append(messages, first.AssistantMessage(first.Text), ChatMessage{Role: "tool", ToolCallID: "read-1", Content: "file contents"})
			second, err := ModelTurn(context.Background(), model, messages, nil)
			if err != nil || second.Text != "Done" || requests != 2 {
				t.Fatalf("continuation: %+v %v requests=%d", second, err, requests)
			}
		})
	}
}

func TestChatReasoningPreservesLargeHistoryAndRejectsMalformedMerge(t *testing.T) {
	var details chatReasoningDetails
	for i := range 300 {
		if _, err := details.add(json.RawMessage(fmt.Sprintf(`[{"type":"reasoning.text","index":%d,"text":"x"}]`, i))); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := details.add(json.RawMessage(`[{"type":"reasoning.text","index":255,"text":"continued"}]`)); err != nil {
		t.Fatalf("continuing existing block: %v", err)
	}
	items, err := details.replay()
	if err != nil || len(items) != 300 || !strings.Contains(string(items[255]), `"text":"xcontinued"`) {
		t.Fatalf("independent blocks or continuation lost: blocks=%d err=%v", len(items), err)
	}
	var large chatReasoningDetails
	first, _ := json.Marshal([]map[string]string{{"type": "reasoning.text", "text": strings.Repeat("a", 60<<10)}})
	if _, err := large.add(first); err != nil {
		t.Fatal(err)
	}
	more, _ := json.Marshal([]map[string]string{{"type": "reasoning.text", "text": strings.Repeat("b", 8<<10)}})
	if _, err := large.add(more); err != nil {
		t.Fatal(err)
	}
	before, _ := large.replay()
	var merged struct{ Text string }
	if len(before) != 1 || json.Unmarshal(before[0], &merged) != nil || merged.Text != strings.Repeat("a", 60<<10)+strings.Repeat("b", 8<<10) {
		t.Fatal("large merged reasoning changed")
	}
	beforeBytes := large.bytes
	if _, err := large.add(json.RawMessage(`[{"type":"reasoning.text","text":123}]`)); err == nil {
		t.Fatal("malformed merge accepted")
	}
	after, _ := large.replay()
	if !reflect.DeepEqual(before, after) || large.bytes != beforeBytes {
		t.Fatal("rejected merge changed accepted history")
	}
}

func TestChatReasoningMergePreservesIdentityOrderAndOpaqueBlocks(t *testing.T) {
	var details chatReasoningDetails
	for _, raw := range []string{
		`[{"type":"reasoning.text","index":0,"id":"a","signature":"sig-a","text":"A"}]`,
		`[{"type":"reasoning.summary","index":1,"id":"b","summary":"B"}]`,
		`[{"type":"reasoning.text","index":0,"id":"a","signature":"sig-a","text":"C"}]`,
		`[{"type":"reasoning.text","index":0,"id":"a","signature":"sig-b","text":"D"}]`,
		`[{"type":"reasoning.encrypted","id":"encrypted","data":"opaque-a"}]`,
		`[{"type":"reasoning.encrypted","id":"encrypted","data":"opaque-b"}]`,
	} {
		if _, err := details.add(json.RawMessage(raw)); err != nil {
			t.Fatal(err)
		}
	}
	replay, err := details.replay()
	if err != nil || len(replay) != 5 {
		t.Fatalf("replay blocks: %s %v", replay, err)
	}
	if !strings.Contains(string(replay[0]), `"text":"AC"`) || !strings.Contains(string(replay[1]), `"summary":"B"`) || !strings.Contains(string(replay[2]), `"signature":"sig-b"`) || !strings.Contains(string(replay[3]), `"data":"opaque-a"`) || !strings.Contains(string(replay[4]), `"data":"opaque-b"`) {
		t.Fatalf("replay order/identity: %s", replay)
	}
	second, _ := details.replay()
	if !reflect.DeepEqual(replay, second) {
		t.Fatal("replaying modified retained blocks")
	}
}

func TestOpenAIChatSuppressesTrailingAndRedundantSummaryReasoningDetails(t *testing.T) {
	t.Run("trailing summary after reply keeps replay details without re-emitting", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning":"The user says hi. "}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning":"Reply briefly."}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"嘿，你好！"}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.summary","summary":"The user says hi. Reply briefly.","format":"openai-responses-v1","index":0},{"type":"reasoning.summary","summary":"Rewritten trailing summary.","format":"openai-responses-v1","index":1},{"type":"reasoning.encrypted","data":"opaque-state","format":"openai-responses-v1","index":2}]}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{},"finish_reason":"stop"}]}`+"\n\ndata: [DONE]\n\n")
		}))
		defer server.Close()
		model := modelcfg.Model{Provider: "openai-chat", ProviderID: "opencode-go", ID: "mock", BaseURL: server.URL, APIKey: "key"}
		var order []string
		var reasoning, reply strings.Builder
		turn, err := ModelTurnStreamWithReasoning(context.Background(), model, []ChatMessage{{Role: "user", Content: "你好"}}, nil,
			func(s string) error { order = append(order, "text:"+s); reply.WriteString(s); return nil },
			func(s string) error { order = append(order, "reasoning:"+s); reasoning.WriteString(s); return nil })
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if reply.String() != "嘿，你好！" || turn.Text != "嘿，你好！" {
			t.Fatalf("reply mismatch: stream=%q turn=%q", reply.String(), turn.Text)
		}
		if reasoning.String() != "The user says hi. Reply briefly." || turn.ReasoningText != "The user says hi. Reply briefly." {
			t.Fatalf("reasoning duplicated or altered: stream=%q turn=%q", reasoning.String(), turn.ReasoningText)
		}
		if len(turn.ReasoningDetails) != 3 {
			t.Fatalf("replay details lost: %d %s", len(turn.ReasoningDetails), turn.ReasoningDetails)
		}
		wantOrder := []string{"reasoning:The user says hi. ", "reasoning:Reply briefly.", "text:嘿，你好！"}
		if !reflect.DeepEqual(order, wantOrder) {
			t.Fatalf("stream event order: got %v want %v", order, wantOrder)
		}
	})

	t.Run("summary after plain reasoning before tool call stays replay-only", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_content":"Inspect file."}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_details":[{"type":"summary","summary":"Short summary."},{"type":"encrypted","encrypted":"opaque"}],"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read_file","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}`+"\n\ndata: [DONE]\n\n")
		}))
		defer server.Close()
		model := modelcfg.Model{Provider: "openai-chat", ProviderID: "moonshotai", ID: "mock", BaseURL: server.URL, APIKey: "key"}
		var reasoning strings.Builder
		turn, err := ModelTurnStreamWithReasoning(context.Background(), model, []ChatMessage{{Role: "user", Content: "read"}}, nil, nil,
			func(s string) error { reasoning.WriteString(s); return nil })
		if err != nil || reasoning.String() != "Inspect file." || turn.ReasoningText != "Inspect file." || len(turn.ReasoningDetails) != 2 {
			t.Fatalf("unexpected tool turn: turn=%+v reasoning=%q err=%v", turn, reasoning.String(), err)
		}
	})

	t.Run("summary-only gateway emits summary before reply and suppresses late summary after reply", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.summary","index":0,"summary":"Plan "}]}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.summary","index":0,"summary":"step."}]}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"Answer."}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.summary","index":1,"summary":"Trailing copy."},{"type":"reasoning.encrypted","index":2,"data":"opaque"}]}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{},"finish_reason":"stop"}]}`+"\n\ndata: [DONE]\n\n")
		}))
		defer server.Close()
		model := modelcfg.Model{Provider: "openai-chat", ProviderID: "openrouter", ID: "mock", BaseURL: server.URL, APIKey: "key"}
		var reasoning strings.Builder
		turn, err := ModelTurnStreamWithReasoning(context.Background(), model, []ChatMessage{{Role: "user", Content: "hi"}}, nil, nil,
			func(s string) error { reasoning.WriteString(s); return nil })
		if err != nil || reasoning.String() != "Plan step." || turn.ReasoningText != "Plan step." || turn.Text != "Answer." || len(turn.ReasoningDetails) != 3 {
			t.Fatalf("summary-only turn: turn=%+v reasoning=%q err=%v", turn, reasoning.String(), err)
		}
	})

	t.Run("late reasoning.text after reply stays replay-only", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"Answer."}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.text","text":"Late detail."}]}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{},"finish_reason":"stop"}]}`+"\n\ndata: [DONE]\n\n")
		}))
		defer server.Close()
		model := modelcfg.Model{Provider: "openai-chat", ProviderID: "openrouter", ID: "mock", BaseURL: server.URL, APIKey: "key"}
		var reasoning strings.Builder
		turn, err := ModelTurnStreamWithReasoning(context.Background(), model, []ChatMessage{{Role: "user", Content: "hi"}}, nil, nil,
			func(s string) error { reasoning.WriteString(s); return nil })
		if err != nil || reasoning.String() != "" || turn.Text != "Answer." || len(turn.ReasoningDetails) != 1 {
			t.Fatalf("late reasoning.text turn: turn=%+v reasoning=%q err=%v", turn, reasoning.String(), err)
		}
	})

	t.Run("cross-channel mirror swallows duplicate prefix and preserves suffix or divergence", func(t *testing.T) {
		var s chatReasoningStream
		var emitted strings.Builder
		feed := func(plain string, delta chatReasoningDetailDelta) string {
			out := s.next(emitted.String(), plain, delta, false)
			emitted.WriteString(out)
			return out
		}
		if got := feed("Step 1. ", chatReasoningDetailDelta{}); got != "Step 1. " {
			t.Fatalf("first plain: %q", got)
		}
		if got := feed("Step 2.", chatReasoningDetailDelta{}); got != "Step 2." {
			t.Fatalf("second plain: %q", got)
		}
		// Multi-chunk mirror of already-emitted plain text followed by new suffix.
		if got := feed("", chatReasoningDetailDelta{text: "Step 1. "}); got != "" {
			t.Fatalf("mirrored prefix leaked: %q", got)
		}
		if got := feed("", chatReasoningDetailDelta{text: "Step 2. Step 3."}); got != " Step 3." {
			t.Fatalf("mirrored suffix mismatch: %q", got)
		}
		// Repeated identical token on the same channel is preserved.
		if got := feed("", chatReasoningDetailDelta{text: "!"}); got != "!" {
			t.Fatalf("same-channel token 1: %q", got)
		}
		if got := feed("", chatReasoningDetailDelta{text: "!"}); got != "!" {
			t.Fatalf("same-channel token 2: %q", got)
		}
		if emitted.String() != "Step 1. Step 2. Step 3.!!" {
			t.Fatalf("final emitted: %q", emitted.String())
		}
	})
}
