package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	modelcfg "vista/internal/model"
	"vista/internal/workerproto"
)

func TestContinueInterruptedResponses(t *testing.T) {
	for _, tc := range []struct {
		name  string
		calls int
		fail  bool
	}{
		{"resume from tool result", 3, false},
		{"no output", 2, false},
		{"budget exhausted before output", 4, true},
		{"incomplete SSE event", 1, true},
		{"unfinished function call", 1, true},
		{"unfinished hosted action", 1, true},
		{"protocol error", 1, true},
		{"cancel", 1, true},
		{"new input", 2, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("XDG_CONFIG_HOME", t.TempDir())
			path := filepath.Join(t.TempDir(), "read.txt")
			if err := os.WriteFile(path, []byte("retained evidence"), 0600); err != nil {
				t.Fatal(err)
			}
			var requests atomic.Int32
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			inputs := make(chan workerproto.Command, 1)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body struct{ Input json.RawMessage }
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
					return
				}
				n := int(requests.Add(1))
				w.Header().Set("Content-Type", "text/event-stream")
				if tc.name == "resume from tool result" && n == 1 {
					args, _ := json.Marshal(map[string]string{"path": path})
					compactionResponse(w, []any{map[string]any{"type": "function_call", "id": "item", "call_id": "read-once", "name": "read_file", "arguments": string(args)}})
					return
				}
				resumed := strings.Contains(string(body.Input), "The previous model response was interrupted.")
				if resumed != (n > 1 && tc.name != "new input" && !(tc.name == "resume from tool result" && n == 2)) {
					t.Errorf("attempt %d: unexpected continuation instruction: %v", n, resumed)
				}
				if tc.name == "resume from tool result" && !strings.Contains(string(body.Input), "retained evidence") {
					t.Error("missing completed tool result")
				}
				if n == tc.calls && !tc.fail {
					compactionResponse(w, []any{compactionText("finished")})
					return
				}
				chunk := "data: {\"type\":\"response.reasoning_summary_text.delta\",\"item_id\":\"item\",\"delta\":\"partial reasoning\"}\n\n"
				switch tc.name {
				case "no output":
					chunk = ""
				case "budget exhausted before output":
					chunk = "data: {\"type\":\"response.created\"}\n\n"
				case "protocol error":
					fmt.Fprint(w, chunk+"data: not-json\n\n")
					return
				case "incomplete SSE event":
					chunk = `data: {"type":"response.output_item.added","item":{`
				case "unfinished function call":
					chunk = "data: {\"type\":\"response.output_item.added\",\"item\":{\"id\":\"item\",\"type\":\"function_call\",\"call_id\":\"call\",\"name\":\"read_file\"}}\n\n"
				case "unfinished hosted action":
					chunk = "data: {\"type\":\"response.output_item.added\",\"item\":{\"id\":\"hosted\",\"type\":\"mcp_call\"}}\n\n"
				}
				w.Header().Set("Content-Length", fmt.Sprint(len(chunk)+1024))
				w.WriteHeader(http.StatusOK)
				fmt.Fprint(w, chunk)
			}))
			defer srv.Close()
			tools, retries := 0, 0
			var turns []int32
			answer, err := RunWithInputs(ctx, workerproto.Command{RunID: "stream", Prompt: "Finish the task", Model: modelcfg.Model{Provider: "openai-responses", ID: "fixture", APIKey: "fixture", BaseURL: srv.URL + "/v1"}}, func(r workerproto.Result) error {
				switch r.Kind {
				case "model_request":
					turns = append(turns, r.Turn)
				case "tool":
					if r.Status == "started" {
						tools++
					}
				case "model_retry":
					retries++
				case "model_reasoning_delta":
					if tc.name == "cancel" {
						cancel()
					}
					if tc.name == "new input" {
						inputs <- workerproto.Command{RunID: "stream", InputID: "new", Prompt: "New user instruction"}
					}
				}
				return nil
			}, inputs)
			if (err != nil) != tc.fail || !tc.fail && answer != "finished" || int(requests.Load()) != tc.calls || retries != 0 || len(turns) != tc.calls {
				t.Fatalf("answer=%q err=%v requests=%d retries=%d turns=%v", answer, err, requests.Load(), retries, turns)
			}
			switch tc.name {
			case "budget exhausted before output", "incomplete SSE event", "unfinished function call", "unfinished hosted action":
				if !errors.Is(err, io.ErrUnexpectedEOF) {
					t.Fatalf("expected unexpected EOF, got %v", err)
				}
			}
			if tc.name == "resume from tool result" && tools != 1 {
				t.Fatalf("tool started %d times", tools)
			}
			for i, turn := range turns {
				if turn != int32(i+1) {
					t.Fatalf("expected new turn for each continuation: %v", turns)
				}
			}
		})
	}
}
