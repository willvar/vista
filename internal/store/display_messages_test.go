package store

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestDisplayMessagesProjectCompactionWithoutChangingCanonicalHistory(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "vista.db")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if _, err := s.Create(ctx, "s", "Compaction"); err != nil {
		t.Fatal(err)
	}
	input, _, err := s.BeginRun(ctx, "s", "r", "u", "original task")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.AppendRunEvent(ctx, "s", "r", "model_request", map[string]any{
		"runId": "r", "purpose": "summary", "key": "exact-summary-connection", "provider": "custom", "id": "model",
	}); err != nil {
		t.Fatal(err)
	}
	notice, err := s.AppendRunEvent(ctx, "s", "r", "context_notice", map[string]any{
		"runId": "r", "depth": 0, "summary": "## Findings\n\nThe original evidence is retained.",
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, data := range []map[string]any{
		{"runId": "r", "depth": 1, "summary": "child summary"},
		{"runId": "r", "depth": 0, "summary": "   "},
	} {
		if _, err := s.AppendRunEvent(ctx, "s", "r", "context_notice", data); err != nil {
			t.Fatal(err)
		}
	}
	// The summary must survive snapshots even after leaving the recent event page.
	for i := 0; i < 110; i++ {
		if _, err := s.AppendModelDelta(ctx, "s", "r", 1, 1, "child progress"); err != nil {
			t.Fatal(err)
		}
	}
	finished, err := s.FinishRun(ctx, "s", "r", "a", "succeeded", "final answer")
	if err != nil {
		t.Fatal(err)
	}
	view, err := s.ConversationSnapshot(ctx, "s", MaxConversationSnapshotLimit)
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Messages) != 3 || view.Events[0].Sequence <= notice.Sequence {
		t.Fatalf("summary was not restored independently of recent events: %+v", view)
	}
	summary := view.Messages[1]
	if summary.ModelKey != "exact-summary-connection" {
		t.Fatalf("summary lost its connection after its request left the event page: %+v", summary)
	}
	if !summary.ContextSummary || summary.ID != fmt.Sprintf("context-summary/%d", notice.Sequence) || summary.Role != "assistant" || summary.Sequence != notice.Sequence || summary.RunID != "r" || summary.CreatedAt != notice.CreatedAt || summary.Content != "## Findings\n\nThe original evidence is retained." {
		t.Fatalf("incorrect summary projection: %+v", summary)
	}
	canonical, err := s.MessagesBefore(ctx, "s", 0, 100)
	if err != nil || len(canonical) != 2 || canonical[0].ID != input.ID || canonical[1].ID != "a" {
		t.Fatalf("display changed model history: %+v err=%v", canonical, err)
	}
	if view.Session.LatestReplySequence != finished.Sequence {
		t.Fatal("summary changed the authoritative reply sequence")
	}
	// A new reader, including a restarted Server, derives the exact same message.
	reopened, err := OpenReadOnly(path)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	restored, err := reopened.DisplayMessagesBefore(ctx, "s", 0, 100)
	if err != nil || !reflect.DeepEqual(restored, view.Messages) {
		t.Fatalf("restored messages differ: %+v err=%v", restored, err)
	}
	// Paging in either direction uses the same event cursor, including a page
	// containing only a summary between the input and final answer.
	var forward []Message
	var cursor int64
	for {
		page, err := s.DisplayMessagesAfter(ctx, "s", cursor, 1)
		if err != nil {
			t.Fatal(err)
		}
		if len(page) == 0 {
			break
		}
		if page[0].Sequence <= cursor {
			t.Fatal("forward cursor did not advance")
		}
		forward = append(forward, page...)
		cursor = page[0].Sequence
	}
	if !reflect.DeepEqual(forward, view.Messages) {
		t.Fatalf("forward pages lost or duplicated a summary: %+v", forward)
	}
	var backward []Message
	cursor = 0
	for {
		page, err := s.DisplayMessagesBefore(ctx, "s", cursor, 1)
		if err != nil {
			t.Fatal(err)
		}
		if len(page) == 0 {
			break
		}
		backward = append(page, backward...)
		cursor = page[0].Sequence
	}
	if !reflect.DeepEqual(backward, view.Messages) {
		t.Fatalf("backward pages lost or duplicated a summary: %+v", backward)
	}
	if _, err := s.Revert(ctx, "s", "u", input.Sequence); err != nil {
		t.Fatal(err)
	}
	remaining, err := s.DisplayMessagesBefore(ctx, "s", 0, 100)
	if err != nil || len(remaining) != 0 {
		t.Fatalf("rollback retained a discarded summary: %+v err=%v", remaining, err)
	}
}

