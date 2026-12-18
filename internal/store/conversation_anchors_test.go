package store

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
)

func TestUserMessageAnchorsAndDisplayMessagesAround(t *testing.T) {
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if _, err := s.Create(ctx, "s", "Anchor Test"); err != nil {
		t.Fatal(err)
	}

	var userSeqs []int64
	for i := 1; i <= 15; i++ {
		content := fmt.Sprintf("Question   %d\nwith   newlines", i)
		if i == 2 {
			content = "Quote 1\n> quoted text\n\nFollow-up question after quote"
		} else if i == 3 {
			content = strings.Repeat("长", 140)
		} else if i == 4 {
			content = ""
		}
		userMsg, _, err := s.BeginRun(ctx, "s", fmt.Sprintf("r-%d", i), fmt.Sprintf("u-%d", i), content)
		if err != nil {
			t.Fatal(err)
		}
		userSeqs = append(userSeqs, userMsg.Sequence)
		if _, err := s.FinishRun(ctx, "s", fmt.Sprintf("r-%d", i), fmt.Sprintf("a-%d", i), "succeeded", fmt.Sprintf("Answer %d", i)); err != nil {
			t.Fatal(err)
		}
	}

	snap, err := s.ConversationSnapshot(ctx, "s", 6)
	if err != nil {
		t.Fatal(err)
	}
	if len(snap.Messages) != 6 || !snap.HasOlder {
		t.Fatalf("snapshot bounded window: len=%d hasOlder=%v", len(snap.Messages), snap.HasOlder)
	}
	if len(snap.Anchors) != 15 {
		t.Fatalf("snapshot anchors count=%d, want 15", len(snap.Anchors))
	}
	if snap.Anchors[0].ID != "u-1" || snap.Anchors[0].Sequence != userSeqs[0] || snap.Anchors[0].Preview != "Question 1 with newlines" {
		t.Fatalf("first anchor: %+v", snap.Anchors[0])
	}
	if snap.Anchors[1].Preview != "Follow-up question after quote" {
		t.Fatalf("quote-stripped anchor preview: %q", snap.Anchors[1].Preview)
	}
	if want := strings.Repeat("长", maxAnchorPreviewRunes) + "…"; snap.Anchors[2].Preview != want {
		t.Fatalf("truncated rune preview len=%d, want %d", len([]rune(snap.Anchors[2].Preview)), len([]rune(want)))
	}
	if snap.Anchors[3].Preview != "" {
		t.Fatalf("empty message anchor preview=%q, want empty", snap.Anchors[3].Preview)
	}

	// Middle jump: around user turn #5 (index 4), limit=8 -> 2 before + 6 from #5 onward.
	mid, err := s.DisplayMessagesAround(ctx, "s", userSeqs[4], 8)
	if err != nil {
		t.Fatal(err)
	}
	if len(mid.Messages) != 8 || !mid.HasOlder || !mid.HasNewer {
		t.Fatalf("middle window: len=%d hasOlder=%v hasNewer=%v", len(mid.Messages), mid.HasOlder, mid.HasNewer)
	}
	if mid.Messages[2].ID != "u-5" || mid.Messages[3].ID != "a-5" {
		t.Fatalf("middle window anchor placement: %+v", []string{mid.Messages[0].ID, mid.Messages[1].ID, mid.Messages[2].ID, mid.Messages[3].ID})
	}

	// Start jump: around turn #1 fills forward up to limit.
	head, err := s.DisplayMessagesAround(ctx, "s", userSeqs[0], 8)
	if err != nil {
		t.Fatal(err)
	}
	if len(head.Messages) != 8 || head.HasOlder || !head.HasNewer || head.Messages[0].ID != "u-1" {
		t.Fatalf("head window: len=%d hasOlder=%v hasNewer=%v first=%s", len(head.Messages), head.HasOlder, head.HasNewer, head.Messages[0].ID)
	}

	// Tail jump: around turn #15 refills backward up to limit.
	tail, err := s.DisplayMessagesAround(ctx, "s", userSeqs[14], 8)
	if err != nil {
		t.Fatal(err)
	}
	if len(tail.Messages) != 8 || !tail.HasOlder || tail.HasNewer || tail.Messages[len(tail.Messages)-1].ID != "a-15" {
		t.Fatalf("tail window: len=%d hasOlder=%v hasNewer=%v last=%s", len(tail.Messages), tail.HasOlder, tail.HasNewer, tail.Messages[len(tail.Messages)-1].ID)
	}

	if _, err := s.DisplayMessagesAround(ctx, "s", 0, 8); err == nil {
		t.Fatal("accepted zero around sequence")
	}
	if _, err := s.DisplayMessagesAround(ctx, "s", userSeqs[0], 0); err == nil {
		t.Fatal("accepted zero limit")
	}

	// Branched session inherits only prefix user anchors and adds its own.
	const branchID = "11111111-1111-4111-8111-111111111111"
	if _, err := s.Fork(ctx, "s", branchID, "u-4"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.BeginRun(ctx, branchID, "rb-1", "ub-4", "Branched prompt"); err != nil {
		t.Fatal(err)
	}
	branchSnap, err := s.ConversationSnapshot(ctx, branchID, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(branchSnap.Anchors) != 4 || branchSnap.Anchors[0].ID != "u-1" || branchSnap.Anchors[2].ID != "u-3" || branchSnap.Anchors[3].ID != "ub-4" {
		t.Fatalf("branched anchors: %+v", branchSnap.Anchors)
	}
}
