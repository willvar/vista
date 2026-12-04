package store

import (
	"bytes"
	"path/filepath"
	"strings"
	"testing"
)

func TestOpeningSnapshotIsBoundedAndKeepsCanonicalEvents(t *testing.T) {
	ctx := t.Context()
	s, err := Open(filepath.Join(t.TempDir(), "opening.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	const id = "session"
	if _, err = s.Create(ctx, id, "Saved"); err != nil {
		t.Fatal(err)
	}
	if _, _, err = s.BeginRun(ctx, id, "small", "question", "Question"); err != nil {
		t.Fatal(err)
	}
	privateTools := make(map[int64]bool)
	for _, status := range []string{"started", "succeeded"} {
		event, err := s.AppendRunEvent(ctx, id, "small", "tool", map[string]any{
			"runId": "small", "status": status,
			"tool": map[string]string{"name": "update_checklist", "callId": "private-plan"},
		})
		if err != nil {
			t.Fatal(err)
		}
		privateTools[event.Sequence] = true
	}
	original, err := s.AppendRunEvent(ctx, id, "small", "tool", map[string]any{"runId": "small", "tool": map[string]string{"name": "read_file", "callId": "tool"}, "content": strings.Repeat("x", 1200) + "canonical-only"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.FinishRun(ctx, id, "small", "answer", "succeeded", "Saved answer"); err != nil {
		t.Fatal(err)
	}
	shot, err := s.ConversationOpeningSnapshot(ctx, id, 2)
	if err != nil {
		t.Fatal(err)
	}
	if len(shot.OpeningRuns) != 1 || len(shot.Events) != 2 || shot.OpeningRuns[0].RunID != "small" {
		t.Fatalf("opening snapshot lost the recent or canonical range: %v", shot.OpeningRuns)
	}
	var compact Event
	for _, e := range shot.OpeningRuns[0].Events {
		if privateTools[e.Sequence] {
			t.Fatalf("opening seed included internal tool event at sequence %d as %s", e.Sequence, e.Kind)
		}
		if e.Sequence == original.Sequence {
			compact = e
		}
	}
	if !bytes.Contains(compact.Data, []byte(`"truncated":true`)) || bytes.Contains(compact.Data, []byte("canonical-only")) || !bytes.Equal(shot.Events[0].Data, original.Data) {
		t.Fatal("opening altered canonical tool data or returned its full output")
	}
	if _, _, err = s.BeginRun(ctx, id, "large", "later", "Later"); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < openingEventBudget; i++ {
		if _, err = s.AppendRunEvent(ctx, id, "large", "model_history", map[string]any{"runId": "large", "step": i}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = s.FinishRun(ctx, id, "large", "end", "succeeded", "Saved answer"); err != nil {
		t.Fatal(err)
	}
	shot, err = s.ConversationOpeningSnapshot(ctx, id, 2)
	if err != nil {
		t.Fatal(err)
	}
	if len(shot.OpeningRuns) != 0 || len(shot.Events) != 2 {
		t.Fatal("unbounded run advertised a complete opening seed")
	}
}
