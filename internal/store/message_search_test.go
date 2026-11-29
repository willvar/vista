package store

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
)

func TestMessageSearchFollowsVisibleHistoryAndReadsCanonicalChunks(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "search.db")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	search := func(query, session string, cursor MessageSearchCursor, limit int) MessageSearchPage {
		t.Helper()
		p, err := s.SearchMessages(ctx, MessageSearchQuery{Query: query, Session: session, Cursor: cursor, Limit: limit})
		must(err)
		return p
	}
	_, err = s.Create(ctx, "root", "Search conversation")
	must(err)
	_, _, err = s.BeginRun(ctx, "root", "old", "input", "历史前缀 CaseSensitiveProbe")
	must(err)
	_, err = s.FinishRun(ctx, "root", "old", "reply", "succeeded", "An ordinary answer")
	must(err)
	cut, _, err := s.BeginRun(ctx, "root", "new", "new-input", "private future body")
	must(err)
	// The term spans two API output pages, not just two physical events.
	intro := strings.Repeat("x", MaxModelOutputPageBytes-2) + "Cr"
	for i := 0; i < len(intro); i += 2048 {
		_, err = s.AppendModelDelta(ctx, "root", "new", 1, 0, intro[i:min(i+2048, len(intro))])
		must(err)
	}
	tail := "ossChunkNeedle 后缀"
	_, err = s.AppendModelDelta(ctx, "root", "new", 1, 0, tail)
	must(err)
	_, err = s.FinishRun(ctx, "root", "new", "new-reply", "succeeded", "preview only", ModelOutputRef{Turn: 1, Bytes: len(intro) + len(tail)})
	must(err)
	for _, query := range []string{"casesensitiveprobe", "历史", "crosschunkneedle"} {
		got := search(query, "root", MessageSearchCursor{}, 8)
		if len(got.Matches) != 1 || got.Matches[0].SessionID != "root" || !strings.Contains(strings.ToLower(got.Matches[0].Snippet), query) {
			t.Fatalf("%q: %+v", query, got)
		}
	}
	// Simulate a previous database that has not backfilled its search index yet.
	must(s.orm.Exec("DELETE FROM message_search_docs WHERE message_id='input'").Error)
	if len(search("casesensitiveprobe", "", MessageSearchCursor{}, 8).Matches) != 1 {
		t.Fatal("unindexed row lost")
	}
	done, err := s.BackfillMessageSearch(ctx)
	must(err)
	if !done {
		t.Fatal("small fixture should finish in one batch")
	}
	if len(search("casesensitiveprobe", "", MessageSearchCursor{}, 8).Matches) != 1 {
		t.Fatal("backfilled row lost")
	}
	const child = "12345678-0000-4000-8000-000000000001"
	_, err = s.Fork(ctx, "root", child, cut.ID)
	must(err)
	if got := search("casesensitiveprobe", "", MessageSearchCursor{}, 8); len(got.Matches) != 1 {
		t.Fatalf("inherited copy duplicated: %+v", got)
	}
	if len(search("crosschunkneedle", child, MessageSearchCursor{}, 8).Matches) != 0 {
		t.Fatal("child exposed post-fork reply")
	}
	_, _, change, err := s.HistoryDraft(ctx, "root", cut.ID)
	must(err)
	removed, err := s.WithdrawInPlace(ctx, "root", cut.ID, change)
	must(err)
	if len(search("crosschunkneedle", "", MessageSearchCursor{}, 8).Matches) != 0 {
		t.Fatal("withdrawn match leaked")
	}
	point, err := s.Checkpoint(ctx, "root")
	must(err)
	_, err = s.RestoreHistoryVersion(ctx, "root", removed.Sequence, &point.ThroughSequence)
	must(err)
	if len(search("crosschunkneedle", "", MessageSearchCursor{}, 8).Matches) != 1 {
		t.Fatal("restored hit missing")
	}
	if err = s.SetOpen(ctx, "root", false); err != nil {
		t.Fatal(err)
	}
	reader, err := OpenReadOnly(path)
	must(err)
	defer reader.Close()
	hit, err := reader.SearchMessages(context.Background(), MessageSearchQuery{Query: "crosschunkneedle", Session: "root", Limit: 1})
	must(err)
	if len(hit.Matches) != 1 {
		t.Fatalf("closed read-only search: %+v", hit)
	}
}

func TestMessageSearchCanContinueBeyondFirstResults(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "page.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ctx := t.Context()
	if _, err = s.Create(ctx, "s", "Search"); err != nil {
		t.Fatal(err)
	}
	if _, _, err = s.BeginRun(ctx, "s", "run", "u", "same phrase"); err != nil {
		t.Fatal(err)
	}
	if _, err = s.FinishRun(ctx, "s", "run", "a", "succeeded", "same phrase"); err != nil {
		t.Fatal(err)
	}
	q := MessageSearchQuery{Query: "same phrase", Limit: 1}
	a, err := s.SearchMessages(ctx, q)
	if err != nil || len(a.Matches) != 1 || a.Next == nil {
		t.Fatalf("first: %+v %v", a, err)
	}
	q.Cursor = *a.Next
	b, err := s.SearchMessages(ctx, q)
	if err != nil || len(b.Matches) != 1 || b.Matches[0].Sequence >= a.Matches[0].Sequence || b.Next != nil {
		t.Fatalf("second: %+v %v", b, err)
	}
	q.Cursor = MessageSearchCursor{}
	q.Current = "s"
	q.CurrentBefore = a.Matches[0].Sequence
	c, err := s.SearchMessages(ctx, q)
	if err != nil || len(c.Matches) != 1 || c.Matches[0].Sequence != b.Matches[0].Sequence {
		t.Fatalf("caller boundary: %+v %v", c, err)
	}
}