func TestDisplayMessagesKeepFinalChecklistInternalWithStableReplyPaging(t *testing.T) {
	for _, status := range []string{"succeeded", "failed", "interrupted"} {
		for _, text := range []string{"", "answer"} {
			t.Run(status+"/"+text, func(t *testing.T) {
				ctx := context.Background()
				s, err := Open(filepath.Join(t.TempDir(), "vista.db"))
				if err != nil {
					t.Fatal(err)
				}
				defer s.Close()
				if _, err := s.Create(ctx, "s", "Checklist"); err != nil {
					t.Fatal(err)
				}
				input, _, err := s.BeginRun(ctx, "s", "r", "input", "task")
				if err != nil {
					t.Fatal(err)
				}
				items := []ChecklistItem{{Text: "Done", Status: "done"}, {Text: "Still working", Status: "in_progress"}, {Text: "Blocked", Status: "blocked"}}
				updated, err := s.ReplaceChecklist(ctx, "s", "r", items)
				if err != nil {
					t.Fatal(err)
				}
				// Preserve the checklist time rather than the later reply time or
				// a child checklist's time, including for pre-existing histories.
				const checklistTime = "2026-11-06T04:51:38Z"
				if _, err := s.db.ExecContext(ctx, "UPDATE events SET created_at=? WHERE session_id=? AND sequence=?", checklistTime, "s", updated.Sequence); err != nil {
					t.Fatal(err)
				}
				if _, err := s.AppendRunEvent(ctx, "s", "r", "checklist", map[string]any{"runId": "r", "depth": 1, "taskId": "child", "items": []ChecklistItem{{Text: "Child", Status: "done"}}}); err != nil {
					t.Fatal(err)
				}
				for i := 0; i < 110; i++ {
					if _, err := s.AppendModelDelta(ctx, "s", "r", 1, 1, "child progress"); err != nil {
						t.Fatal(err)
					}
				}
				finished, err := s.FinishRun(ctx, "s", "r", "answer", status, text)
				if err != nil {
					t.Fatal(err)
				}
				// Move the entire finished run off the recent event page.
				if _, _, err := s.BeginRun(ctx, "s", "next", "next-input", "next task"); err != nil {
					t.Fatal(err)
				}
				for i := 0; i < 110; i++ {
					if _, err := s.AppendModelDelta(ctx, "s", "next", 1, 1, "progress"); err != nil {
						t.Fatal(err)
					}
				}
				view, err := s.ConversationSnapshot(ctx, "s", MaxConversationSnapshotLimit)
				if err != nil {
					t.Fatal(err)
				}
				expectedMessages := 2
				if text != "" && status != "interrupted" {
					expectedMessages++
				}
				if len(view.Messages) != expectedMessages {
					t.Fatalf("internal checklist became a message: %+v", view.Messages)
				}
				retained, err := s.RunChecklist(ctx, "s", "r")
				if err != nil || !reflect.DeepEqual(retained, items) {
					t.Fatalf("internal checklist was lost: %+v %v", retained, err)
				}
				_ = finished
				canonical, err := s.MessagesBefore(ctx, "s", 0, 100)
				if err != nil {
					t.Fatal(err)
				}
				wantCanonical := 2
				if text != "" && status != "interrupted" {
					wantCanonical++
				}
				if len(canonical) != wantCanonical {
					t.Fatalf("checklist entered model history: %+v", canonical)
				}
				for _, forward := range []bool{false, true} {
					var paged []Message
					var cursor int64
					for {
						var page []Message
						if forward {
							page, err = s.DisplayMessagesAfter(ctx, "s", cursor, 1)
						} else {
							page, err = s.DisplayMessagesBefore(ctx, "s", cursor, 1)
						}
						if err != nil {
							t.Fatal(err)
						}
						if len(page) == 0 {
							break
						}
						if len(page) != 1 || page[0].Sequence == cursor {
							t.Fatal("cursor did not advance")
						}
						if forward {
							paged = append(paged, page...)
						} else {
							paged = append(page, paged...)
						}
						cursor = page[0].Sequence
					}
					if !reflect.DeepEqual(paged, view.Messages) {
						t.Fatalf("paging split or duplicated the final checklist: %+v", paged)
					}
				}
				if _, err := s.FinishRun(ctx, "s", "next", "next-answer", "succeeded", ""); err != nil {
					t.Fatal(err)
				}
				if _, err := s.Revert(ctx, "s", "input", input.Sequence); err != nil {
					t.Fatal(err)
				}
				remaining, err := s.DisplayMessagesBefore(ctx, "s", 0, 100)
				if err != nil || len(remaining) != 0 {
					t.Fatalf("withdrawal retained the checklist: %+v %v", remaining, err)
				}
			})
		}
	}
}

