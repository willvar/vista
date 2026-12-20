package launch

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"vista/internal/appdirs"
	"vista/internal/instance"
	"vista/internal/platform"
	"vista/internal/store"
	"vista/internal/workerproto"
)

// Run against the built application, including its real subprocess Workers.
// An explicit binary keeps ordinary unit tests free of builds and live state.
func TestNativeApplication(t *testing.T) {
	binary := os.Getenv("VISTA_TEST_BINARY")
	if binary == "" {
		t.Skip("set VISTA_TEST_BINARY to the application executable")
	}
	binary, err := filepath.Abs(binary)
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", root)
	t.Setenv("APPDATA", root)
	t.Setenv("HOME", root)
	t.Setenv("VISTA_NO_BROWSER", "1")
	config, err := appdirs.Config()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(config, 0700); err != nil {
		t.Fatal(err)
	}
	status := fmt.Sprintf(`{"nextCheckAt":%q}`, time.Now().Add(24*time.Hour).UTC().Format(time.RFC3339))
	if err := os.WriteFile(filepath.Join(config, "model-catalog-status.json"), []byte(status), 0600); err != nil {
		t.Fatal(err)
	}
	var shellEvidence, runtimeEvidence, delegationEvidence, childToolEvidence, reportEvidence atomic.Bool
	completionStarted, resumeCompletion := make(chan struct{}), make(chan struct{})
	resume := sync.OnceFunc(func() { close(resumeCompletion) })
	var holdCompletion sync.Once
	cancelWaiting := make(chan struct{}, 1)
	restartWaiting := make(chan string, 4)
	releaseRestartChild := make(chan struct{})
	var restartEvidence, savedChildRequests, unfinishedChildRequests atomic.Int32
	const savedTaskPrefix = "Gather restart findings for "
	const unfinishedTaskPrefix = "Finish remaining work for "
	const savedReport = "Saved restart findings."
	const waitingForChild = "Waiting for the unfinished delegation."
	const discoveredModel = "platform-discovered"
	var delayInventory atomic.Bool
	inventoryRequested, inventoryReady := make(chan struct{}, 1), make(chan struct{})
	releaseInventory := sync.OnceFunc(func() { close(inventoryReady) })
	longTask := strings.Repeat("界", workerproto.MaxPromptBytes/3)
	longTask += strings.Repeat("x", workerproto.MaxPromptBytes-len(longTask))
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/models" {
			if delayInventory.Load() {
				select {
				case inventoryRequested <- struct{}{}:
				default:
				}
				select {
				case <-inventoryReady:
				case <-r.Context().Done():
					return
				}
			}
			fmt.Fprintf(w, `{"data":[{"id":"platform-fixture","input_modalities":["text"],"supports_tools":true},{"id":%q,"input_modalities":["text"],"supports_tools":true}]}`, discoveredModel)
			return
		}
		var request struct {
			Model    string
			Messages []struct {
				Role, Content string
				ToolCallID    string `json:"tool_call_id"`
			}
			Tools []json.RawMessage
		}
		if r.URL.Path != "/v1/chat/completions" || json.NewDecoder(r.Body).Decode(&request) != nil || len(request.Messages) == 0 {
			http.Error(w, "unexpected model request", 400)
			return
		}
		// Completion notices may follow a user input at the same decision
		// boundary. The fixture must handle that input rather than treating
		// the trailing runtime evidence as the entire request.
		isRuntimeNotice := func(role, content string) bool {
			return role == "user" && (strings.HasPrefix(content, "Runtime completion event.") || strings.HasPrefix(content, "Vista service restart."))
		}
		last := request.Messages[len(request.Messages)-1]
		if isRuntimeNotice(last.Role, last.Content) && strings.Contains(last.Content, `"kind":"job"`) {
			// Hold the automatic continuation so the next lifecycle prompt
			// deterministically exercises input delivery during an active run.
			holdCompletion.Do(func() {
				close(completionStarted)
				select {
				case <-resumeCompletion:
				case <-r.Context().Done():
				}
			})
		}
		for i := len(request.Messages) - 1; i >= 0; i-- {
			if request.Messages[i].Role != "system" && !isRuntimeNotice(request.Messages[i].Role, request.Messages[i].Content) {
				last = request.Messages[i]
				break
			}
		}
		original, completed, delegated := "", false, false
		var restartNotice workerproto.RuntimeEvent
		savedReports := 0
		for _, message := range request.Messages {
			if message.Role == "user" && !isRuntimeNotice(message.Role, message.Content) {
				original, completed, delegated, savedReports = message.Content, false, false, 0
				restartNotice = workerproto.RuntimeEvent{}
			}
			// Windows shell startup can yield the initial tool reply. Match the
			// actual terminal output to the expected call in either delivery path.
			output := ""
			callID := "call_" + original
			if message.Role == "tool" {
				if message.ToolCallID == callID {
					output = message.Content
				}
				delegated = delegated || message.ToolCallID == callID+"-unfinished"
			} else if isRuntimeNotice(message.Role, message.Content) {
				_, payload, ok := strings.Cut(message.Content, "\n")
				var event workerproto.RuntimeEvent
				if ok && json.Unmarshal([]byte(payload), &event) == nil {
					switch {
					case event.Kind == "tool" && event.SourceID == callID:
						output = event.Content
					case event.Kind == "agent" && event.SourceID == "main/"+callID+"-saved" && event.Content == savedReport:
						savedReports++
					case event.Kind == "service_restart":
						restartNotice = event
					}
				}
			}
			if strings.Contains(output, "Vista 中文") && strings.Contains(output, `"exitCode":7`) {
				completed = true
			}
		}
		if original == "shell-check" && completed {
			shellEvidence.Store(true)
		}
		if original == "cancel-check" && last.Role == "tool" {
			// The shell has yielded. Hold the following model turn so the
			// queued message cannot reach another decision before cancellation.
			select {
			case cancelWaiting <- struct{}{}:
			default:
			}
			<-r.Context().Done()
			return
		}
		if prompt, blocked := strings.CutPrefix(original, unfinishedTaskPrefix); blocked {
			unfinishedChildRequests.Add(1)
			select {
			case restartWaiting <- prompt:
			default:
			}
			select {
			case <-r.Context().Done():
			case <-releaseRestartChild:
			}
			return
		}
		if last.Role == "user" && strings.HasPrefix(last.Content, "provider-error-") {
			message := strings.Repeat("upstream failure ", 1000)
			if last.Content == "provider-error-unicode" {
				message = strings.Repeat("上游返回较长的错误详情。", 1000)
			}
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]string{"message": message}})
			return
		}
		delta := map[string]any{"content": "Platform verified."}
		finish := "stop"
		packet := func(index int, id, name string, input any) map[string]any {
			args, _ := json.Marshal(input)
			return map[string]any{"index": index, "id": id, "type": "function", "function": map[string]any{"name": name, "arguments": string(args)}}
		}
		toolCall := func(name string, input any) {
			id := "call_" + last.Content
			if len(id) > 256 {
				id = "call_fixture"
			}
			delta = map[string]any{"tool_calls": []any{packet(0, id, name, input)}}
			finish = "tool_calls"
		}
		switch {
		case strings.HasPrefix(original, savedTaskPrefix):
			savedChildRequests.Add(1)
			delta["content"] = savedReport
		case strings.HasPrefix(original, "resume-") && restartNotice.Kind == "service_restart":
			if !completed {
				t.Error("restart lost a completed tool result")
			}
			want := fmt.Sprintf("%q (interrupted): %q", "main/call_"+original+"-unfinished", unfinishedTaskPrefix+original)
			if savedReports != 1 || !strings.Contains(restartNotice.Content, want) || strings.Contains(restartNotice.Content, "main/call_"+original+"-saved") {
				t.Errorf("restart handoff: %d retained reports, notice %q, want %q", savedReports, restartNotice.Content, want)
			}
			if original == "resume-restart" && request.Model != discoveredModel {
				t.Errorf("restart replaced the manually selected model: %q", request.Model)
			}
			restartEvidence.Add(1)
			delta["content"] = "Restart continuation verified."
		case strings.HasPrefix(original, "resume-") && completed:
			switch {
			case !delegated:
				delta = map[string]any{"tool_calls": []any{
					packet(0, "call_"+original+"-saved", "delegate", map[string]any{"task": savedTaskPrefix + original}),
					packet(1, "call_"+original+"-unfinished", "delegate", map[string]any{"task": unfinishedTaskPrefix + original}),
				}}
				finish = "tool_calls"
			case savedReports == 1:
				// A reply checkpoint commits this text before waiting for the required child.
				delta["content"] = waitingForChild
			default:
				delta["content"] = ""
			}
		case last.Role == "user" && last.Content == "long-finish-reason":
			finish = strings.Repeat("upstream-reason-", 100)
		case len(request.Tools) > 0:
			for _, message := range request.Messages {
				if message.Role == "system" && strings.HasPrefix(message.Content, "Runtime completion event.") {
					t.Error("runtime completion acquired system authority")
				}
				if isRuntimeNotice(message.Role, message.Content) && strings.Contains(message.Content, `"kind":"agent"`) {
					reportEvidence.Store(true)
				}
				if message.Role == "system" && strings.Contains(message.Content, "Runtime OS: "+runtime.GOOS+"; shell: "+platform.ShellName()) {
					runtimeEvidence.Store(true)
				}
				if message.Role == "tool" && strings.Contains(message.Content, "unsupported tool") {
					childToolEvidence.Store(true)
				}
			}
			if last.Role == "tool" && !completed && (original == "shell-check" || strings.HasPrefix(original, "resume-")) {
				// A running receipt is not a result or a reason to issue the same
				// command again. Let the worker deliver the terminal event.
				delta["content"] = ""
			} else if last.Role == "user" && last.Content == longTask {
				delegationEvidence.Store(true)
				// An unsupported call must return a tool error, including when
				// the child prefix extends a maximum-length provider tool name.
				toolCall(strings.Repeat("a", 128), map[string]any{})
			} else if last.Role == "user" {
				name, script := "shell", "printf 'Vista 中文'; exit 7"
				if runtime.GOOS == "windows" {
					script = "Write-Output 'Vista 中文'; exit 7"
				}
				if strings.HasPrefix(last.Content, "resume-") {
					path := filepath.Join(root, last.Content+".effects")
					if runtime.GOOS == "windows" {
						script = "Add-Content -LiteralPath '" + strings.ReplaceAll(path, "'", "''") + "' -Value 'completed'; " + script
					} else {
						script = "printf 'completed\\n' >> '" + strings.ReplaceAll(path, "'", "'\\''") + "'; " + script
					}
				}
				if strings.HasPrefix(last.Content, "background-") || last.Content == "cancel-check" {
					script = applicationSleepCommand(filepath.Join(root, last.Content+".pid"))
					if strings.HasPrefix(last.Content, "background-") {
						name = "start_background"
						script = strings.Repeat("# 中文🙂\n", 600) + script
					}
				}
				input := map[string]any{"directory": root, "command": script}
				if name == "shell" {
					input["timeoutSeconds"] = 60
				}
				if last.Content == "delegation-check" {
					name, input = "delegate", map[string]any{"task": longTask}
				}
				toolCall(name, input)
			}
		}
		w.Header().Set("Content-Type", "text/event-stream")
		chunk, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"delta": delta, "finish_reason": finish}}, "usage": map[string]int{"prompt_tokens": 100, "completion_tokens": 10, "total_tokens": 110}})
		fmt.Fprintf(w, "data: %s\n\ndata: [DONE]\n\n", chunk)
	}))
	defer func() { close(releaseRestartChild); releaseInventory(); resume(); model.Close() }()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	listener.Close()
	t.Setenv("VISTA_PORT", strconv.Itoa(port))
	cli := func(args ...string) (string, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 35*time.Second)
		defer cancel()
		output, err := exec.CommandContext(ctx, binary, args...).CombinedOutput()
		return string(output), err
	}
	t.Cleanup(func() {
		if output, err := cli("stop"); err != nil {
			t.Errorf("cleanup stop: %v %s", err, output)
		}
		if t.Failed() {
			for _, name := range []string{"server.log", "worker.log"} {
				data, _ := os.ReadFile(filepath.Join(config, "state", name))
				t.Logf("%s:\n%s", name, data)
			}
		}
	})
	if output, err := cli("start"); err != nil {
		t.Fatalf("start: %v %s", err, output)
	}
	endpoint := fmt.Sprintf("http://127.0.0.1:%d", port)
	api := func(method, path string, input, output any) {
		t.Helper()
		var body io.Reader
		if input != nil {
			encoded, _ := json.Marshal(input)
			body = bytes.NewReader(encoded)
		}
		req, _ := http.NewRequest(method, endpoint+"/api"+path, body)
		req.Header.Set("Content-Type", "application/json")
		client := http.Client{Timeout: 15 * time.Second}
		response, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		data, _ := io.ReadAll(response.Body)
		if response.StatusCode < 200 || response.StatusCode >= 300 {
			t.Fatalf("%s %s: HTTP %d %s", method, path, response.StatusCode, data)
		}
		if output != nil && json.Unmarshal(data, output) != nil {
			t.Fatalf("invalid JSON from %s: %s", path, data)
		}
	}
	if expected := os.Getenv("VISTA_TEST_VERSION"); expected != "" {
		var status struct{ Version, BinaryHash string }
		api("GET", "/status", nil, &status)
		if status.Version != expected || status.BinaryHash != os.Getenv("VISTA_TEST_BINARY_SHA256") {
			t.Fatalf("unexpected running archive: version=%q sha256=%s", status.Version, status.BinaryHash)
		}
	}
	var instanceBefore instance.Info
	instanceBefore, err = instance.Read(filepath.Join(config, "state"))
	if err != nil {
		t.Fatal(err)
	}
	if output, err := cli("start"); err != nil {
		t.Fatalf("duplicate start: %v %s", err, output)
	}
	if after, _ := instance.Read(filepath.Join(config, "state")); after.PID != instanceBefore.PID {
		t.Fatal("duplicate start launched another Server")
	}
	if output, err := cli("serve"); err == nil || !strings.Contains(output, "already running") {
		t.Fatalf("instance lock did not reject duplicate server: %v %s", err, output)
	}
	indexResponse, err := http.Get(endpoint + "/")
	if err != nil {
		t.Fatal(err)
	}
	indexData, err := io.ReadAll(indexResponse.Body)
	indexResponse.Body.Close()
	if err != nil || indexResponse.StatusCode != http.StatusOK {
		t.Fatal("WebUI index is unavailable", err)
	}
	paths := []string{"/"}
	for _, match := range regexp.MustCompile(`(?:src|href)="(/assets/[^"\s]+)"`).FindAllSubmatch(indexData, -1) {
		paths = append(paths, string(match[1]))
	}
	if len(paths) < 3 {
		t.Fatal("WebUI index does not reference JavaScript and styles")
	}
	for _, path := range paths {
		response, err := http.Get(endpoint + path)
		if err != nil {
			t.Fatal(err)
		}
		data, _ := io.ReadAll(response.Body)
		response.Body.Close()
		if response.StatusCode != 200 || len(data) == 0 {
			t.Fatalf("WebUI asset %s is unavailable", path)
		}
	}
	// Persist and replace configuration through the same APIs as the WebUI.
	api("POST", "/provider-config", map[string]any{"name": "Platform fixture", "providerId": "custom", "provider": "openai-chat", "credentialMode": "none", "baseUrl": model.URL + "/v1", "ids": []string{"platform-fixture"}}, nil)
	findModelKey := func(id string) string {
		var catalog struct{ Models []struct{ Key, ID string } }
		api("GET", "/models", nil, &catalog)
		for _, model := range catalog.Models {
			if model.ID == id {
				return model.Key
			}
		}
		return ""
	}
	// Discovery also exposes a second model. Explicitly choose the fixture
	// anchor rather than depending on the sole-visible-model default.
	fixtureKey := findModelKey("platform-fixture")
	if fixtureKey == "" {
		t.Fatal("the fixture's configured model is missing")
	}
	var instructionVersion struct{ InstructionsSHA256 string }
	api("GET", "/agent-settings", nil, &instructionVersion)
	for _, text := range []string{"First preference.", "Verified preference."} {
		api("PUT", "/agent-settings", map[string]any{"instructions": text, "expectedSha256": instructionVersion.InstructionsSHA256, "delegationEnabled": false}, &instructionVersion)
		if len(instructionVersion.InstructionsSHA256) != 64 {
			t.Fatal("instruction write did not return its committed version")
		}
	}
	var session store.Session
	api("POST", "/sessions", map[string]string{"title": "platform check"}, &session)
	sessionPath := "/sessions/" + session.ID
	waitForEvent := func(description string, matches func(store.Event) bool) store.Event {
		t.Helper()
		deadline := time.Now().Add(15 * time.Second)
		var after int64
		for time.Now().Before(deadline) {
			var events []store.Event
			api("GET", sessionPath+"/event-page?after="+strconv.FormatInt(after, 10), nil, &events)
			for _, event := range events {
				after = event.Sequence
				if matches(event) {
					return event
				}
			}
			time.Sleep(25 * time.Millisecond)
		}
		t.Fatalf("did not see %s (read through event %d)", description, after)
		return store.Event{}
	}
	waitRun := func(runID, status string) store.Event {
		t.Helper()
		return waitForEvent("finish of run "+runID, func(event store.Event) bool {
			var data struct{ RunID, Status string }
			if event.Kind != "run_finished" || json.Unmarshal(event.Data, &data) != nil || data.RunID != runID {
				return false
			}
			if data.Status != status {
				t.Fatalf("run status=%s, want %s: %s", data.Status, status, event.Data)
			}
			return true
		})
	}
	submit := func(prompt string) string {
		t.Helper()
		var run struct {
			RunID string
			Input *store.QueuedInput
			Event store.Event
		}
		api("POST", sessionPath+"/messages", map[string]string{"content": prompt, "modelKey": fixtureKey}, &run)
		if prompt == "background-close" {
			resume()
			if run.Input == nil {
				t.Fatal("background continuation did not keep the session available for input")
			}
		}
		if run.RunID != "" {
			return run.RunID
		}
		if run.Input == nil {
			t.Fatalf("submission %q returned neither a run nor an input", prompt)
		}
		after := run.Event.Sequence
		deadline := time.Now().Add(15 * time.Second)
		for time.Now().Before(deadline) {
			var events []store.Event
			api("GET", sessionPath+"/event-page?after="+strconv.FormatInt(after, 10), nil, &events)
			for _, event := range events {
				after = event.Sequence
				var delivered struct{ ID, RunID string }
				if event.Kind == "input_delivered" && json.Unmarshal(event.Data, &delivered) == nil && delivered.ID == run.Input.ID && delivered.RunID != "" {
					return delivered.RunID
				}
			}
			time.Sleep(25 * time.Millisecond)
		}
		t.Fatalf("input %s for %q was not delivered", run.Input.ID, prompt)
		return ""
	}
	waitRun(submit("shell-check"), "succeeded")
	if !shellEvidence.Load() || !runtimeEvidence.Load() {
		t.Fatalf("model missed shell evidence=%v or runtime context=%v", shellEvidence.Load(), runtimeEvidence.Load())
	}
	// Cover the complete delegate registration/ACK, child request, terminal
	// progress and report collection path with the largest permitted prompt.
	api("PUT", "/agent-settings", map[string]any{"delegationEnabled": true}, nil)
	workerPID := func() int {
		var status struct {
			WorkerMetrics []struct {
				SessionID string
				PID       int
			}
		}
		api("GET", "/status", nil, &status)
		for _, worker := range status.WorkerMetrics {
			if worker.SessionID == session.ID {
				return worker.PID
			}
		}
		t.Fatal("session Worker missing")
		return 0
	}
	beforeDelegation := workerPID()
	delegatedRun := submit("delegation-check")
	waitRun(delegatedRun, "succeeded")
	if !delegationEvidence.Load() || !childToolEvidence.Load() || !reportEvidence.Load() || workerPID() != beforeDelegation {
		t.Fatalf("long delegation: prompt=%v, tool=%v, report=%v, worker unchanged=%v", delegationEvidence.Load(), childToolEvidence.Load(), reportEvidence.Load(), workerPID() == beforeDelegation)
	}
	var after int64
	childStates := map[string]int{}
	for {
		var events []store.Event
		api("GET", sessionPath+"/event-page?after="+strconv.FormatInt(after, 10), nil, &events)
		if len(events) == 0 {
			break
		}
		for _, event := range events {
			after = event.Sequence
			var result workerproto.Result
			if event.Kind != "agent_task" || json.Unmarshal(event.Data, &result) != nil || result.RunID != delegatedRun || result.Depth != 1 {
				continue
			}
			if result.Task == nil || result.Task.Title != longTask {
				t.Fatalf("invalid persisted child progress: %+v", result.Task)
			}
			childStates[result.Task.Status]++
		}
	}
	if childStates["started"] != 1 || childStates["succeeded"] != 1 || len(childStates) != 2 {
		t.Fatalf("incomplete child lifecycle: %v", childStates)
	}
	for _, prompt := range []string{"provider-error-ascii", "provider-error-unicode"} {
		waitRun(submit(prompt), "failed")
		waitRun(submit("shell-check"), "succeeded")
		if workerPID() != beforeDelegation {
			t.Fatal("upstream error replaced the Worker instead of failing only its run")
		}
	}
	waitRun(submit("long-finish-reason"), "failed")
	if workerPID() != beforeDelegation {
		t.Fatal("malformed upstream metadata replaced the Worker")
	}
	waitPID := func(prompt string) int {
		t.Helper()
		path := filepath.Join(root, prompt+".pid")
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			data, err := os.ReadFile(path)
			pid, _ := strconv.Atoi(strings.TrimSpace(string(data)))
			if err == nil && pid > 0 {
				return pid
			}
			time.Sleep(25 * time.Millisecond)
		}
		t.Fatalf("shell child for %q did not start", prompt)
		return 0
	}
	waitGone := func(pid int) {
		t.Helper()
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			if !platform.IsAlive(pid) {
				return
			}
			if runtime.GOOS == "linux" {
				data, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
				if err != nil || strings.Contains(string(data), ") Z ") {
					return
				}
			}
			time.Sleep(25 * time.Millisecond)
		}
		t.Fatalf("child %d survived stop", pid)
	}
	runID := submit("cancel-check")
	child := waitPID("cancel-check")
	select {
	case <-cancelWaiting:
	case <-time.After(12 * time.Second):
		t.Fatal("cancellation fixture did not reach the held model turn")
	}
	var oldQueue struct{ Input store.QueuedInput }
	api("POST", sessionPath+"/messages", map[string]any{"content": "keep this old input paused"}, &oldQueue)
	if oldQueue.Input.ID == "" {
		t.Fatal("old task input was not queued")
	}
	api("POST", sessionPath+"/cancel", nil, nil)
	waitRun(runID, "interrupted")
	waitGone(child)
	assertOldInputPaused := func() {
		t.Helper()
		var snapshot store.ConversationSnapshot
		api("GET", sessionPath+"/snapshot", nil, &snapshot)
		for _, input := range snapshot.QueuedInputs {
			if input.ID == oldQueue.Input.ID && input.Status == "paused" && snapshot.Session.InputQueuePaused {
				return
			}
		}
		t.Fatal("original pending input did not remain paused")
	}
	assertOldInputPaused()
	var discoveredKey string
	for deadline := time.Now().Add(6 * time.Second); time.Now().Before(deadline); time.Sleep(25 * time.Millisecond) {
		if discoveredKey = findModelKey(discoveredModel); discoveredKey != "" {
			break
		}
	}
	if discoveredKey == "" {
		t.Fatal("the fixture's discovery-only model never appeared")
	}
	for _, action := range []string{"restart", "crash"} {
		prompt := "resume-" + action
		before := restartEvidence.Load()
		beforeSaved, beforeUnfinished := savedChildRequests.Load(), unfinishedChildRequests.Load()
		var interrupted string
		if action == "restart" {
			var run struct{ RunID string }
			api("POST", sessionPath+"/messages", map[string]string{"content": prompt, "modelKey": discoveredKey}, &run)
			if run.RunID == "" {
				t.Fatal("the delayed-discovery task did not start")
			}
			interrupted = run.RunID
		} else {
			interrupted = submit(prompt)
		}
		select {
		case waiting := <-restartWaiting:
			if waiting != prompt {
				t.Fatalf("held wrong task: %s", waiting)
			}
		case <-time.After(15 * time.Second):
			t.Fatal("unfinished delegation did not reach the model")
		}
		waitForEvent("main waiting for the unfinished delegation", func(event store.Event) bool {
			var message store.Message
			return event.Kind == "message" && json.Unmarshal(event.Data, &message) == nil && message.RunID == interrupted && message.Content == waitingForChild
		})
		if action == "crash" {
			info, err := instance.Read(filepath.Join(config, "state"))
			if err != nil {
				t.Fatal(err)
			}
			process, err := os.FindProcess(info.PID)
			if err != nil {
				t.Fatal(err)
			}
			if err := process.Kill(); err != nil {
				t.Fatal(err)
			}
			process.Release()
			if output, err := cli("start"); err != nil {
				t.Fatalf("start after crash: %v %s", err, output)
			}
		} else {
			delayInventory.Store(true)
			if output, err := cli("restart"); err != nil {
				t.Fatalf("restart active task: %v %s", err, output)
			}
		}
		finished := waitRun(interrupted, "interrupted")
		var result struct{ Reason string }
		if err := json.Unmarshal(finished.Data, &result); err != nil || result.Reason != "Execution interrupted by service shutdown" {
			t.Fatalf("%s recorded the wrong interruption reason: %s (%v)", action, finished.Data, err)
		}
		if action == "restart" {
			select {
			case <-inventoryRequested:
			case <-time.After(3 * time.Second):
				t.Fatal("restarted server did not request the custom inventory")
			}
			if findModelKey(discoveredModel) != "" || restartEvidence.Load() != before {
				t.Fatal("the interrupted task resumed before its saved model was discovered")
			}
			t.Log("Restart stayed ready without the custom inventory; now release discovery without a new message")
			releaseInventory()
		}
		deadline := time.Now().Add(15 * time.Second)
		var snapshot struct {
			Session  store.Session
			Messages []store.Message
		}
		for time.Now().Before(deadline) {
			api("GET", sessionPath+"/snapshot", nil, &snapshot)
			if !snapshot.Session.Executing && len(snapshot.Messages) > 0 && snapshot.Messages[len(snapshot.Messages)-1].Content == "Restart continuation verified." {
				break
			}
			time.Sleep(25 * time.Millisecond)
		}
		if restartEvidence.Load() != before+1 || snapshot.Session.Executing || len(snapshot.Messages) == 0 || snapshot.Messages[len(snapshot.Messages)-1].Content != "Restart continuation verified." {
			t.Fatalf("task did not resume exactly once: evidence=%d snapshot=%+v", restartEvidence.Load()-before, snapshot)
		}
		assertOldInputPaused()
		inputs := 0
		for _, message := range snapshot.Messages {
			if message.Role == "user" && message.Content == prompt {
				inputs++
			}
		}
		effects, err := os.ReadFile(filepath.Join(root, prompt+".effects"))
		if err != nil || strings.TrimSpace(string(effects)) != "completed" || inputs != 1 {
			t.Fatalf("restart replayed input or tool effects: inputs=%d effects=%q error=%v", inputs, effects, err)
		}
		if saved, unfinished := savedChildRequests.Load()-beforeSaved, unfinishedChildRequests.Load()-beforeUnfinished; saved != 1 || unfinished != 1 {
			t.Fatalf("%s replayed a delegation: saved requests=%d, unfinished requests=%d", action, saved, unfinished)
		}
		waitTask := func(suffix string) *workerproto.AgentTask {
			id := "main/call_" + prompt + suffix
			var task *workerproto.AgentTask
			waitForEvent("terminal delegation "+id, func(event store.Event) bool {
				var progress workerproto.Result
				if event.Kind != "agent_task" || json.Unmarshal(event.Data, &progress) != nil || progress.RunID != interrupted || progress.Task == nil || progress.Task.ID != id || progress.Task.Status == "started" {
					return false
				}
				task = progress.Task
				return true
			})
			return task
		}
		if task := waitTask("-unfinished"); task.Status != "interrupted" || task.InterruptedBy != "service_restart" || task.Title != unfinishedTaskPrefix+prompt || task.Report != nil {
			t.Fatalf("%s rewrote or lost the unfinished delegation: %+v", action, task)
		}
		saved := waitTask("-saved")
		if saved.Status != "succeeded" || saved.Report == nil || saved.Report.RunID != interrupted {
			t.Fatalf("%s lost the saved delegation: %+v", action, saved)
		}
		var report store.ModelOutputPage
		api("GET", fmt.Sprintf("%s/runs/%s/model-output?turn=%d", sessionPath, interrupted, saved.Report.Turn), nil, &report)
		if !report.Complete || report.Content != savedReport {
			t.Fatalf("%s lost saved report text: %+v", action, report)
		}
	}
	api("DELETE", sessionPath+"/inputs/"+oldQueue.Input.ID, nil, nil)
	for _, action := range []string{"stop", "close", "restart", "crash"} {
		t.Logf("background lifecycle: %s", action)
		prompt := "background-" + action
		waitRun(submit(prompt), "succeeded")
		child := waitPID(prompt)
		var jobs []store.Job
		api("GET", sessionPath+"/jobs", nil, &jobs)
		var active store.Job
		for _, job := range jobs {
			if job.Status == "running" {
				active = job
			}
		}
		if active.ID == "" {
			t.Fatal("background job was lost at the reply boundary")
		}
		if len(active.Command) > workerproto.MaxCommandPreviewBytes || !strings.Contains(active.Command, "Command preview truncated.") {
			t.Fatalf("invalid persisted long-command preview: %d bytes", len(active.Command))
		}
		if active.ExpiresAt != "" {
			t.Fatalf("background job acquired an implicit deadline: %+v", active)
		}
		api("GET", sessionPath+"/jobs/"+active.ID+"/output", nil, new(map[string]any))
		switch action {
		case "stop":
			api("POST", sessionPath+"/jobs/"+active.ID+"/stop", nil, nil)
			select {
			case <-completionStarted:
			case <-time.After(10 * time.Second):
				t.Fatal("background exit did not trigger an automatic continuation")
			}
		case "close":
			api("POST", sessionPath+"/close", nil, nil)
			api("POST", sessionPath+"/open", nil, nil)
		case "restart":
			if output, err := cli("restart"); err != nil {
				t.Fatalf("restart: %v %s", err, output)
			}
		case "crash":
			info, err := instance.Read(filepath.Join(config, "state"))
			if err != nil {
				t.Fatal(err)
			}
			server, err := os.FindProcess(info.PID)
			if err != nil {
				t.Fatal(err)
			}
			if err := server.Kill(); err != nil {
				t.Fatal(err)
			}
			server.Release()
			if output, err := cli("start"); err != nil {
				t.Fatalf("crash recovery: %v %s", err, output)
			}
		}
		waitGone(child)
	}
	var settings struct{ Instructions string }
	api("GET", "/agent-settings", nil, &settings)
	if settings.Instructions != "Verified preference." {
		t.Fatal("settings did not survive restart")
	}
	if output, err := cli("status"); err != nil || !strings.Contains(output, `"state": "running"`) {
		t.Fatalf("status: %v %s", err, output)
	}
	if output, err := cli("stop"); err != nil {
		t.Fatalf("stop: %v %s", err, output)
	}
	if output, err := cli("status"); err != nil || !strings.Contains(output, "stopped") {
		t.Fatalf("status after stop: %v %s", err, output)
	}
}

func applicationSleepCommand(path string) string {
	quote := func(s string) string { return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'" }
	prefix := ""
	if runtime.GOOS == "windows" {
		quote = func(s string) string { return "'" + strings.ReplaceAll(s, "'", "''") + "'" }
		prefix = "& "
	}
	return prefix + quote(os.Args[0]) + " " + quote("-test.run=^TestApplicationSleepHelper$") + " '--' '--vista-sleep-helper' " + quote(path)
}

func TestApplicationSleepHelper(t *testing.T) {
	args := os.Args
	if len(args) < 3 || args[len(args)-2] != "--vista-sleep-helper" {
		return
	}
	if err := os.WriteFile(args[len(args)-1], []byte(strconv.Itoa(os.Getpid())), 0600); err != nil {
		os.Exit(2)
	}
	for {
		time.Sleep(time.Hour)
	}
}
