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

func TestOpenAIChatDeduplicatesRepeatedReasoningChannelSwitches(t *testing.T) {
	t.Run("A plain -> AB structured -> B plain preserves native tool replay", func(t *testing.T) {
		requests := 0
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			requests++
			w.Header().Set("Content-Type", "text/event-stream")
			if requests == 1 {
				fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning":"A"}}]}`+"\n\n")
				fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.text","id":"thought","index":0,"format":"fixture-v1","text":"AB"}]}}]}`+"\n\n")
				fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning":"B"}}]}`+"\n\n")
				fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.summary","index":1,"summary":"Replay only."},{"type":"reasoning.encrypted","index":2,"data":"opaque-state","format":"fixture-v1"}],"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read_file","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}`+"\n\ndata: [DONE]\n\n")
				return
			}
			var request struct {
				Messages []struct {
					Reasoning        string            `json:"reasoning"`
					ReasoningDetails []json.RawMessage `json:"reasoning_details"`
				} `json:"messages"`
			}
			if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
				t.Error(err)
				return
			}
			if len(request.Messages) != 3 || request.Messages[1].Reasoning != "AB" {
				t.Errorf("replayed reasoning text: got %+v, want AB", request.Messages)
			} else {
				got := request.Messages[1].ReasoningDetails
				want := []json.RawMessage{
					json.RawMessage(`{"format":"fixture-v1","id":"thought","index":0,"text":"AB","type":"reasoning.text"}`),
					json.RawMessage(`{"index":1,"summary":"Replay only.","type":"reasoning.summary"}`),
					json.RawMessage(`{"data":"opaque-state","format":"fixture-v1","index":2,"type":"reasoning.encrypted"}`),
				}
				if !reflect.DeepEqual(got, want) {
					t.Errorf("native replay details: got %s, want %s", got, want)
				}
			}
			fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"Done."},"finish_reason":"stop"}]}`+"\n\ndata: [DONE]\n\n")
		}))
		defer server.Close()
		model := modelcfg.Model{Provider: "openai-chat", ProviderID: "openrouter", ID: "mock", BaseURL: server.URL, APIKey: "key"}
		messages := []ChatMessage{{Role: "user", Content: "Read the file."}}
		var visible []string
		first, err := ModelTurnStreamWithReasoning(context.Background(), model, messages, nil, nil, func(s string) error {
			visible = append(visible, s)
			return nil
		})
		if err != nil || len(first.Calls) != 1 {
			t.Fatalf("tool turn: calls=%d err=%v", len(first.Calls), err)
		}
		if want := []string{"A", "B"}; !reflect.DeepEqual(visible, want) {
			t.Errorf("visible deltas: got %q, want %q", visible, want)
		}
		if first.ReasoningText != "AB" {
			t.Errorf("turn reasoning text: got %q, want %q", first.ReasoningText, "AB")
		}
		messages = append(messages, first.AssistantMessage(first.Text), ChatMessage{Role: "tool", ToolCallID: first.Calls[0].ID, Content: "file contents"})
		if second, err := ModelTurn(context.Background(), model, messages, nil); err != nil || second.Text != "Done." || requests != 2 {
			t.Fatalf("tool continuation: reply=%q requests=%d err=%v", second.Text, requests, err)
		}
	})

	t.Run("repeated Unicode switches, same-channel repeat, and post-reply summary suppression", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning":"计划 "}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.text","id":"t1","index":0,"text":"计划 🔍核对"}]}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning":"🔍"}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning":"核"}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning":"对资料"}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.text","id":"t1","index":0,"text":"资"}]}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.text","id":"t1","index":0,"text":"料 ✅"}]}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.text","id":"t1","index":0,"text":"!"}]}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.text","id":"t1","index":0,"text":"!"}]}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning":" ✅!!"}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"已完成。"}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.summary","index":1,"summary":"Trailing summary."},{"type":"reasoning.encrypted","index":2,"data":"opaque-tail"}]}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{},"finish_reason":"stop"}]}`+"\n\ndata: [DONE]\n\n")
		}))
		defer server.Close()
		model := modelcfg.Model{Provider: "openai-chat", ProviderID: "openrouter", ID: "mock", BaseURL: server.URL, APIKey: "key"}
		var order []string
		var reasoning, reply strings.Builder
		turn, err := ModelTurnStreamWithReasoning(context.Background(), model, []ChatMessage{{Role: "user", Content: "check"}}, nil,
			func(s string) error { order = append(order, "text:"+s); reply.WriteString(s); return nil },
			func(s string) error { order = append(order, "reasoning:"+s); reasoning.WriteString(s); return nil })
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		const wantReasoning = "计划 🔍核对资料 ✅!!"
		if reasoning.String() != wantReasoning || turn.ReasoningText != wantReasoning {
			t.Fatalf("reasoning mismatch: stream=%q turn=%q want=%q", reasoning.String(), turn.ReasoningText, wantReasoning)
		}
		if reply.String() != "已完成。" || turn.Text != "已完成。" {
			t.Fatalf("reply mismatch: stream=%q turn=%q", reply.String(), turn.Text)
		}
		if len(order) == 0 || order[len(order)-1] != "text:已完成。" {
			t.Fatalf("unexpected event order after reply: %v", order)
		}
		wantDetails := []json.RawMessage{
			json.RawMessage(`{"id":"t1","index":0,"text":"计划 🔍核对资料 ✅!!","type":"reasoning.text"}`),
			json.RawMessage(`{"index":1,"summary":"Trailing summary.","type":"reasoning.summary"}`),
			json.RawMessage(`{"data":"opaque-tail","index":2,"type":"reasoning.encrypted"}`),
		}
		if !reflect.DeepEqual(turn.ReasoningDetails, wantDetails) {
			t.Fatalf("native replay details: got %s, want %s", turn.ReasoningDetails, wantDetails)
		}
	})

	t.Run("divergent cross-channel stream preserves shared prefix and native details", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning":"Inspect code. "}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.text","index":0,"text":"Inspect "}]}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.text","index":0,"text":"config too. "}]}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"Done."},"finish_reason":"stop"}]}`+"\n\ndata: [DONE]\n\n")
		}))
		defer server.Close()
		model := modelcfg.Model{Provider: "openai-chat", ProviderID: "openrouter", ID: "mock", BaseURL: server.URL, APIKey: "key"}
		var reasoning strings.Builder
		turn, err := ModelTurnStreamWithReasoning(context.Background(), model, []ChatMessage{{Role: "user", Content: "inspect"}}, nil, nil,
			func(s string) error { reasoning.WriteString(s); return nil })
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		const want = "Inspect code. Inspect config too. "
		if reasoning.String() != want || turn.ReasoningText != want {
			t.Fatalf("divergent reasoning: stream=%q turn=%q want=%q", reasoning.String(), turn.ReasoningText, want)
		}
		wantDetails := []json.RawMessage{
			json.RawMessage(`{"index":0,"text":"Inspect config too. ","type":"reasoning.text"}`),
		}
		if !reflect.DeepEqual(turn.ReasoningDetails, wantDetails) {
			t.Fatalf("native replay details: got %s, want %s", turn.ReasoningDetails, wantDetails)
		}
	})

	t.Run("late plain mirror after reply does not re-emit", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning":"A"}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.text","index":0,"text":"AB"}]}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"Answer."}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.summary","index":1,"summary":"Late summary."}]}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"reasoning":"B"}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{},"finish_reason":"stop"}]}`+"\n\ndata: [DONE]\n\n")
		}))
		defer server.Close()
		model := modelcfg.Model{Provider: "openai-chat", ProviderID: "openrouter", ID: "mock", BaseURL: server.URL, APIKey: "key"}
		var reasoning strings.Builder
		turn, err := ModelTurnStreamWithReasoning(context.Background(), model, []ChatMessage{{Role: "user", Content: "hi"}}, nil, nil,
			func(s string) error { reasoning.WriteString(s); return nil })
		if err != nil || reasoning.String() != "AB" || turn.ReasoningText != "AB" || turn.Text != "Answer." || len(turn.ReasoningDetails) != 2 {
			t.Fatalf("late mirror turn: turn=%+v reasoning=%q err=%v", turn, reasoning.String(), err)
		}
	})
}

