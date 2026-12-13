package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"vista/internal/store"
	"vista/internal/workerproto"
)

func TestAcceptedCancelPreventsPendingDispatch(t *testing.T) {
	app, sessionID := inputQueueFixture(t)
	sink := &contextNoticeAckSink{beforeWrite: func([]byte) error { return nil }}
	app.workers[sessionID] = &worker{input: sink}
	response := httptest.NewRecorder()
	app.session(response, httptest.NewRequest(http.MethodPost, "/api/sessions/"+sessionID+"/cancel", nil))
	if response.Code != http.StatusAccepted {
		t.Fatalf("cancel: %d %s", response.Code, response.Body.String())
	}
	if err := app.dispatchWorker(app.ctx, sessionID, workerproto.Command{RunID: "run", Prompt: "work"}); err != nil {
		t.Fatal(err)
	}
	if sink.Len() != 0 {
		t.Fatalf("canceled run sent to Worker: %s", sink.String())
	}
	if _, err := app.store.RunningRunID(app.ctx, sessionID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("run still active: %v", err)
	}
	messages, err := app.store.MessagesBefore(app.ctx, sessionID, 0, 10)
	if err != nil || len(messages) != 1 || messages[0].Role != "user" {
		t.Fatalf("saved input: %+v %v", messages, err)
	}
}

func TestDispatchedRunReceivesCancellationInOrder(t *testing.T) {
	app, sessionID := inputQueueFixture(t)
	sink := &contextNoticeAckSink{beforeWrite: func([]byte) error { return nil }}
	app.workers[sessionID] = &worker{input: sink}
	if err := app.dispatchWorker(app.ctx, sessionID, workerproto.Command{Action: "run", RunID: "run"}); err != nil {
		t.Fatal(err)
	}
	if err := app.cancelRun(app.ctx, sessionID, "run"); err != nil {
		t.Fatal(err)
	}
	decoder := json.NewDecoder(sink)
	for _, action := range []string{"run", "cancel"} {
		var cmd workerproto.Command
		if err := decoder.Decode(&cmd); err != nil || cmd.Action != action || cmd.RunID != "run" {
			t.Fatalf("command order: %+v %v", cmd, err)
		}
	}
}

func TestAcceptedSendDispatchesAfterHTTPDisconnect(t *testing.T) {
	app, sessionID := inputQueueFixture(t)
	if _, err := app.store.FinishRun(app.ctx, sessionID, "run", "", "interrupted", "fixture"); err != nil {
		t.Fatal(err)
	}
	app.configDir = t.TempDir()
	app.models = modelCatalog{Default: "test", Models: []configuredModel{{Key: "test", Provider: "openai-chat", ID: "test", BaseURL: "http://127.0.0.1:1/v1", APIKey: "mock"}}}
	show := true
	if _, err := app.store.PatchPreferences(app.ctx, store.PreferencesPatch{ShowUnrecognizedModels: &show}); err != nil {
		t.Fatal(err)
	}
	sink := &imageCommandSink{}
	w := &worker{input: sink}
	app.workers[sessionID] = w
	changed, leave, ok := app.updates.subscribe()
	if !ok {
		t.Fatal("could not observe accepted message")
	}
	defer leave()
	ctx, disconnect := context.WithCancel(t.Context())
	response := httptest.NewRecorder()
	request := httptest.NewRequestWithContext(ctx, http.MethodPost, "/messages", strings.NewReader(`{"content":"keep this send","modelKey":"test"}`))
	w.runMu.Lock() // Hold dispatch until after the message event is committed.
	done := make(chan struct{})
	go func() {
		defer close(done)
		app.submitMessage(response, request, sessionID)
	}()
	select {
	case <-changed:
	case <-done:
		disconnect()
		w.runMu.Unlock()
		t.Fatalf("send not accepted: %d %s", response.Code, response.Body.String())
	case <-time.After(5 * time.Second):
		disconnect()
		w.runMu.Unlock()
		<-done
		t.Fatal("message was not committed")
	}
	disconnect()
	w.runMu.Unlock()
	<-done
	app.background.Wait()
	var command workerproto.Command
	if err := json.NewDecoder(sink).Decode(&command); err != nil || command.SessionID != sessionID || command.Prompt != "keep this send" {
		t.Fatalf("accepted send did not reach its Worker: session=%q run=%q: %v; response %d %s", command.SessionID, command.RunID, err, response.Code, response.Body.String())
	}
	messages, err := app.store.MessagesBefore(app.ctx, sessionID, 0, 10)
	if err != nil || len(messages) != 2 || messages[1].RunID != command.RunID {
		t.Fatalf("saved messages: %+v %v", messages, err)
	}
}
