package store

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestHistoryVersionsKeepCanonicalHistoryAndFrozenBranches(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "vista.db")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if s != nil {
			_ = s.Close()
		}
	})
	root := uuid.NewString()
	if _, err := s.Create(ctx, root, "History"); err != nil {
		t.Fatal(err)
	}
	if mode, err := s.Branching(ctx); err != nil || mode {
		t.Fatalf("missing preference should default off: %v, %v", mode, err)
	}
	type summary struct {
		sequence, boundary, result int64
		key                        string
	}
	addSummary := func(run, key string) summary {
		t.Helper()
		appendEvent := func(kind string, data map[string]any) int64 {
			t.Helper()
			data["runId"] = run
			event, err := s.AppendRunEvent(ctx, root, run, kind, data)
			if err != nil {
				t.Fatal(err)
			}
			return event.Sequence
		}
		boundary := appendEvent("context_status", map[string]any{"phase": "compacting"})
		appendEvent("model_request", map[string]any{"purpose": "summary", "key": key})
		appendEvent("context_status", map[string]any{"phase": "ready"})
		appendEvent("model_request", map[string]any{"purpose": "summary", "key": "child-key", "taskId": "child"})
		result := appendEvent("model_result", map[string]any{"modelResult": map[string]any{"purpose": "summary", "id": key}})
		sequence := appendEvent("context_notice", map[string]any{"summary": "Summary for " + key})
		return summary{sequence, boundary, result, key}
	}
	var original summary
	turn := func(text string) Message {
		t.Helper()
		run := uuid.NewString()
		m, _, err := s.BeginRun(ctx, root, run, uuid.NewString(), text)
		if err != nil {
			t.Fatal(err)
		}
		if text == "original future" {
			original = addSummary(run, "original-summary-key")
		}
		if _, err := s.FinishRun(ctx, root, run, uuid.NewString(), "succeeded", "reply: "+text); err != nil {
			t.Fatal(err)
		}
		return m
	}
	visible := func(id, want, unwanted string) {
		t.Helper()
		messages, err := s.MessagesAfter(ctx, id, 0, 50)
		if err != nil {
			t.Fatal(err)
		}
		data, _ := json.Marshal(messages)
		if !strings.Contains(string(data), want) || strings.Contains(string(data), unwanted) {
			t.Fatalf("wrong visible history: %s", data)
		}
		entries, err := s.ContextEntries(ctx, id, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		data, _ = json.Marshal(entries)
		if !strings.Contains(string(data), want) || strings.Contains(string(data), unwanted) {
			t.Fatalf("wrong model history: %s", data)
		}
	}
	visibleSummary := func(id string, want summary) {
		t.Helper()
		check := func(page []Message) {
			t.Helper()
			count := 0
			for _, m := range page {
				if !m.ContextSummary {
					continue
				}
				count++
				if m.SessionID != id || m.Sequence != want.sequence || m.ResultsAfter != want.boundary || m.ModelKey != want.key || m.Content != "Summary for "+want.key {
					t.Fatalf("wrong summary projection for %s: %+v", id, m)
				}
			}
			if count != 1 {
				t.Fatalf("got %d summaries, want one for %s", count, id)
			}
		}
		page, err := s.DisplayMessagesAfter(ctx, id, want.sequence-1, 1)
		if err != nil {
			t.Fatal(err)
		}
		check(page)
		page, err = s.DisplayMessagesBefore(ctx, id, want.sequence+1, 1)
		if err != nil {
			t.Fatal(err)
		}
		check(page)
		view, err := s.ConversationSnapshot(ctx, id, MaxConversationSnapshotLimit)
		if err != nil {
			t.Fatal(err)
		}
		check(view.Messages)
		// Compare these projections to the general branch view even when a
		// restored timeline mixes inherited and live ranges.
		var latest struct{ Status string }
		if err := s.orm.Raw(`SELECT status FROM history_runs WHERE session_id=? ORDER BY created_at DESC,id DESC LIMIT 1`, id).Scan(&latest).Error; err != nil {
			t.Fatal(err)
		}
		if view.Session.LatestRunStatus != latest.Status {
			t.Fatalf("snapshot status = %q, branch history status = %q", view.Session.LatestRunStatus, latest.Status)
		}
		var run struct{ ID string }
		if err := s.orm.Raw(`SELECT r.id FROM history_runs r WHERE r.session_id=? AND
 (EXISTS(SELECT 1 FROM history_messages m WHERE m.session_id=r.session_id AND m.run_id=r.id AND m.role='user') OR
  EXISTS(SELECT 1 FROM history_events e WHERE e.session_id=r.session_id AND e.kind='run_started' AND json_extract(e.data,'$.runId')=+r.id))
 ORDER BY r.run_order DESC LIMIT 1`, id).Scan(&run).Error; err != nil {
			t.Fatal(err)
		}
		if view.CurrentRun == nil || view.CurrentRun.ID != run.ID {
			t.Fatalf("snapshot clock = %+v, branch history run = %s", view.CurrentRun, run.ID)
		}
		// Both the summary and the formal reply cover this result. A frozen
		// branch must see the inherited result only once, not its sibling's.
		if len(view.Results) != 1 || view.Results[0].SessionID != id || view.Results[0].Sequence != want.result {
			t.Fatalf("wrong model results for %s: %+v", id, view.Results)
		}
	}
	turn("shared prefix")
	old := turn("original future")
	third := turn("other turn")
	child := uuid.NewString()
	if _, err := s.Fork(ctx, root, child, third.ID); err != nil {
		t.Fatal(err)
	}
	_, _, change, err := s.HistoryDraft(ctx, root, old.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.ForkForChange(ctx, root, uuid.NewString(), old.ID, HistoryChange{}); !errors.Is(err, ErrHistoryChanged) {
		t.Fatalf("legacy mode was silently changed: %v", err)
	}
	// A duplicate run ID fails after the cut would have been computed. The
	// write must not leave behind the cut or a saved version.
	if _, _, err := s.BeginReplacementRun(ctx, root, old.RunID, uuid.NewString(), old.ID, "failed replacement", nil, change, "", "en"); err == nil {
		t.Fatal("expected duplicate run to fail")
	}
	if versions, err := s.HistoryVersions(ctx, root, 0); err != nil || len(versions.Items) != 0 {
		t.Fatalf("failed send saved a version: %+v %v", versions, err)
	}
	visible(root, old.Content, "failed replacement")
	run := uuid.NewString()
	m, event, err := s.BeginReplacementRun(ctx, root, run, uuid.NewString(), old.ID, "new future", nil, change, "", "en")
	if err != nil || m.SessionID != root || event.Sequence <= *change.ThroughSequence {
		t.Fatalf("replacement send: %v, %+v", err, m)
	}
	replacement := addSummary(run, "replacement-summary-key")
	if _, err := s.FinishRun(ctx, root, run, uuid.NewString(), "succeeded", "new answer"); err != nil {
		t.Fatal(err)
	}
	visible(root, "new future", "original future")
	visible(child, "original future", "new future")
	visibleSummary(root, replacement)
	visibleSummary(child, original)
	if branches, err := s.Branches(ctx, root); err != nil || len(branches) != 2 {
		t.Fatalf("replacement created a branch: %+v %v", branches, err)
	}
	if _, _, err := s.WithdrawInPlace(ctx, root, m.ID, change); !errors.Is(err, ErrHistoryChanged) {
		t.Fatalf("stale cursor allowed: %v", err)
	}
	latest := turn("later turn")
	after := uuid.NewString()
	if _, err := s.Fork(ctx, root, after, latest.ID); err != nil {
		t.Fatal(err)
	}
	visible(after, "new future", "original future")
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	versions, err := s.HistoryVersions(ctx, root, 0)
	if err != nil || len(versions.Items) != 1 || versions.Items[0].Reason != "edit" {
		t.Fatalf("saved version missing after reopen: %+v %v", versions, err)
	}
	preview, err := s.PreviewHistoryVersion(ctx, root, versions.Items[0].Version)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.RestoreHistoryVersion(ctx, root, versions.Items[0].Version, &preview.ThroughSequence); err != nil {
		t.Fatal(err)
	}
	visible(root, "original future", "new future")
	visibleSummary(root, original)
	visibleSummary(after, replacement)
	if code, err := s.ReplyLanguage(ctx, root); err != nil || code != "en" {
		t.Fatalf("restore changed reply language: %q %v", code, err)
	}
	visible(after, "new future", "original future")
	point, err := s.Checkpoint(ctx, root)
	if err != nil || !point.HasHistoryVersions || point.Session.Executing || point.RevertedSequence <= preview.ThroughSequence {
		t.Fatalf("invalid restore checkpoint: %+v %v", point, err)
	}
	versions, err = s.HistoryVersions(ctx, root, 0)
	if err != nil || len(versions.Items) != 2 || versions.Items[0].Reason != "restore" {
		t.Fatalf("restore displaced an unsaved version: %+v %v", versions, err)
	}
}