func TestDisplayMessagesOmitClearedChecklists(t *testing.T) {
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if _, err := s.Create(ctx, "s", "Checklist"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.BeginRun(ctx, "s", "r", "input", "task"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ReplaceChecklist(ctx, "s", "r", []ChecklistItem{{Text: "Plan", Status: "pending"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ReplaceChecklist(ctx, "s", "r", []ChecklistItem{}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.FinishRun(ctx, "s", "r", "answer", "succeeded", "answer"); err != nil {
		t.Fatal(err)
	}
	page, err := s.DisplayMessagesBefore(ctx, "s", 0, 100)
	if err != nil || len(page) != 2 {
		t.Fatalf("cleared checklist returned: %+v %v", page, err)
	}
}

func TestDisplayMessagesProjectDurationOfCompletedRun(t *testing.T) {
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if _, err := s.Create(ctx, "s", "Wall-clock duration"); err != nil {
		t.Fatal(err)
	}
	input, _, err := s.BeginRun(ctx, "s", "r", "u", "task with multiple replies")
	if err != nil {
		t.Fatal(err)
	}
	start := time.Now().UTC().Truncate(time.Millisecond).Add(-102 * time.Second)
	if err := s.orm.Exec("UPDATE runs SET created_at=? WHERE id=?", start.Format(time.RFC3339Nano), "r").Error; err != nil {
		t.Fatal(err)
	}
	var last *Event
	for i, id := range []string{"stage", "last"} {
		turn := int32(i + 1)
		if _, err := s.AppendModelDelta(ctx, "s", "r", turn, 0, id); err != nil {
			t.Fatal(err)
		}
		last, err = s.SaveCompletedReply(ctx, "s", "r", CompletedReply{ID: id, Content: id, Output: ModelOutputRef{Turn: turn, Bytes: len(id)}})
		if err != nil || last == nil {
			t.Fatalf("save %s: %v", id, err)
		}
	}
	before, err := s.DisplayMessagesAfter(ctx, "s", input.Sequence, 2)
	if err != nil || len(before) != 2 || before[0].RunDurationMS != nil || before[1].RunDurationMS != nil {
		t.Fatalf("active run had a completed duration: %+v, %v", before, err)
	}
	finished, err := s.FinishRun(ctx, "s", "r", "", "succeeded", "")
	if err != nil || finished == nil {
		t.Fatalf("finish run: %v", err)
	}
	var end string
	if err := s.orm.Raw("SELECT finished_at FROM runs WHERE id='r'").Row().Scan(&end); err != nil {
		t.Fatal(err)
	}
	endTime, err := time.Parse(time.RFC3339Nano, end)
	if err != nil {
		t.Fatal(err)
	}
	want := endTime.UnixMilli() - start.UnixMilli()
	var payload struct{ ReplyTiming *replyTiming }
	if err := json.Unmarshal(finished.Data, &payload); err != nil {
		t.Fatal(err)
	}
	if payload.ReplyTiming == nil || payload.ReplyTiming.Sequence != last.Sequence || payload.ReplyTiming.DurationMS != want {
		t.Fatalf("terminal event did not time the last saved reply: %s; want %d ms at %d", finished.Data, want, last.Sequence)
	}
	// Older runs have authoritative clocks but no duration in the event payload.
	if err := s.orm.Exec("UPDATE events SET data=json_remove(data,'$.replyTiming') WHERE session_id='s' AND sequence=?", finished.Sequence).Error; err != nil {
		t.Fatal(err)
	}
	page, err := s.DisplayMessagesAfter(ctx, "s", input.Sequence, 2)
	if err != nil || len(page) != 2 || page[0].RunDurationMS != nil || page[1].RunDurationMS == nil || *page[1].RunDurationMS != want {
		t.Fatalf("incorrect history duration: %+v, %v", page, err)
	}
	if _, _, err := s.BeginRun(ctx, "s", "next", "fork-point", "later input"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.FinishRun(ctx, "s", "next", "", "succeeded", ""); err != nil {
		t.Fatal(err)
	}
	branchID := uuid.NewString()
	if _, err := s.Fork(ctx, "s", branchID, "fork-point"); err != nil {
		t.Fatal(err)
	}
	snapshot, err := s.ConversationSnapshot(ctx, branchID, 2)
	if err != nil || len(snapshot.Messages) != 2 || snapshot.Messages[1].ID != "last" || snapshot.Messages[1].RunDurationMS == nil || *snapshot.Messages[1].RunDurationMS != want {
		t.Fatalf("inherited terminal run lost its duration: %+v, %v", snapshot, err)
	}
	if err := s.orm.Exec("UPDATE runs SET finished_at=NULL WHERE id='r'").Error; err != nil {
		t.Fatal(err)
	}
	page, err = s.DisplayMessagesBefore(ctx, "s", finished.Sequence, 1)
	if err != nil || len(page) != 1 || page[0].ID != "last" || page[0].RunDurationMS != nil {
		t.Fatalf("history guessed a missing finish time: %+v, %v", page, err)
	}
}
