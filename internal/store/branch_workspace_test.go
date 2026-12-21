package store

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	"github.com/google/uuid"
	"vista/internal/question"
)

func TestBranchWorkspacePreferenceAndGroupActivity(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "workspace.db")
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	s, err := Open(path)
	must(err)
	t.Cleanup(func() { s.Close() })
	root, child, sibling := uuid.NewString(), uuid.NewString(), uuid.NewString()
	_, err = s.Create(ctx, root, "Workspace")
	must(err)
	_, _, err = s.BeginRun(ctx, root, "prefix", "first", "shared history")
	must(err)
	_, err = s.FinishRun(ctx, root, "prefix", "prefix-reply", "succeeded", "shared reply")
	must(err)
	point, _, err := s.BeginRun(ctx, root, "point", "point-user", "branch here")
	must(err)
	_, err = s.FinishRun(ctx, root, "point", "root-reply", "succeeded", "root reply")
	must(err)
	_, err = s.MarkRead(ctx, root, 1<<20)
	must(err)
	_, err = s.Fork(ctx, root, child, point.ID)
	must(err)
	_, err = s.Fork(ctx, root, sibling, point.ID)
	must(err)
	group := func(entry string) SessionBranchGroup {
		t.Helper()
		list, err := s.ListSnapshot(ctx, true)
		if err != nil || len(list.Items) != 1 || list.Items[0].ID != root || list.Items[0].BranchGroup == nil {
			t.Fatalf("expected one root group: %+v, %v", list, err)
		}
		result := *list.Items[0].BranchGroup
		if result.EntryID != entry {
			t.Fatalf("entry=%s, want %s", result.EntryID, entry)
		}
		return result
	}
	if g := group(sibling); g.UnreadID != "" {
		t.Fatalf("inherited reply was counted as new activity: %+v", g)
	}
	if changed, err := s.PreferBranch(ctx, child); err != nil || !changed {
		t.Fatalf("save preference: changed=%t, err=%v", changed, err)
	}
	if changed, err := s.PreferBranch(ctx, child); err != nil || changed {
		t.Fatalf("duplicate preference: changed=%t, err=%v", changed, err)
	}
	must(s.Close())
	s, err = Open(path)
	must(err)
	group(child)
	_, _, err = s.BeginRun(ctx, child, "child-run", "child-user", "work")
	must(err)
	if g := group(child); g.ExecutingID != child || g.RunningID != child {
		t.Fatalf("group did not show its running branch: %+v", g)
	}
	checkpoint, err := s.Checkpoint(ctx, root)
	must(err)
	if checkpoint.Session.Executing || checkpoint.Session.BranchGroup != nil {
		t.Fatalf("root execution was confused with group activity: %+v", checkpoint.Session)
	}
	must(s.SetOpen(ctx, root, false))
	page, err := s.SessionPage(ctx, Pagination{Page: 1, PageSize: 10}, SessionSearch{}, true)
	if err != nil || page.Total != 1 || len(page.Items) != 1 || page.Items[0].Open || page.Items[0].BranchGroup.ExecutingID != child {
		t.Fatalf("open child of closed root was hidden by pagination: %+v, %v", page, err)
	}
	_, err = s.AppendRunEvent(ctx, child, "child-run", "run_background_wait", map[string]string{"runId": "child-run", "status": "waiting"})
	must(err)
	if g := group(child); !g.WaitingForBackground || g.ExecutingID != child || g.RunningID != child {
		t.Fatalf("waiting must preserve the active branch target: %+v", g)
	}
	questions := []question.Question{{Question: "Which?", Options: []question.Option{{Label: "A"}}}}
	pending := &PendingReply{CallID: "ask", Kind: "question", Content: question.Format(questions), Questions: questions}
	_, err = s.FinishRunWithPending(ctx, child, "child-run", "child-reply", "succeeded", pending.Content, pending)
	must(err)
	if g := group(child); g.ExecutingID != "" || g.WaitingForBackground || g.UnreadID != child || g.AwaitingID != child {
		t.Fatalf("group didn't switch from executing to attention: %+v", g)
	}
	checkpoint, err = s.Checkpoint(ctx, child)
	must(err)
	if checkpoint.Session.BranchRootID != root {
		t.Fatalf("expected root on a derived checkpoint: %+v", checkpoint.Session)
	}
	_, err = s.MarkRead(ctx, child, checkpoint.Session.LatestReplySequence)
	must(err)
	if g := group(child); g.UnreadID != "" || g.AwaitingID != child {
		t.Fatalf("reading a reply must not answer a question: %+v", g)
	}
	must(s.SetOpen(ctx, child, false))
	group(sibling)
	if _, err := s.PreferBranch(ctx, child); !errors.Is(err, ErrClosed) {
		t.Fatalf("closed branch accepted: %v", err)
	}
	must(s.SetOpen(ctx, child, true))
	group(child) // Falling back never rewrites the stored preference.
	must(s.Delete(ctx, child))
	group(sibling)
	must(s.SetOpen(ctx, root, true))
	group(root)
}

