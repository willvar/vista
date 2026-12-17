package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"vista/internal/agentconfig"
	"vista/internal/appdirs"
	modelcfg "vista/internal/model"
	"vista/internal/workerproto"
)

func TestGlobalInstructionsApplyOnNextRun(t *testing.T) {
	if len(systemPrompt) >= 1024 {
		t.Fatalf("built-in prompt grew beyond 1 KiB: %d bytes", len(systemPrompt))
	}
	configRoot := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", configRoot)
	configDir := filepath.Join(configRoot, "vista")
	if err := os.Mkdir(configDir, 0700); err != nil {
		t.Fatal(err)
	}
	stateDir := filepath.Join(configDir, "state")
	if err := os.Mkdir(stateDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := agentconfig.Write(stateDir, "Obsolete state-directory instructions."); err != nil {
		t.Fatal(err)
	}
	var seen []string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			Messages []struct {
				Role    string `json:"role"`
				Content string `json:"content"`
			} `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
			t.Error(err)
		}
		if len(input.Messages) == 0 || input.Messages[0].Role != "system" {
			t.Errorf("system message missing: %+v", input.Messages)
		} else {
			seen = append(seen, input.Messages[0].Content)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"Hi\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
	}))
	defer upstream.Close()
	runOnce := func() {
		t.Helper()
		command := workerproto.Command{RunID: "run-1", Prompt: "Hi", Model: modelcfg.Model{Provider: "openai-chat", ID: "test", BaseURL: upstream.URL, APIKey: "test"}}
		if answer, err := Run(context.Background(), command, func(workerproto.Result) error { return nil }); err != nil || answer != "Hi" {
			t.Fatalf("agent run: %q, %v", answer, err)
		}
	}
	runOnce()
	if err := agentconfig.Write(configDir, "Reply in Chinese."); err != nil {
		t.Fatal(err)
	}
	runOnce()
	if len(seen) != 2 || strings.Contains(seen[0], "Reply in Chinese.") || !strings.Contains(seen[1], "User's global instructions:\nReply in Chinese.") {
		t.Fatalf("instructions were not applied on the next run: %+v", seen)
	}
	settings, err := agentconfig.ReadSettings(configDir)
	if err != nil || settings.HTMLReplies {
		t.Fatalf("HTML replies must default to off: %v, %v", settings, err)
	}
	settings.HTMLReplies = true
	if err := agentconfig.WriteSettings(configDir, settings); err != nil {
		t.Fatal(err)
	}
	runOnce()
	settings.HTMLReplies = false
	if err := agentconfig.WriteSettings(configDir, settings); err != nil {
		t.Fatal(err)
	}
	runOnce()
	if len(seen) != 4 {
		t.Fatalf("model calls: %d", len(seen))
	}
	for i, prompt := range seen {
		if enabled := strings.Contains(prompt, "<!--vista:html--> and then write a static HTML fragment"); enabled != (i == 2) {
			t.Fatalf("unexpected HTML instruction in call %d: enabled=%v", i+1, enabled)
		}
		if i == 2 && (!strings.Contains(prompt, "width media queries") || !strings.Contains(prompt, "<!--vista:html-interactive-->") ||
			!strings.Contains(prompt, "do not set a fixed width or max-width on the outer wrapper") ||
			!strings.Contains(prompt, "Do not create or publish a separate HTML file unless the user explicitly asks") ||
			!strings.Contains(prompt, "Do not use this format for progress, tool arguments, structured questions or their options.")) {
			t.Fatal("enabled prompt did not scope responsive HTML to user-facing replies")
		}
		if i != 2 && (!strings.Contains(prompt, "Use Markdown for your final user-facing reply") || strings.Contains(prompt, "<!--vista:html-interactive-->")) {
			t.Fatal("disabled prompt did not request Markdown")
		}
		for _, rule := range []string{
			"For Git edits, default to a task-owned worktree and branch even for one agent.",
			"Read-only work needs none.",
			"Use simple diagrams, charts or annotated real screenshots if they clarify structure, flow, UI or trends.",
			"State the conclusion in text; skip visuals if text suffices.",
		} {
			if !strings.Contains(prompt, rule) {
				t.Errorf("model request omitted built-in guidance: %q", rule)
			}
		}
		if strings.Contains(prompt, "Obsolete state-directory instructions.") {
			t.Fatal("instructions were loaded from the state directory")
		}
	}
}

func TestRunScopePreservesHTMLReplyPreference(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "vista")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	ctx := appdirs.WithConfigDir(context.Background(), dir)
	settings := agentconfig.Settings{DelegationDepth: agentconfig.DefaultDelegationDepth, AutomaticTitles: true, HTMLReplies: true}
	if err := agentconfig.WriteSettings(dir, settings); err != nil {
		t.Fatal(err)
	}
	started, err := newRunScope(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	settings.HTMLReplies = false
	if err := agentconfig.WriteSettings(dir, settings); err != nil {
		t.Fatal(err)
	}
	next, err := newRunScope(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !started.htmlReplies || next.htmlReplies {
		t.Fatalf("format changed in a started execution or was not applied to the next: started=%v, next=%v", started.htmlReplies, next.htmlReplies)
	}
}
