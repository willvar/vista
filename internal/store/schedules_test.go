package store

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"vista/internal/question"
	"vista/internal/schedule"
)

func newScheduledStore(t *testing.T) (*Store, Schedule) {
	t.Helper()
	db, err := Open(filepath.Join(t.TempDir(), "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	item, err := db.SaveSchedule(t.Context(), Schedule{Name: "Report", Prompt: "  Read the report.\n", Rule: schedule.Rule{Kind: "interval", Minutes: 5, Timezone: "UTC"}}, time.Now().Add(-5*time.Minute).UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	return db, item
}

func beginScheduledStoreRun(t *testing.T, db *Store, item Schedule) (ScheduleRun, Message) {
	t.Helper()
	ctx, now := t.Context(), time.Now().UnixMilli()
	// A manual request and the timer see the same due slot. The timer wins
	// regardless of which actor reaches the Store transaction first.
	got := make(chan error, 2)
	go func() { got <- db.QueueScheduleNow(ctx, item.ID, "manual-key", now) }()
	go func() { _, err := db.StageSchedule(ctx, item.ID, now); got <- err }()
	busy := 0
	for range 2 {
		if err := <-got; errors.Is(err, ErrScheduleBusy) {
			busy++
		} else if err != nil {
			t.Fatal(err)
		}
	}
	if busy != 1 {
		t.Fatalf("manual/timer conflict: %d", busy)
	}
	_, runs, _, err := db.ScheduleWork(ctx, now)
	if err != nil || len(runs) != 1 {
		t.Fatalf("work: %+v %v", runs, err)
	}
	m, err := db.BeginScheduledRun(ctx, item, runs[0], "occurrence-session", "occurrence-run", "first-input", "my-model", now)
	if err != nil {
		t.Fatal(err)
	}
	if m.Role != "user" || m.Content != item.Prompt || m.Sequence == 0 {
		t.Fatalf("not an ordinary intact user message: %+v", m)
	}
	if _, err := db.BeginScheduledRun(ctx, item, runs[0], "duplicate-session", "duplicate-run", "duplicate-message", "my-model", now); !errors.Is(err, ErrScheduleChanged) {
		t.Fatalf("duplicate launch: %v", err)
	}
	return runs[0], m
}

func TestScheduledQuestionKeepsSessionAndPlanOpen(t *testing.T) {
	db, item := newScheduledStore(t)
	occurrence, m := beginScheduledStoreRun(t, db, item)
	ctx := t.Context()
	qs := []question.Question{{Question: "Which file?", Options: []question.Option{{Label: "First"}, {Label: "Second"}}}}
	pending := &PendingReply{CallID: "ask", Kind: "question", Content: question.Format(qs), Questions: qs}
	if _, err := db.FinishRunWithPending(ctx, m.SessionID, m.RunID, "question-message", "succeeded", pending.Content, pending); err != nil {
		t.Fatal(err)
	}
	snap, err := db.ScheduleList(ctx)
	if err != nil || len(snap) != 1 || !snap[0].Enabled || snap[0].Prompt != "" || snap[0].Latest == nil || snap[0].Latest.State != "succeeded" {
		t.Fatalf("scheduled question snapshot: %+v %v", snap, err)
	}
	if staged, err := db.StageSchedule(ctx, item.ID, snap[0].NextAt); err != nil || !staged {
		t.Fatalf("pending answer stopped the next slot: %v %v", staged, err)
	}
	session, err := db.Get(ctx, m.SessionID)
	if err != nil || !session.Open || session.Pending == nil {
		t.Fatalf("pending session not retained: %+v %v", session, err)
	}
	if _, _, err := db.BeginRun(ctx, m.SessionID, "answer-run", "answer", "First", "my-model"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.FinishRun(ctx, m.SessionID, "answer-run", "answer-output", "succeeded", "Done"); err != nil {
		t.Fatal(err)
	}
	session, err = db.Get(ctx, m.SessionID)
	if err != nil || !session.Open || session.Pending != nil {
		t.Fatalf("follow-up did not leave an ordinary open session: %+v %v", session, err)
	}
	history, _, err := db.ScheduleHistory(ctx, item.ID, 0)
	if err != nil || len(history) != 2 || history[0].State != "queued" || history[1].ID != occurrence.ID ||
		history[1].RunID != m.RunID || history[1].State != "succeeded" || history[1].FinishedAt != snap[0].Latest.FinishedAt {
		t.Fatalf("follow-up changed the trigger history: %+v %v", history, err)
	}
}

func TestScheduledRestartUsesOrdinaryRecovery(t *testing.T) {
	db, item := newScheduledStore(t)
	run, m := beginScheduledStoreRun(t, db, item)
	ctx := t.Context()
	if _, err := db.Create(ctx, "normal", "Normal"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := db.BeginRun(ctx, "normal", "normal-run", "normal-in", "Normal input", "my-model"); err != nil {
		t.Fatal(err)
	}
	if err := db.PrepareRestart(ctx); err != nil {
		t.Fatal(err)
	}
	if err := db.RecoverExecutions(ctx); err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]bool{"normal": true, m.SessionID: true} {
		got, err := db.HasPendingRuntimeEvents(ctx, id)
		if err != nil || got != want {
			t.Fatalf("pending %s=%v (%v), want %v", id, got, err, want)
		}
	}
	history, _, err := db.ScheduleHistory(ctx, item.ID, 0)
	if err != nil || len(history) != 1 || history[0].State != "interrupted" || history[0].ID != run.ID {
		t.Fatalf("recovered history: %+v %v", history, err)
	}
	cur, err := db.Schedule(ctx, item.ID)
	if err != nil || !cur.Enabled || cur.Blocked != "" {
		t.Fatalf("recovered schedule: %+v %v", cur, err)
	}
}

func TestRestartDoesNotResumeLegacyScheduledStop(t *testing.T) {
	db, item := newScheduledStore(t)
	occurrence, m := beginScheduledStoreRun(t, db, item)
	ctx := t.Context()
	if _, err := execSQL(ctx, db.orm, "UPDATE schedule_runs SET stop_reason='stopped' WHERE id=?", occurrence.ID); err != nil {
		t.Fatal(err)
	}
	if err := db.RecoverExecutions(ctx); err != nil {
		t.Fatal(err)
	}
	if pending, err := db.HasPendingRuntimeEvents(ctx, m.SessionID); err != nil || pending {
		t.Fatalf("an explicitly stopped legacy Run became resumable: %v %v", pending, err)
	}
}

func TestScheduledManualAndNaturalHistory(t *testing.T) {
	db, item := newScheduledStore(t)
	ctx := t.Context()
	future := time.Now().Add(time.Hour).UTC().Truncate(time.Minute)
	item.Rule = schedule.Rule{Kind: "once", At: future.Format("2006-01-02T15:04"), Timezone: "UTC"}
	item, err := db.SaveSchedule(ctx, item, time.Now().UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UnixMilli()
	for range 2 {
		if err := db.QueueScheduleNow(ctx, item.ID, "same-request", now); err != nil {
			t.Fatal(err)
		}
	}
	history, _, err := db.ScheduleHistory(ctx, item.ID, 0)
	if err != nil || len(history) != 1 || !history[0].Manual {
		t.Fatalf("manual duplicate: %+v %v", history, err)
	}
	if err := db.CancelQueuedScheduleRun(ctx, item.ID, history[0].ID, now); err != nil {
		t.Fatal(err)
	}
	cur, err := db.Schedule(ctx, item.ID)
	if err != nil || !cur.Enabled || cur.NextAt != item.NextAt {
		t.Fatalf("manual moved schedule: %+v %v", cur, err)
	}
	changed, err := db.StageSchedule(ctx, item.ID, future.Add(schedule.Grace+time.Millisecond).UnixMilli())
	if err != nil || !changed {
		t.Fatalf("stage expired: %v %v", changed, err)
	}
	history, _, err = db.ScheduleHistory(ctx, item.ID, 0)
	if err != nil || len(history) != 2 || history[0].State != "missed" {
		t.Fatalf("missed one-shot: %+v %v", history, err)
	}
	// A different Profile database never sees either the definitions or runs.
	other, err := Open(filepath.Join(t.TempDir(), "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	if rows, err := other.ScheduleList(context.Background()); err != nil || len(rows) != 0 {
		t.Fatalf("profile leak: %+v %v", rows, err)
	}
}

func TestRecoverLegacyScheduledQuestionWithoutEnablingItsPlan(t *testing.T) {
	db, item := newScheduledStore(t)
	occurrence, m := beginScheduledStoreRun(t, db, item)
	ctx := t.Context()
	qs := []question.Question{{Question: "Continue?", Options: []question.Option{{Label: "Yes"}, {Label: "No"}}}}
	pending := &PendingReply{CallID: "ask", Kind: "question", Content: question.Format(qs), Questions: qs}
	if _, err := db.FinishRunWithPending(ctx, m.SessionID, m.RunID, "question-message", "succeeded", pending.Content, pending); err != nil {
		t.Fatal(err)
	}
	if _, err := execSQL(ctx, db.orm, "UPDATE schedule_runs SET state='waiting_reply', finished_at=0, close_pending=1 WHERE id=?", occurrence.ID); err != nil {
		t.Fatal(err)
	}
	if err := blockSchedule(db.orm.WithContext(ctx), item.ID, "question"); err != nil {
		t.Fatal(err)
	}
	if err := db.RecoverExecutions(ctx); err != nil {
		t.Fatal(err)
	}
	history, _, err := db.ScheduleHistory(ctx, item.ID, 0)
	if err != nil || len(history) != 1 || history[0].State != "succeeded" || history[0].FinishedAt < history[0].StartedAt {
		t.Fatalf("legacy history: %+v %v", history, err)
	}
	session, err := db.Get(ctx, m.SessionID)
	if err != nil || !session.Open || session.Pending == nil {
		t.Fatalf("legacy pending session: %+v %v", session, err)
	}
	plan, err := db.Schedule(ctx, item.ID)
	if err != nil || plan.Enabled {
		t.Fatalf("legacy paused plan: %+v %v", plan, err)
	}
	if err := db.QueueScheduleNow(ctx, item.ID, "new-manual", time.Now().UnixMilli()); err != nil {
		t.Fatalf("legacy state blocked a new trigger: %v", err)
	}
}

func TestScheduledDailyStagesAtTheConfiguredSecond(t *testing.T) {
	ctx := t.Context()
	db, err := Open(filepath.Join(t.TempDir(), "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	before := time.Date(2030, 1, 1, 9, 30, 0, 0, time.UTC).UnixMilli()
	at := before + 15*time.Second.Milliseconds()
	item, err := db.SaveSchedule(ctx, Schedule{Name: "Seconds", Prompt: "hello", Rule: schedule.Rule{Kind: "daily", Time: "09:30:15", Timezone: "UTC"}}, before)
	if err != nil || item.NextAt != at {
		t.Fatalf("saved next: %d, %v", item.NextAt, err)
	}
	if due, runs, wake, err := db.ScheduleWork(ctx, at-1); err != nil || len(due) != 0 || len(runs) != 0 || wake != at {
		t.Fatalf("before second: %v %v %d %v", due, runs, wake, err)
	}
	if changed, err := db.StageSchedule(ctx, item.ID, at); err != nil || !changed {
		t.Fatalf("stage at second: %v %v", changed, err)
	}
	if _, runs, _, err := db.ScheduleWork(ctx, at); err != nil || len(runs) != 1 || runs[0].DueAt != at || runs[0].Slot != "calendar/2030-01-01T09:30:15" {
		t.Fatalf("incorrect scheduled occurrence: %+v %v", runs, err)
	}
}

func TestScheduleResultPaginatesSavedReplies(t *testing.T) {
	db, plan := newScheduledStore(t)
	occurrence, first := beginScheduledStoreRun(t, db, plan)
	ctx := t.Context()
	for turn := int32(1); turn <= 9; turn++ {
		body := fmt.Sprintf("Saved reply %d", turn)
		if _, err := db.AppendModelDelta(ctx, first.SessionID, first.RunID, turn, 0, body); err != nil {
			t.Fatal(err)
		}
		if _, err := db.SaveCompletedReply(ctx, first.SessionID, first.RunID, CompletedReply{ID: fmt.Sprint(turn), Content: body, Output: ModelOutputRef{Turn: turn, Bytes: len(body)}}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.FinishRun(ctx, first.SessionID, first.RunID, "failure", "failed", "Server-generated failure notice"); err != nil {
		t.Fatal(err)
	}
	page, err := db.ScheduleResult(ctx, plan.ID, occurrence.ID, 0)
	if err != nil || page.Run.State != "failed" || len(page.Replies) != 8 || page.NextAfter != page.Replies[7].Sequence {
		t.Fatalf("first result page: %+v (%v)", page, err)
	}
	for i, reply := range page.Replies {
		if reply.Content != fmt.Sprintf("Saved reply %d", i+1) {
			t.Fatalf("first page out of order: %+v", reply)
		}
	}
	next, err := db.ScheduleResult(ctx, plan.ID, occurrence.ID, page.NextAfter)
	if err != nil || next.NextAfter != 0 || len(next.Replies) != 1 || next.Replies[0].Content != "Saved reply 9" {
		t.Fatalf("last result page (without generated error): %+v (%v)", next, err)
	}
}
