package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"vista/internal/appdirs"
	"vista/internal/debugconfig"
	modelcfg "vista/internal/model"
	"vista/internal/modeltrace"
	"vista/internal/store"
	"vista/internal/workerproto"
)

func setWorkspaceDebugForTest(t *testing.T, configDir string, enabled bool) {
	t.Helper()
	current, err := debugconfig.Read(configDir)
	if err != nil {
		t.Fatalf("read debug config: %v", err)
	}
	if _, err := debugconfig.Save(configDir, debugconfig.Config{Enabled: enabled, Revision: current.Revision}); err != nil {
		t.Fatalf("save debug config: %v", err)
	}
}

func newDiagWorkspace(t *testing.T) (configDir, stateDir, sessionID string) {
	t.Helper()
	configDir = t.TempDir()
	if err := os.Chmod(configDir, 0700); err != nil {
		t.Fatal(err)
	}
	stateDir = filepath.Join(configDir, "state")
	if err := os.MkdirAll(stateDir, 0700); err != nil {
		t.Fatal(err)
	}
	db, err := store.Open(filepath.Join(stateDir, "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	sessionID = uuid.NewString()
	if _, err := db.Create(context.Background(), sessionID, "diag workspace"); err != nil {
		t.Fatal(err)
	}
	return configDir, stateDir, sessionID
}

func TestDelegatedChildSamplesWorkspaceDebugModeOnDispatch(t *testing.T) {
	t.Run("off to on captures child without altering active parent", func(t *testing.T) {
		configDir, stateDir, sessionID := newDiagWorkspace(t)
		ctx, cancel := context.WithTimeout(appdirs.WithConfigDir(context.Background(), configDir), 15*time.Second)
		defer cancel()

		var parentTurns atomic.Int32
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var request struct{ Messages []workerproto.Message }
			if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
				t.Error(err)
				http.Error(w, "bad request", http.StatusBadRequest)
				return
			}
			user := ""
			for _, message := range request.Messages {
				if message.Role == "user" && !runtimeNoticeOnWire(message.Role, message.Content) {
					user = message.Content
				}
			}
			if user == "child after enable" {
				continuationAnswer(w, "child enabled ok")
				return
			}
			if parentTurns.Add(1) == 1 {
				setWorkspaceDebugForTest(t, configDir, true)
				continuationEvent(w, mcpToolEvent("child-on", "delegate", `{"task":"child after enable"}`))
				return
			}
			for _, message := range request.Messages {
				if runtimeNoticeOnWire(message.Role, message.Content) && strings.Contains(message.Content, "child enabled ok") {
					continuationAnswer(w, "parent done")
					return
				}
			}
			continuationAnswer(w, "waiting for child report")
		}))
		defer upstream.Close()

		runID := uuid.NewString()
		command := workerproto.Command{
			SessionID: sessionID,
			RunID:     runID,
			Prompt:    "parent off to on",
			Debug:     false,
			Model:     modelcfg.Model{Provider: "openai-chat", ID: "scripted", BaseURL: upstream.URL, APIKey: "synthetic"},
		}
		var diagMu sync.Mutex
		emittedIDs := map[string]bool{}
		answer, err := Run(ctx, command, func(result workerproto.Result) error {
			if result.Kind == "model_diagnostic" {
				diagMu.Lock()
				emittedIDs[result.DiagnosticID] = true
				diagMu.Unlock()
			}
			return nil
		})
		if err != nil || answer != "parent done" {
			t.Fatalf("off->on run failed: answer=%q err=%v", answer, err)
		}
		records, err := modeltrace.List(stateDir, sessionID, runID)
		if err != nil {
			t.Fatalf("list diagnostics: %v", err)
		}
		if len(records) != 1 {
			t.Fatalf("expected exactly 1 child diagnostic record (parent stays off), got %d: %+v", len(records), records)
		}
		if records[0].TaskID != "main/child-on" || records[0].Purpose != "conversation" {
			t.Fatalf("unexpected child diagnostic scope: %+v", records[0])
		}
		if !emittedIDs[records[0].ID] {
			t.Fatalf("missing model_diagnostic emission for %s", records[0].ID)
		}
	})

	t.Run("on to off skips new child while keeping active parent and in-flight child untouched", func(t *testing.T) {
		configDir, stateDir, sessionID := newDiagWorkspace(t)
		setWorkspaceDebugForTest(t, configDir, true)
		ctx, cancel := context.WithTimeout(appdirs.WithConfigDir(context.Background(), configDir), 15*time.Second)
		defer cancel()

		inflightStarted := make(chan struct{})
		releaseInflight := make(chan struct{})
		var startedOnce, releaseOnce sync.Once
		var parentTurns atomic.Int32

		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var request struct{ Messages []workerproto.Message }
			if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
				t.Error(err)
				http.Error(w, "bad request", http.StatusBadRequest)
				return
			}
			user := ""
			for _, message := range request.Messages {
				if message.Role == "user" && !runtimeNoticeOnWire(message.Role, message.Content) {
					user = message.Content
				}
			}
			switch user {
			case "inflight child":
				startedOnce.Do(func() { close(inflightStarted) })
				select {
				case <-releaseInflight:
					continuationAnswer(w, "inflight child ok")
				case <-r.Context().Done():
				}
				return
			case "child after disable":
				releaseOnce.Do(func() { close(releaseInflight) })
				continuationAnswer(w, "child disabled ok")
				return
			}
			switch parentTurns.Add(1) {
			case 1:
				continuationEvent(w, mcpToolEvent("child-inflight", "delegate", `{"task":"inflight child"}`))
				return
			case 2:
				select {
				case <-inflightStarted:
				case <-r.Context().Done():
					return
				}
				setWorkspaceDebugForTest(t, configDir, false)
				continuationEvent(w, mcpToolEvent("child-off", "delegate", `{"task":"child after disable"}`))
				return
			}
			var gotInflight, gotOff bool
			for _, message := range request.Messages {
				if !runtimeNoticeOnWire(message.Role, message.Content) {
					continue
				}
				gotInflight = gotInflight || strings.Contains(message.Content, "inflight child ok")
				gotOff = gotOff || strings.Contains(message.Content, "child disabled ok")
			}
			if gotInflight && gotOff {
				continuationAnswer(w, "parent done")
				return
			}
			continuationAnswer(w, "waiting for child reports")
		}))
		defer upstream.Close()
		defer releaseOnce.Do(func() { close(releaseInflight) })

		runID := uuid.NewString()
		command := workerproto.Command{
			SessionID: sessionID,
			RunID:     runID,
			Prompt:    "parent on to off",
			Debug:     true,
			Model:     modelcfg.Model{Provider: "openai-chat", ID: "scripted", BaseURL: upstream.URL, APIKey: "synthetic"},
		}
		var diagMu sync.Mutex
		emittedIDs := map[string]bool{}
		answer, err := Run(ctx, command, func(result workerproto.Result) error {
			if result.Kind == "model_diagnostic" {
				diagMu.Lock()
				emittedIDs[result.DiagnosticID] = true
				diagMu.Unlock()
			}
			return nil
		})
		if err != nil || answer != "parent done" {
			t.Fatalf("on->off run failed: answer=%q err=%v", answer, err)
		}
		records, err := modeltrace.List(stateDir, sessionID, runID)
		if err != nil {
			t.Fatalf("list diagnostics: %v", err)
		}
		byTask := map[string]int{}
		for _, rec := range records {
			byTask[rec.TaskID]++
			if !emittedIDs[rec.ID] {
				t.Errorf("missing model_diagnostic emission for %s (%s)", rec.ID, rec.TaskID)
			}
		}
		if byTask["main"] == 0 {
			t.Fatalf("expected active parent turns to keep capturing diagnostics: %+v", byTask)
		}
		if byTask["main/child-inflight"] != 1 {
			t.Fatalf("expected in-flight child started before toggle off to capture 1 diagnostic: %+v", byTask)
		}
		if byTask["main/child-off"] != 0 {
			t.Fatalf("expected child dispatched after toggle off to omit diagnostics, got %+v", byTask)
		}
	})

	t.Run("workspace isolation ignores another workspace debug setting", func(t *testing.T) {
		configDir, stateDir, sessionID := newDiagWorkspace(t)
		otherDir := t.TempDir()
		if err := os.Chmod(otherDir, 0700); err != nil {
			t.Fatal(err)
		}
		setWorkspaceDebugForTest(t, otherDir, true)
		ctx, cancel := context.WithTimeout(appdirs.WithConfigDir(context.Background(), configDir), 15*time.Second)
		defer cancel()

		var parentTurns atomic.Int32
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var request struct{ Messages []workerproto.Message }
			if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
				t.Error(err)
				http.Error(w, "bad request", http.StatusBadRequest)
				return
			}
			user := ""
			for _, message := range request.Messages {
				if message.Role == "user" && !runtimeNoticeOnWire(message.Role, message.Content) {
					user = message.Content
				}
			}
			if user == "isolated child" {
				continuationAnswer(w, "isolated child ok")
				return
			}
			if parentTurns.Add(1) == 1 {
				continuationEvent(w, mcpToolEvent("child-iso", "delegate", `{"task":"isolated child"}`))
				return
			}
			for _, message := range request.Messages {
				if runtimeNoticeOnWire(message.Role, message.Content) && strings.Contains(message.Content, "isolated child ok") {
					continuationAnswer(w, "parent done")
					return
				}
			}
			continuationAnswer(w, "waiting")
		}))
		defer upstream.Close()

		runID := uuid.NewString()
		command := workerproto.Command{
			SessionID: sessionID,
			RunID:     runID,
			Prompt:    "parent isolated",
			Debug:     false,
			Model:     modelcfg.Model{Provider: "openai-chat", ID: "scripted", BaseURL: upstream.URL, APIKey: "synthetic"},
		}
		answer, err := Run(ctx, command, func(workerproto.Result) error { return nil })
		if err != nil || answer != "parent done" {
			t.Fatalf("isolated run failed: answer=%q err=%v", answer, err)
		}
		records, err := modeltrace.List(stateDir, sessionID, runID)
		if err != nil || len(records) != 0 {
			t.Fatalf("expected zero diagnostics when only another workspace enabled debug: %+v %v", records, err)
		}
	})
}
