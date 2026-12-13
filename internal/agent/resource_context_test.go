package agent

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	modelcfg "vista/internal/model"
	"vista/internal/provider"
	"vista/internal/resources"
	"vista/internal/store"
	"vista/internal/workerproto"
)

func resourcePNG(t *testing.T) []byte {
	t.Helper()
	data, err := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lN8AAAAASUVORK5CYII=")
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestResourceRequestsRetainOriginalsAcrossModelSwitchesAndReferenceOnlyCheckpoints(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	ctx := context.Background()
	original := resourcePNG(t)
	ref := putResourceFixture(t, original, "image/png")
	ref.Name = "细节.png"
	messages := []provider.ChatMessage{{Role: "system", Content: "instructions"}, {Role: "user", Content: "inspect", Resources: []resources.Ref{ref}}}
	messages[1] = messages[1].WithVisualInput(true)
	command := workerproto.Command{Model: modelcfg.Model{Provider: "openai-chat"}}
	for _, accepts := range []bool{true, false, true} {
		command.Model.ImageInput = &accepts
		request, err := materializeResources(ctx, command, messages)
		if err != nil {
			t.Fatal(err)
		}
		if accepts && (len(request[1].Images) != 1 || !bytes.Equal(request[1].Images[0].Data, original)) {
			t.Fatal("model switch lost original visual input")
		}
		if !accepts && (len(request[1].Images) != 0 || !strings.Contains(request[1].Content, "omitted from this request")) {
			t.Fatal("text-only model received images or no omission notice")
		}
		if messages[1].Content != "inspect" || len(messages[1].Images) != 0 || !reflect.DeepEqual(messages[1].Resources, []resources.Ref{ref}) {
			t.Fatal("request materialization mutated canonical context")
		}
		if _, err := saveContextCheckpoint(ctx, command, request); accepts && err == nil {
			t.Fatal("checkpoint accepted request-local image bytes")
		}
	}
	cp, err := saveContextCheckpoint(ctx, command, messages)
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(cp.Path)
	if err != nil || bytes.Contains(data, original) || bytes.Contains(data, []byte(base64.StdEncoding.EncodeToString(original))) || !bytes.Contains(data, []byte(ref.Hash)) {
		t.Fatalf("checkpoint must store the reference only: %v", err)
	}
	root, err := os.OpenRoot(filepath.Dir(cp.Path))
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	history, err := loadContextFile(root, cp.Path, command)
	if err != nil || len(history) != 1 || history[0].VisualInput() {
		t.Fatalf("checkpoint reactivated historical image: %+v %v", history, err)
	}
	request, err := materializeResources(ctx, command, history)
	if err != nil || len(request[0].Images) != 0 || !strings.Contains(request[0].Content, "use read_resource") {
		t.Fatalf("restored history automatically sent image bytes: %+v %v", request, err)
	}
}

func TestHistoricalResourceMetadataDoesNotReadTheOriginal(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	ref := resources.Ref{Hash: strings.Repeat("a", 64), Name: "historical.png", MediaType: "image/png", Bytes: 1 << 20}
	messages := []provider.ChatMessage{{Role: "user", Content: "Earlier image", Resources: []resources.Ref{ref}}}
	command := workerproto.Command{Model: modelcfg.Model{Provider: "openai-chat"}}
	request, err := materializeResources(context.Background(), command, messages)
	if err != nil || len(request[0].Images) != 0 || !strings.Contains(request[0].Content, ref.Hash) || !strings.Contains(request[0].Content, "use read_resource") {
		t.Fatalf("metadata request read a historical file: %+v %v", request, err)
	}
	if _, err := materializeResources(context.Background(), command, []provider.ChatMessage{messages[0].WithVisualInput(true)}); err == nil {
		t.Fatal("activated image did not read and validate its original")
	}
}

func TestCompactedHistoricalImageCanBeListedAndRereadWithoutAddingChatMessages(t *testing.T) {
	db, ctx := checkpointFixture(t)
	original := resourcePNG(t)
	old, _, err := db.BeginRunWithImages(ctx, "session", "old", "old-user", "Original picture. "+strings.Repeat("verified detail ", 300), []store.Image{{MediaType: "image/png", Name: "original.png", Data: original}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.FinishRun(ctx, "session", "old", "old-reply", "succeeded", "Saved findings."); err != nil {
		t.Fatal(err)
	}
	current, _, err := db.BeginRun(ctx, "session", "current", "current-user", "Look again")
	if err != nil {
		t.Fatal(err)
	}
	refs, err := db.MessageResources(ctx, "session", old.ID)
	if err != nil || len(refs) != 1 {
		t.Fatalf("original references: %+v %v", refs, err)
	}
	var requests int
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests++
		var input struct {
			Messages []struct {
				Role    string          `json:"role"`
				Content json.RawMessage `json:"content"`
			} `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
			t.Error(err)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		if requests == 1 {
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"read-image\",\"type\":\"function\",\"function\":{\"name\":\"read_resource\",\"arguments\":\"{\\\"hash\\\":\\\""+refs[0].Hash+"\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n")
		} else {
			last := input.Messages[len(input.Messages)-1]
			if last.Role != "user" || !bytes.Contains(last.Content, []byte(base64.StdEncoding.EncodeToString(original))) || input.Messages[len(input.Messages)-2].Role != "tool" {
				t.Errorf("resource tool did not send the original as visual input: %+v", last)
			}
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"Inspected original.\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
		}
	}))
	defer upstream.Close()
	command := workerproto.Command{SessionID: "session", RunID: "current", MessageSequence: current.Sequence, Prompt: "Look again", Model: modelcfg.Model{Provider: "openai-chat", ID: "fixture", BaseURL: upstream.URL, APIKey: "fixture"}}
	// Simulate the committed result of compaction, with the old attachment absent
	// from retained context. The session ownership is independent of this file.
	checkpoint, err := saveContextCheckpoint(ctx, command, []provider.ChatMessage{{Role: "system"}, {Role: "assistant", Content: executionSummaryPrefix + "Earlier image was inspected; use list_resources to retrieve it."}, {Role: "user", Content: "Look again"}})
	if err != nil {
		t.Fatal(err)
	}
	if err := persistCheckpoint(db, ctx, command, checkpoint); err != nil {
		t.Fatal(err)
	}
	loaded, err := loadConversationContext(ctx, command, 0)
	if err != nil || len(loaded) != 2 || len(loaded[0].Resources) != 0 {
		t.Fatalf("checkpoint did not omit historical image: %+v %v", loaded, err)
	}
	runtime := &toolRuntime{parent: command}
	listed, err := runtime.listResources(ctx, resourceCall("list_resources", `{}`))
	if err != nil || strings.Contains(listed, refs[0].Hash) {
		t.Fatalf("user input leaked into output listing: %s %v", listed, err)
	}
	var listing struct{ Resources []resourceLink }
	if err := json.Unmarshal([]byte(listed), &listing); err != nil || len(listing.Resources) != 0 {
		t.Fatalf("unexpected output listing: %s %v", listed, err)
	}
	before, _ := db.MessagesBefore(ctx, "session", 0, 20)
	answer, err := Run(ctx, command, func(workerproto.Result) error { return nil })
	if err != nil || answer != "Inspected original." || requests != 2 {
		t.Fatalf("reread execution: answer=%q requests=%d err=%v", answer, requests, err)
	}
	after, _ := db.MessagesBefore(ctx, "session", 0, 20)
	if !reflect.DeepEqual(before, after) {
		t.Fatal("resource reread created a fake user chat message")
	}
	if _, err := db.Create(ctx, "foreign", "other session"); err != nil {
		t.Fatal(err)
	}
	runtime.parent.SessionID = "foreign"
	if _, err := runtime.readResource(ctx, resourceCall("read_resource", `{"hash":"`+refs[0].Hash+`"}`)); err == nil {
		t.Fatal("resource read crossed session ownership")
	}
	runtime.parent = command
	accepts := false
	runtime.parent.Model.ImageInput = &accepts
	if _, err := runtime.readResource(ctx, resourceCall("read_resource", `{"hash":"`+refs[0].Hash+`"}`)); err == nil {
		t.Fatal("text-only model pretended to inspect the resource")
	}
}

func resourceCall(name, arguments string) provider.ToolCall {
	call := provider.ToolCall{ID: "resource", Type: "function"}
	call.Function.Name, call.Function.Arguments = name, arguments
	return call
}

func TestPublishLargeOutputRetainsReferenceWithoutActivatingModelInput(t *testing.T) {
	db, ctx := checkpointFixture(t)
	if _, _, err := db.BeginRunWithImages(ctx, "session", "publish-run", "input", "Deliver", nil); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "large.png")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.Write(resourcePNG(t)); err != nil {
		t.Fatal(err)
	}
	const size = resources.MaxImageBytes + 1
	if err = f.Truncate(size); err != nil {
		t.Fatal(err)
	}
	if err = f.Close(); err != nil {
		t.Fatal(err)
	}
	var output resources.Ref
	rt := &toolRuntime{parent: workerproto.Command{SessionID: "session", RunID: "publish-run"}, emit: func(result workerproto.Result) error {
		if result.Resource == nil || !result.ResourceOutput || result.ResourceStorage == nil {
			t.Fatalf("unexpected publication: %+v", result)
		}
		output = *result.Resource
		return db.AttachResource(ctx, "session", output, &result, *result.ResourceStorage)
	}}
	args, _ := json.Marshal(map[string]string{"path": path})
	published, err := rt.publishResource(ctx, resourceCall("publish_resource", string(args)))
	if err != nil || !output.ReferenceOnly || output.Bytes != size || !strings.Contains(published, output.Hash) {
		t.Fatalf("publication: %+v %v", output, err)
	}
	outputs, err := db.SessionOutputs(ctx, "session", "", 2)
	if err != nil || len(outputs) != 1 || outputs[0].Hash != output.Hash {
		t.Fatalf("outputs: %+v %v", outputs, err)
	}
	if !resources.ValidMessageRef(output) {
		t.Fatal("stored attachment was refused as a reference")
	}
	output.ReferenceOnly = false
	if resources.ValidMessageRef(output) {
		t.Fatal("storage size incorrectly used as direct image budget")
	}
}

func TestStageResourceRetainsOriginalOutsideTextOutput(t *testing.T) {
	db, ctx := checkpointFixture(t)
	original := resourcePNG(t)
	message, _, err := db.BeginRunWithImages(ctx, "session", "stage-run", "input", "Inspect", []store.Image{{MediaType: "image/png", Name: "original.png", Data: original}})
	if err != nil {
		t.Fatal(err)
	}
	refs, err := db.MessageResources(ctx, "session", message.ID)
	if err != nil || len(refs) != 1 {
		t.Fatalf("attachment references = %v, %v", refs, err)
	}
	var artifact workerproto.Artifact
	r := &toolRuntime{parent: workerproto.Command{SessionID: "session", RunID: "stage-run"}, emit: func(result workerproto.Result) error {
		if result.Kind == "artifact" && result.Status == "succeeded" {
			artifact = *result.Artifact
		}
		return nil
	}}
	raw, err := r.stageResource(ctx, resourceCall("stage_resource", `{"hash":"`+refs[0].Hash+`"}`))
	var result struct {
		Path, Name, MediaType, Hash string
		Bytes                       int64
	}
	if err != nil || json.Unmarshal([]byte(raw), &result) != nil {
		t.Fatalf("stage_resource: %s, %v", raw, err)
	}
	if result.Name != "original.png" || result.MediaType != "image/png" || result.Hash != refs[0].Hash || result.Bytes != int64(len(original)) || !strings.HasPrefix(filepath.Base(result.Path), "stage-") {
		t.Fatalf("staged metadata = %+v", result)
	}
	if !artifact.Complete || artifact.OutputPath != result.Path || artifact.Bytes != result.Bytes {
		t.Fatalf("managed artifact = %+v", artifact)
	}
	if contents, err := os.ReadFile(result.Path); err != nil || !bytes.Equal(contents, original) {
		t.Fatalf("staged bytes differ from original: %v", err)
	}
}

func TestReadResourceLocalOriginalIsRequestOnly(t *testing.T) {
	db, ctx := checkpointFixture(t)
	path := filepath.Join(t.TempDir(), "downloaded.png")
	data := resourcePNG(t)
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	var imported bool
	r := &toolRuntime{parent: workerproto.Command{SessionID: "session", Model: modelcfg.Model{Provider: "openai-chat"}}, emit: func(result workerproto.Result) error {
		imported = imported || result.Kind == "resource_import"
		return nil
	}}
	args, _ := json.Marshal(map[string]string{"path": path})
	result, err := r.readResource(ctx, resourceCall("read_resource", string(args)))
	if err != nil || imported || r.resourceInput == nil || !bytes.Equal(r.resourceInput.Data, data) || strings.Contains(result, "url") {
		t.Fatalf("not a transient read: %s %v", result, err)
	}
	refs, err := db.SessionResources(ctx, "session", "", 16)
	if err != nil || len(refs) != 0 {
		t.Fatalf("local read retained ownership: %v %v", refs, err)
	}
}

func TestMessageTextPagingAndCompaction(t *testing.T) {
	db, ctx := checkpointFixture(t)
	original := " \t" + strings.Repeat("界🙂", 20000) + strings.Repeat("<\x00", 11000) + strings.Repeat("\r\n", 2500) + " end \n"
	m, _, err := db.BeginRun(ctx, "session", "long", "old", original)
	if err != nil {
		t.Fatal(err)
	}
	refs, err := db.MessageResources(ctx, "session", m.ID)
	if err != nil || len(refs) != 1 {
		t.Fatalf("refs: %+v %v", refs, err)
	}
	ref := refs[0]
	cmd := workerproto.Command{SessionID: "session", RunID: "long", Model: modelcfg.Model{Provider: "openai-chat"}}
	user := (provider.ChatMessage{Role: "user", Content: m.Content, Resources: refs}).WithVisualInput(true)
	request, err := materializeResources(ctx, cmd, []provider.ChatMessage{user})
	if err != nil {
		t.Fatal(err)
	}
	instructions := request[0].Content
	if !strings.Contains(instructions, ref.Hash) || !strings.Contains(instructions, "full user request") || !strings.Contains(instructions, "byteOffset") || strings.Contains(instructions, "Visual content") || strings.Contains(instructions, "Attachment reference only") || len(instructions) > 2048 {
		t.Fatalf("model input: %.1300s", instructions)
	}
	ordinary := ref
	ordinary.MessageText = false
	attachment := (provider.ChatMessage{Role: "user", Resources: []resources.Ref{ordinary}}).ResourceText()
	if !strings.Contains(attachment, "Attachment reference only") || strings.Contains(attachment, "user request") {
		t.Fatalf("ordinary attachment promoted: %s", attachment)
	}
	// The upstream summary deliberately omits the hash. Recovery must not
	// depend on a summarizer reproducing either the hash or its provenance.
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		compactionResponse(w, []any{compactionText("Saved earlier findings.")})
	}))
	defer upstream.Close()
	msgs := []provider.ChatMessage{{Role: "system", Content: "rules"}, user, {Role: "assistant", Content: strings.Repeat("earlier detail ", 500)}, {Role: "user", Content: "continue"}}
	compact := newExecutionCompactor(msgs)
	next, changed, err := compact.compact(ctx, workerproto.Command{Action: "compact", RunID: "summary", Model: modelcfg.Model{Provider: "openai-responses", ID: "fixture", BaseURL: upstream.URL, APIKey: "fixture"}}, msgs, nil, func(workerproto.Result) error { return nil }, &runScope{}, 0)
	if err != nil || !changed {
		t.Fatalf("compaction: %v", err)
	}
	summary := next[compact.summaryIndex]
	if len(summary.Resources) != 1 || summary.Resources[0] != ref || !strings.Contains(summary.ResourceText(), "Earlier user request") {
		t.Fatalf("compacted ref: %+v", summary.Resources)
	}
	runtime := &toolRuntime{parent: cmd}
	var text strings.Builder
	for offset := 0; ; {
		raw, err := runtime.readFile(ctx, resourceCall("read_file", fmt.Sprintf(`{"hash":%q,"byteOffset":%d}`, ref.Hash, offset)))
		var page struct {
			Content            string
			Offset, NextOffset int
			Complete           bool
		}
		if err != nil || exceedsToolBudget(raw) || json.Unmarshal([]byte(raw), &page) != nil || page.Offset != offset {
			t.Fatalf("page at %d: %d bytes %v", offset, len(raw), err)
		}
		text.WriteString(page.Content)
		if page.Complete {
			break
		}
		if page.NextOffset <= offset || page.NextOffset != text.Len() {
			t.Fatalf("next offset %d at %d", page.NextOffset, offset)
		}
		offset = page.NextOffset
	}
	if text.String() != original {
		t.Fatalf("recovered %d of %d bytes", text.Len(), len(original))
	}
	runtime.parent.SessionID = "unrelated"
	if _, err := runtime.readFile(ctx, resourceCall("read_file", fmt.Sprintf(`{"hash":%q,"byteOffset":0}`, ref.Hash))); err == nil {
		t.Fatal("cross-session read")
	}
}