func TestBranchListStatusFollowsCurrentBranchWhileKeepingLiveWorkReachable(t *testing.T) {
	ctx := context.Background()
	s, err := Open(filepath.Join(t.TempDir(), "branch-status.db"))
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
	root, child, sibling := uuid.NewString(), uuid.NewString(), uuid.NewString()
	_, err = s.Create(ctx, root, "Failed root")
	must(err)
	point, _, err := s.BeginRun(ctx, root, "root-fail", "u1", "Try once")
	must(err)
	_, err = s.FinishRun(ctx, root, "root-fail", "a1", "failed", "Upstream error")
	must(err)
	// Forking from a failed branch automatically selects the new branch and clears failed/unread indicators.
	_, err = s.Fork(ctx, root, child, point.ID)
	must(err)
	readGroup := func(workers []string) (SessionBranchGroup, int) {
		t.Helper()
		page, err := s.SessionPage(ctx, Pagination{Page: 1, PageSize: 10}, SessionSearch{AttentionWorkers: workers}, true)
		if err != nil || len(page.Items) != 1 || page.Items[0].BranchGroup == nil || page.Attention == nil {
			t.Fatalf("unexpected page: %+v %v", page, err)
		}
		return *page.Items[0].BranchGroup, *page.Attention
	}
	g, attention := readGroup([]string{child})
	if g.EntryID != child || g.FailedID != "" || g.UnreadID != "" || g.PausedID != "" || attention != 0 {
		t.Fatalf("forked healthy branch leaked old root failure/unread: group=%+v attention=%d", g, attention)
	}
	// Missing worker on the current entry branch triggers attention even when root has a worker.
	if _, att := readGroup([]string{root}); att != 1 {
		t.Fatalf("missing current-branch worker not counted in attention: got %d, want 1", att)
	}
	// Switching back to the failed root restores its failure and unread indicators.
	if changed, err := s.PreferBranch(ctx, root); err != nil || !changed {
		t.Fatalf("prefer root: changed=%t err=%v", changed, err)
	}
	g, attention = readGroup([]string{root})
	if g.EntryID != root || g.FailedID != root || g.UnreadID != root || attention != 1 {
		t.Fatalf("failed root indicators missing when current: group=%+v attention=%d", g, attention)
	}
	// Forking a third branch and pausing its queue only affects attention when that branch is current.
	_, err = s.Fork(ctx, root, sibling, point.ID)
	must(err)
	_, _, err = s.BeginRun(ctx, sibling, "sib-pause", "u-pause", "Pause queue")
	must(err)
	_, _, err = s.QueueInput(ctx, sibling, "q1", "queued")
	must(err)
	_, err = s.FinishRun(ctx, sibling, "sib-pause", "", "interrupted", "")
	must(err)
	g, attention = readGroup([]string{sibling})
	if g.EntryID != sibling || g.PausedID != sibling || g.FailedID != "" || attention != 1 {
		t.Fatalf("current sibling paused queue state mismatch: group=%+v attention=%d", g, attention)
	}
	// Switch to child (clean); neither root's failure/unread nor sibling's paused queue pollutes child.
	if changed, err := s.PreferBranch(ctx, child); err != nil || !changed {
		t.Fatalf("prefer child: changed=%t err=%v", changed, err)
	}
	g, attention = readGroup([]string{child})
	if g.EntryID != child || g.FailedID != "" || g.UnreadID != "" || g.PausedID != "" || attention != 0 {
		t.Fatalf("clean current branch polluted by non-current branches: group=%+v attention=%d", g, attention)
	}
	// Live work (executing and awaiting answer) on another open branch stays reachable.
	_, _, err = s.BeginRun(ctx, sibling, "sib-run", "u2", "Ask question")
	must(err)
	g, attention = readGroup([]string{child})
	if g.EntryID != child || g.ExecutingID != sibling || g.RunningID != sibling || attention != 0 {
		t.Fatalf("other branch executing state not exposed: group=%+v attention=%d", g, attention)
	}
	questions := []question.Question{{Question: "Proceed?", Options: []question.Option{{Label: "Yes"}}}}
	pending := &PendingReply{CallID: "ask", Kind: "question", Content: question.Format(questions), Questions: questions}
	_, err = s.FinishRunWithPending(ctx, sibling, "sib-run", "a2", "succeeded", pending.Content, pending)
	must(err)
	g, attention = readGroup([]string{child})
	if g.EntryID != child || g.AwaitingID != sibling || g.UnreadID != "" || attention != 1 {
		t.Fatalf("other branch awaiting question should stay reachable without leaking unread: group=%+v attention=%d", g, attention)
	}
	// Closing root leaves current branch child open and worker attention bound to child.
	must(s.SetOpen(ctx, root, false))
	must(s.SetOpen(ctx, sibling, false))
	if _, att := readGroup([]string{child}); att != 0 {
		t.Fatalf("open child with running worker should not need attention: got %d", att)
	}
	if _, att := readGroup([]string{}); att != 1 {
		t.Fatalf("open child of closed root without worker should need attention: got %d", att)
	}
}

