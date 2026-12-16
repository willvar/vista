package store

import (
	"encoding/json"
	"errors"
	"testing"

	"vista/internal/workerproto"
)

func TestWithdrawStopsOnlyJobsInDiscardedHistory(t *testing.T) {
	s := revertStore(t)
	ctx := t.Context()
	record := func(job Job, status string) int64 {
		t.Helper()
		job.Status = status
		event, err := s.RecordJob(ctx, job)
		if err != nil || event == nil {
			t.Fatalf("record %s %s: %v, %v", job.ID, status, event, err)
		}
		return event.Sequence
	}
	start := func(id, message string, running bool) Job {
		t.Helper()
		if _, _, err := s.BeginRun(ctx, "s", id+"-run", message, message); err != nil {
			t.Fatal(err)
		}
		job := Job{ID: id, SessionID: "s", RunID: id + "-run", Command: "work " + id, OutputPath: id + ".log"}
		record(job, "starting")
		if running {
			record(job, "running")
		}
		if _, err := s.FinishRun(ctx, "s", job.RunID, id+"-reply", "succeeded", "started"); err != nil {
			t.Fatal(err)
		}
		return job
	}
	old := start("older", "keep", true)
	tail := start("tail", "withdraw", false)
	_, _, change, err := s.HistoryDraft(ctx, "s", "withdraw")
	if err != nil || len(change.JobsToStop) != 1 || change.JobsToStop[0].ID != tail.ID {
		t.Fatalf("preview jobs = %+v, %v", change.JobsToStop, err)
	}
	// A task present as starting in the preview is covered by the same
	// confirmation after it starts. New output from the old job is unrelated.
	record(tail, "running")
	old.Bytes = 100
	record(old, "running")
	if _, _, err := s.WithdrawInPlace(ctx, "s", "withdraw", change); !errors.Is(err, ErrWithdrawalJobsChanged) {
		t.Fatalf("unconfirmed stop: %v", err)
	}
	change.StopJobs = true
	event, stops, err := s.WithdrawInPlace(ctx, "s", "withdraw", change)
	if err != nil || event.Sequence != 0 || stops.RunID != "" || len(stops.Jobs) != 1 || stops.Jobs[0].ID != tail.ID {
		t.Fatalf("stop plan before cut = %+v, event %+v, %v", stops, event, err)
	}
	if _, err := s.RevertTarget(ctx, "s", "withdraw"); err != nil {
		t.Fatalf("history changed before stop: %v", err)
	}
	terminal := record(tail, "interrupted")
	event, stops, err = s.WithdrawInPlace(ctx, "s", "withdraw", change)
	if err != nil || event.Kind != "conversation_reverted" || event.Sequence <= terminal || len(stops.Jobs) != 0 {
		t.Fatalf("cut after confirmed stop: event %+v, stops %+v, %v", event, stops, err)
	}
	old.Bytes = 124
	record(old, "running")
	jobs, err := s.Jobs(ctx, "s")
	if err != nil || len(jobs) != 1 || jobs[0].ID != old.ID || jobs[0].Status != "running" || jobs[0].Bytes != old.Bytes {
		t.Fatalf("job list after cut = %+v, %v", jobs, err)
	}
	if job, err := s.GetJob(ctx, "s", old.ID); err != nil || job.OutputPath != old.OutputPath {
		t.Fatalf("retained job no longer addressable: %+v, %v", job, err)
	}
	if _, err := s.GetJob(ctx, "s", tail.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("discarded job still visible: %v", err)
	}
	notice := workerproto.RuntimeEvent{ID: "late-completion", RunID: tail.RunID, Recipient: "main", Kind: "job", SourceID: tail.ID, Status: "interrupted"}
	if event, ready, err := s.RecordRuntimeEvent(ctx, "s", notice); err != nil || ready || event != nil {
		t.Fatalf("discarded job woke the conversation: %+v, %v, %v", event, ready, err)
	}
	events, err := s.EventsAfter(ctx, "s", 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	var hasOrigin, hasOutput bool
	for _, event := range events {
		if event.Kind != "job" && event.Kind != "job_output" {
			continue
		}
		var data Job
		if err := json.Unmarshal(event.Data, &data); err != nil || data.ID != old.ID {
			t.Fatalf("wrong job replayed: %s, %v", event.Data, err)
		}
		hasOrigin = hasOrigin || data.Status == "starting"
		hasOutput = hasOutput || (event.Kind == "job_output" && data.Bytes == old.Bytes)
	}
	if !hasOrigin || !hasOutput {
		t.Fatalf("retained job missing on replay: origin=%t output=%t", hasOrigin, hasOutput)
	}
	_, _, earlier, err := s.HistoryDraft(ctx, "s", "keep")
	if err != nil || len(earlier.JobsToStop) != 1 || earlier.JobsToStop[0].ID != old.ID {
		t.Fatalf("earlier cut must include the previously retained job: %+v, %v", earlier.JobsToStop, err)
	}
}

func TestWithdrawRejectsJobStartedAfterInterjectionPreview(t *testing.T) {
	s := revertStore(t)
	ctx := t.Context()
	if _, _, err := s.BeginRun(ctx, "s", "run", "first", "first"); err != nil {
		t.Fatal(err)
	}
	start := func(id string) {
		t.Helper()
		event, err := s.RecordJob(ctx, Job{ID: id, SessionID: "s", RunID: "run", Status: "starting"})
		if err != nil || event == nil {
			t.Fatalf("start %s: %v, %v", id, event, err)
		}
	}
	start("before-interjection")
	if _, _, err := s.QueueInput(ctx, "s", "queued", "interjection"); err != nil {
		t.Fatal(err)
	}
	if m, err := s.DeliverInput(ctx, "s", "run", "queued", "interjection"); err != nil || m == nil {
		t.Fatalf("deliver interjection: %v, %v", m, err)
	}
	start("shown")
	_, _, change, err := s.HistoryDraft(ctx, "s", "interjection")
	if err != nil || len(change.JobsToStop) != 1 || change.JobsToStop[0].ID != "shown" {
		t.Fatalf("same-run cut must use the job origin, not the run ID: %+v, %v", change.JobsToStop, err)
	}
	start("after-preview")
	change.StopJobs = true
	if _, _, err := s.WithdrawInPlace(ctx, "s", "interjection", change); !errors.Is(err, ErrWithdrawalJobsChanged) {
		t.Fatalf("stale confirmation: %v", err)
	}
	events, err := s.EventsAfter(ctx, "s", *change.ThroughSequence, 20)
	if err != nil || len(events) != 1 || events[0].Kind != "job" {
		t.Fatalf("stale confirmation must not request cancellation or change history: %+v, %v", events, err)
	}
}