func TestChatReasoningStreamReconcilesChannelSwitches(t *testing.T) {
	type chunk struct {
		plain        string
		detail       string
		summary      string
		replyStarted bool
	}
	for _, tt := range []struct {
		name   string
		chunks []chunk
		want   string
	}{
		{
			"plain -> structured -> plain overlap yields AB",
			[]chunk{{plain: "A"}, {detail: "AB"}, {plain: "B"}}, "AB",
		},
		{
			"reverse switch with a genuine repeat after catch-up",
			[]chunk{{detail: "A"}, {plain: "AB"}, {detail: "B"}, {detail: "B"}}, "ABB",
		},
		{
			"multiple switches across differently split Unicode text",
			[]chunk{{plain: "计划 "}, {detail: "计划 🔍核对"}, {plain: "🔍"}, {plain: "核"}, {plain: "对资料"}, {detail: "资"}, {detail: "料 ✅"}, {plain: " ✅，继续。"}},
			"计划 🔍核对资料 ✅，继续。",
		},
		{
			"emoji variation selector split across channel switches",
			[]chunk{{plain: "注意\u26a0"}, {detail: "注意\u26a0\ufe0f检查"}, {plain: "\ufe0f"}, {plain: "检查完毕"}, {detail: "完毕"}},
			"注意⚠️检查完毕",
		},
		{
			"restore the shared prefix when split text diverges",
			[]chunk{{plain: "Inspect code. "}, {detail: "Inspect "}, {detail: "config too. "}}, "Inspect code. Inspect config too. ",
		},
		{
			"clean channel switch without overlap still deduplicates later mirror",
			[]chunk{{plain: "Step 1. "}, {detail: "Step 2. "}, {plain: "Step 2. Step 3."}, {detail: "Step 3."}},
			"Step 1. Step 2. Step 3.",
		},
		{
			"pending mirror continues when the other channel emits more",
			[]chunk{{plain: "foo"}, {detail: "f"}, {plain: "bar"}, {detail: "ooba"}, {detail: "r!"}}, "foobar!",
		},
		{
			"simultaneous mirrors do not swallow the next same-channel repeat",
			[]chunk{{plain: "A", detail: "A"}, {plain: "A"}, {plain: "A"}}, "AAA",
		},
		{
			"a shorter simultaneous plain mirror can still catch up",
			[]chunk{{plain: "A", detail: "AB"}, {plain: "B"}, {plain: "B"}}, "ABB",
		},
		{
			"a longer simultaneous plain mirror stays synchronized across splits",
			[]chunk{{plain: "AB", detail: "A"}, {plain: "C", detail: "BC"}, {plain: "A"}}, "ABCA",
		},
		{
			"lagging structured detail during simultaneous plain stays synchronized",
			[]chunk{{plain: "AB"}, {plain: "C", detail: "A"}, {detail: "BC"}, {plain: "C"}}, "ABCC",
		},
		{
			"fallback summary is deduplicated on primary switch and suppressed thereafter",
			[]chunk{{summary: "Plan "}, {detail: "Plan step."}, {plain: "Plan step."}, {summary: "Ignored."}}, "Plan step.",
		},
		{
			"fallback summary followed by plain then structured switch stays deduplicated",
			[]chunk{{summary: "Plan "}, {plain: "Plan step."}, {detail: "Plan step. Done."}, {plain: " Done."}, {summary: "Ignored."}}, "Plan step. Done.",
		},
		{
			"post-reply structured details and trailing plain mirror stay suppressed",
			[]chunk{{plain: "A"}, {detail: "AB"}, {detail: "Late detail.", summary: "Late summary.", replyStarted: true}, {plain: "B", replyStarted: true}}, "AB",
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var s chatReasoningStream
			var visible strings.Builder
			for _, chunk := range tt.chunks {
				visible.WriteString(s.next(visible.String(), chunk.plain, chatReasoningDetailDelta{text: chunk.detail, summary: chunk.summary}, chunk.replyStarted))
			}
			if got := visible.String(); got != tt.want {
				t.Fatalf("visible reasoning: got %q, want %q", got, tt.want)
			}
		})
	}
}
