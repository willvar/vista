package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"vista/internal/schedule"
	"vista/internal/store"
)

func TestScheduledStateIsScopedAndDoesNotBroadcastMessage(t *testing.T) {
	ctx := t.Context()
	db, err := store.Open(filepath.Join(t.TempDir(), "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	app := &App{store: db, ctx: ctx}
	previous := app.updates.snapshot()
	const prompt = "A private message used only for executing this task."
	req := httptest.NewRequest(http.MethodPost, "/api/schedules", strings.NewReader(`{"name":"Test","prompt":"`+prompt+`","rule":{"kind":"interval","timezone":"UTC","minutes":60}}`))
	w := httptest.NewRecorder()
	app.schedulesHTTP(w, req)
	if w.Code != http.StatusCreated || strings.Contains(w.Body.String(), prompt) {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	point, err := app.stateUpdateScoped(ctx, "", previous, map[string]bool{}, nil)
	if err != nil || point.Schedules != nil || point.Revisions["schedules"] <= previous.Revisions["schedules"] {
		t.Fatalf("unsubscribed state %+v %v", point, err)
	}
	point, err = app.stateUpdateScoped(ctx, "", previous, map[string]bool{"schedules": true}, nil)
	if err != nil || point.Schedules == nil || len(point.Schedules.Items) != 1 || point.Schedules.Items[0].Prompt != "" {
		t.Fatalf("subscribed state %+v %v", point, err)
	}
	w = httptest.NewRecorder()
	app.schedulesHTTP(w, httptest.NewRequest(http.MethodGet, "/api/schedules", nil))
	var snapshot scheduleSnapshot
	if err := json.Unmarshal(w.Body.Bytes(), &snapshot); err != nil || snapshot.Version != point.Schedules.Version || strings.Contains(w.Body.String(), prompt) {
		t.Fatalf("HTTP recovery %d %s %v", w.Code, w.Body.String(), err)
	}
	w = httptest.NewRecorder()
	app.schedulesHTTP(w, httptest.NewRequest(http.MethodGet, "/api/schedules/"+point.Schedules.Items[0].ID, nil))
	if w.Code != 200 || !strings.Contains(w.Body.String(), prompt) {
		t.Fatalf("on-demand editor %d %s", w.Code, w.Body.String())
	}
}

func TestScheduledMissingPinnedModelNeverCreatesSession(t *testing.T) {
	ctx := t.Context()
	db, err := store.Open(filepath.Join(t.TempDir(), "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	app := &App{store: db, ctx: ctx, started: time.Now().Add(-time.Minute)}
	now := time.Now().UnixMilli()
	item, err := db.SaveSchedule(ctx, store.Schedule{Name: "Pinned", Prompt: "Hello", ModelKey: "gone", Rule: schedule.Rule{Kind: "interval", Minutes: 60, Timezone: "UTC"}}, now)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.QueueScheduleNow(ctx, item.ID, "run", now); err != nil {
		t.Fatal(err)
	}
	if _, err := app.stepSchedules(); err != nil {
		t.Fatal(err)
	}
	list, err := db.ScheduleList(ctx)
	if err != nil || len(list) != 1 || list[0].Enabled || list[0].Blocked != "model" || list[0].Latest.State != "failed" {
		t.Fatalf("unexpected plan state %+v %v", list, err)
	}
	if sessions, err := db.List(ctx); err != nil || len(sessions) != 0 {
		t.Fatalf("missing model started a session %+v %v", sessions, err)
	}
}

func TestScheduleResultReadsOnlyOriginalReplies(t *testing.T) {
	ctx := t.Context()
	db, err := store.Open(filepath.Join(t.TempDir(), "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	app := &App{store: db, ctx: ctx}
	now := time.Now().UnixMilli()
	save := func(name string) store.Schedule {
		t.Helper()
		s, err := db.SaveSchedule(ctx, store.Schedule{Name: name, Prompt: "Private initial prompt", Rule: schedule.Rule{Kind: "interval", Minutes: 60, Timezone: "UTC"}}, now)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	item, other := save("Report"), save("Other")
	if err := db.QueueScheduleNow(ctx, item.ID, "request-1", now); err != nil {
		t.Fatal(err)
	}
	runs, _, err := db.ScheduleHistory(ctx, item.ID, 0)
	if err != nil || len(runs) != 1 {
		t.Fatalf("history: %+v, %v", runs, err)
	}
	path := "/api/schedules/" + item.ID + "/history/" + runs[0].ID + "/result"
	get := func(path string, want int) []byte {
		t.Helper()
		w := httptest.NewRecorder()
		app.schedulesHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
		if w.Code != want {
			t.Fatalf("GET %s: %d, want %d: %s", path, w.Code, want, w.Body.String())
		}
		if want == http.StatusOK && w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("result should be read on demand, not cached by intermediaries")
		}
		return w.Body.Bytes()
	}
	get("/api/schedules/"+other.ID+"/history/"+runs[0].ID+"/result", http.StatusNotFound)
	get(path+"?after=0", http.StatusBadRequest)
	if body := string(get(path, http.StatusOK)); !strings.Contains(body, `"replies":[]`) || strings.Contains(body, `"sessionId"`) {
		t.Fatalf("queued run: %s", body)
	}
	const session, run = "result-session", "initial-run"
	if _, err = db.BeginScheduledRun(ctx, item, runs[0], session, run, "input", "model", now); err != nil {
		t.Fatal(err)
	}
	const original = "## Original report\nThe complete reply is retained."
	if _, err = db.AppendModelDelta(ctx, session, run, 1, 0, original); err != nil {
		t.Fatal(err)
	}
	if _, err = db.FinishRun(ctx, session, run, "reply", "succeeded", "## Original report", store.ModelOutputRef{Turn: 1, Bytes: len(original)}); err != nil {
		t.Fatal(err)
	}
	if _, _, err = db.BeginRun(ctx, session, "later-run", "later-input", "Later question"); err != nil {
		t.Fatal(err)
	}
	if _, err = db.FinishRun(ctx, session, "later-run", "later-reply", "succeeded", "Later answer, not part of this occurrence"); err != nil {
		t.Fatal(err)
	}
	var result store.ScheduleRunResult
	body := get(path, http.StatusOK)
	if err := json.Unmarshal(body, &result); err != nil || result.Run.SessionID != session || len(result.Replies) != 1 || result.NextAfter != 0 || strings.Contains(string(body), "Private initial prompt") || strings.Contains(string(body), "Later answer") {
		t.Fatalf("result: %s (%v)", body, err)
	}
	if reply := result.Replies[0]; reply.ID != "reply" || reply.RunID != run || reply.OutputTurn != 1 || reply.OutputBytes != len(original) || reply.Content != "## Original report" {
		t.Fatalf("reply reference: %+v", reply)
	}
	if err = db.Delete(ctx, session); err != nil {
		t.Fatal(err)
	}
	if body := string(get(path, http.StatusOK)); !strings.Contains(body, `"replies":[]`) || strings.Contains(body, `"sessionId"`) {
		t.Fatalf("deleted conversation: %s", body)
	}
}
