package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"vista/internal/resources"
	"vista/internal/store"
)

func TestMessageTextDraftHTTPAndInterjection(t *testing.T) {
	app, session := inputQueueFixture(t)
	app.models = modelCatalog{Default: "test", Models: []configuredModel{{Key: "test", Provider: "openai-chat", ID: "test", APIKey: "mock"}}}
	request := func(method, path string, value any, code int) []byte {
		t.Helper()
		body, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		w := httptest.NewRecorder()
		r := httptest.NewRequest(method, path, bytes.NewReader(body))
		switch {
		case strings.HasPrefix(path, "/api/drafts/"):
			app.drafts(w, r)
		case path == "/messages":
			app.submitMessage(w, r, session)
		default:
			app.inputQueue(w, r, session, strings.Split(strings.TrimPrefix(path, "/inputs/"), "/"))
		}
		if w.Code != code {
			t.Fatalf("%s %s returned %d: %.150s", method, path, w.Code, w.Body.String())
		}
		return w.Body.Bytes()
	}
	text := "  \t" + strings.Repeat("界\r\n\x00", 25000) + "end  \n"
	quote, err := json.Marshal(map[string]any{"items": []map[string]any{{"id": 1, "role": "user", "text": text}}, "nextId": 2})
	if err != nil {
		t.Fatal(err)
	}
	draft := store.Draft{Text: text, Quote: quote}
	saved := request("PUT", "/api/drafts/home", draft, 200)
	var got store.Draft
	if err := json.Unmarshal(saved, &got); err != nil || got.Text != text || got.Revision != 1 || len(got.Images) != 0 || got.TextRef == nil || !got.TextRef.MessageText || !bytes.Equal(got.Quote, quote) {
		t.Fatalf("save text=%d quote=%d ref=%+v err=%v", len(got.Text), len(got.Quote), got.TextRef, err)
	}
	request("PUT", "/api/drafts/home", draft, 409)
	if !bytes.Equal(saved, request("GET", "/api/drafts/home", nil, 200)) {
		t.Fatal("draft did not round-trip")
	}
	send := map[string]any{"content": text, "draft": store.DraftVersion{Key: "home", Revision: 1}}
	send["images"] = []resources.Ref{*got.TextRef}
	request("POST", "/messages", send, 400)
	delete(send, "images")
	accepted := request("POST", "/messages", send, 202)
	var queued struct {
		Input store.QueuedInput
		Event store.Event
	}
	if err := json.Unmarshal(accepted, &queued); err != nil || !queued.Input.MessageText || queued.Input.ImageCount != 1 || len(queued.Event.Data) > 4096 || len(accepted) > 8192 {
		t.Fatalf("queue message marker=%v len=%d err=%v", queued.Input.MessageText, len(accepted), err)
	}
	if clear, err := app.store.Draft(t.Context(), "home"); err != nil || clear.Revision != 2 || clear.Text != "" || len(clear.Quote) != 0 || clear.TextRef != nil {
		t.Fatalf("draft consumption: %v", err)
	}
	path := "/inputs/" + queued.Input.ID
	var editor struct {
		Input  store.QueuedInput
		Images []resources.Ref
	}
	if err := json.Unmarshal(request("GET", path+"/draft", nil, 200), &editor); err != nil || editor.Input.Content != text || len(editor.Images) != 0 || editor.Input.ImageCount != 0 {
		t.Fatalf("edit: %v", err)
	}
	edited := text + "tail "
	updated := request("PATCH", path, map[string]string{"content": edited}, 200)
	if len(updated) > 8192 {
		t.Fatalf("oversized update: %d", len(updated))
	}
	if err := json.Unmarshal(request("POST", path+"/withdraw", nil, 200), &editor); err != nil || editor.Input.Content != edited || len(editor.Images) != 0 || editor.Input.ImageCount != 0 {
		t.Fatalf("withdraw: %v", err)
	}
	request("POST", "/messages", map[string]string{"content": " \t "}, 400)
	inline := " " + strings.Repeat("<", 65534) + "\n"
	result := request("POST", "/messages", map[string]string{"content": inline}, 202)
	var boundary struct{ Input store.QueuedInput }
	if err := json.Unmarshal(result, &boundary); err != nil || boundary.Input.Content != inline || boundary.Input.ImageCount != 0 {
		t.Fatalf("64 KiB inline: %v", err)
	}
	if input, err := app.pullInterjection(t.Context(), session, "run"); err != nil || input == nil || input.Prompt != inline || len(input.Images) != 0 {
		t.Fatalf("inline delivery: %v", err)
	}
	paths := []string{filepath.Join(t.TempDir(), "file.txt")}
	encoded, _ := json.Marshal(paths)
	joined := inline + "\n\nLocal file attachments (read with tools if needed): " + string(encoded)
	request("POST", "/messages", map[string]any{"content": inline, "attachmentPaths": paths}, 202)
	command, err := app.pullInterjection(t.Context(), session, "run")
	if err != nil || command == nil || len(command.Images) != 1 || !command.Images[0].MessageText || command.Images[0].Bytes != int64(len(joined)) || len(command.Prompt) > 1024 {
		t.Fatalf("joined delivery: %v", err)
	}
	entry, err := app.store.HistoryMessage(t.Context(), session, command.MessageSequence)
	if err != nil {
		t.Fatal(err)
	}
	restore, err := app.messageDraft(t.Context(), session, entry.ID)
	if err != nil || restore.Message.Content != joined || len(restore.Images) != 0 {
		t.Fatalf("restore: %v", err)
	}
}

func TestMessageTextHTTPTransportLimit(t *testing.T) {
	app, session := inputQueueFixture(t)
	w := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/messages", nil)
	request.ContentLength = maxUserRequestBytes + 1
	app.submitMessage(w, request, session)
	if w.Code != 413 || !strings.Contains(w.Body.String(), "attach") {
		t.Fatalf("transport: %d %.120s", w.Code, w.Body.String())
	}
}