func TestBranchTitleBelongsToRoot(t *testing.T) {
	ctx := context.Background()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	s, err := Open(filepath.Join(t.TempDir(), "titles.db"))
	must(err)
	defer s.Close()
	root, child := uuid.NewString(), uuid.NewString()
	created, err := s.Create(ctx, root, "Root title")
	must(err)
	point, _, err := s.BeginRun(ctx, root, "run", "fork-point", "independent history")
	must(err)
	_, err = s.FinishRun(ctx, root, "run", "reply", "succeeded", "root reply")
	must(err)
	_, err = s.Fork(ctx, root, child, point.ID)
	must(err)

	// Preserve a title and event written to the child by an older version.
	tx, err := s.begin(ctx, nil)
	must(err)
	defer tx.Rollback()
	must(tx.Model(&sessionRow{}).Where("id=?", child).Updates(map[string]any{
		"title": "Legacy branch title", "created_at": "2025-01-02T01:02:03Z",
	}).Error)
	legacy, err := appendEvent(ctx, tx, child, "session_renamed", map[string]string{"title": "Legacy branch title"})
	must(err)
	must(tx.Commit().Error)

	read := func(id, title string) SyncCheckpoint {
		t.Helper()
		item, err := s.Get(ctx, id)
		must(err)
		if item.ID != id || item.Title != title {
			t.Fatalf("session %s: title %q, want %q", id, item.Title, title)
		}
		cp, err := s.Checkpoint(ctx, id)
		must(err)
		snap, err := s.ConversationSnapshot(ctx, id, MaxConversationSnapshotLimit)
		must(err)
		if cp.Session.Title != title || snap.Session.Title != title || cp.Session.ID != id || snap.Session.ID != id {
			t.Fatalf("%s read different titles: checkpoint %q, snapshot %q", id, cp.Session.Title, snap.Session.Title)
		}
		return cp
	}
	before := read(child, "Root title")
	if before.Session.TitleCreatedAt != created.CreatedAt || before.Session.CreatedAt == created.CreatedAt {
		t.Fatalf("the default title must use the root's creation time without changing branch metadata: %+v", before.Session)
	}
	renamed, err := s.Rename(ctx, child, "Renamed from child")
	must(err)
	rootPoint := read(root, "Renamed from child")
	cp := read(child, "Renamed from child")
	if renamed.SessionID != root || renamed.Kind != "session_renamed" || renamed.Sequence != rootPoint.ThroughSequence ||
		cp.Session.TitleThroughSequence != renamed.Sequence || cp.ThroughSequence != legacy.Sequence {
		t.Fatalf("title revision must be rooted without changing the child cursor: %+v, %+v", renamed, cp)
	}
	var raw sessionRow
	must(s.orm.WithContext(ctx).Take(&raw, "id=?", child).Error)
	if raw.Title != "Legacy branch title" {
		t.Fatalf("legacy title was rewritten: %q", raw.Title)
	}
	if page, err := s.SessionPage(ctx, Pagination{Page: 1, PageSize: 10}, SessionSearch{Text: "Renamed from child"}, true); err != nil || len(page.Items) != 1 || page.Items[0].ID != root || page.Items[0].Title != "Renamed from child" {
		t.Fatalf("search/index did not find the renamed group: %+v, %v", page, err)
	}
}
