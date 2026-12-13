package store

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"vista/internal/question"
	"vista/internal/workerproto"
)

func TestMessageTextDraftOwnershipAndRestoration(t *testing.T) {
	db, err := Open(filepath.Join(t.TempDir(), "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx := t.Context()
	for _, id := range []string{"here", "elsewhere"} {
		if _, err := db.Create(ctx, id, id); err != nil {
			t.Fatal(err)
		}
	}
	original := " \t\r\n" + strings.Repeat("文字🙂", 16000) + "\x00tail\n "
	hash := fmt.Sprintf("%x", sha256.Sum256([]byte(original)))
	draft, err := db.SaveDraft(ctx, HomeDraft, Draft{Text: original})
	if err != nil || draft.TextRef == nil || draft.TextRef.Hash != hash || !draft.TextRef.MessageText || len(draft.Images) != 0 {
		t.Fatalf("derived draft ref: %+v %v", draft.TextRef, err)
	}
	var stored string
	if err := db.orm.WithContext(ctx).Raw(`SELECT text FROM drafts WHERE key=?`, HomeDraft).Row().Scan(&stored); err != nil || stored != "" {
		t.Fatalf("draft duplicated %d bytes: %v", len(stored), err)
	}
	if _, err := db.SessionResource(ctx, "here", hash); !errors.Is(err, ErrNotFound) {
		t.Fatalf("draft already in session: %v", err)
	}
	if removed, _, err := db.CleanResources(ctx, nil); err != nil || removed != 0 {
		t.Fatalf("draft cleanup %d %v", removed, err)
	}
	// Identical content and filename are not evidence of user instructions.
	draft, err = db.UploadDraftImage(ctx, HomeDraft, draft.Revision, "message.txt", "text/plain", strings.NewReader(original), true)
	if err != nil || draft.Text != original || len(draft.Images) != 1 || draft.Images[0].MessageText {
		t.Fatalf("upload lost text or changed provenance: %v", err)
	}
	restored, err := db.Draft(ctx, HomeDraft)
	if err != nil || restored.Text != original || len(restored.Images) != 1 || restored.Images[0].MessageText {
		t.Fatalf("draft roundtrip: %v", err)
	}
	version := &DraftVersion{Key: HomeDraft, Revision: draft.Revision}
	ordinary := Image{Hash: hash, Name: "message.txt", Bytes: int64(len(original)), MediaType: "text/plain", ReferenceOnly: true}
	m, e, err := db.BeginDraftRun(ctx, "here", "run", "user", original, []Image{ordinary}, version)
	if err != nil || m.ImageCount != 2 || len(m.Content) > 1024 || len(e.Data) > 4096 {
		t.Fatalf("message count=%d preview=%d event=%d err=%v", m.ImageCount, len(m.Content), len(e.Data), err)
	}
	if _, err := db.DraftImage(ctx, HomeDraft, hash); !errors.Is(err, ErrNotFound) {
		t.Fatalf("consumed draft still owns original: %v", err)
	}
	if _, err := db.SessionResource(ctx, "elsewhere", hash); !errors.Is(err, ErrNotFound) {
		t.Fatalf("resource leaked: %v", err)
	}
	if _, err := db.SessionResource(ctx, "here", hash); err != nil {
		t.Fatal(err)
	}
	if refs, err := db.SessionOutputs(ctx, "here", "", 10); err != nil || len(refs) != 0 {
		t.Fatalf("user message appeared in outputs: %+v %v", refs, err)
	}
	refs, err := db.MessageResources(ctx, "here", m.ID)
	if err != nil || len(refs) != 2 || refs[0].MessageText || refs[1] != *draft.TextRef || !refs[1].ReferenceOnly || refs[1].MediaType != "text/plain" || refs[1].Name != "message.txt" {
		t.Fatalf("message refs: %+v %v", refs, err)
	}
	edit, attachments, _, err := db.HistoryDraft(ctx, "here", m.ID)
	if err != nil || edit.Content != original || edit.ImageCount != 1 || len(attachments) != 1 || attachments[0] != ordinary.Ref() {
		t.Fatalf("editable text=%d refs=%+v err=%v", len(edit.Content), attachments, err)
	}
}

func TestMessageTextQueueThresholdAndDelivery(t *testing.T) {
	if workerproto.MaxPromptBytes != 8192 {
		t.Fatal("internal prompt budget changed")
	}
	db, err := Open(filepath.Join(t.TempDir(), "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx := t.Context()
	if _, err := db.Create(ctx, "s", "test"); err != nil {
		t.Fatal(err)
	}
	inline := " " + strings.Repeat("界", 21844) + "\n  "
	if m, _, err := db.BeginRun(ctx, "s", "run", "msg", inline); err != nil || len(inline) != 65536 || m.Content != inline || m.ImageCount != 0 {
		t.Fatalf("inline=%d err=%v", len(m.Content), err)
	}
	original := inline + " "
	for _, id := range []string{"edit", "next"} {
		q, _, err := db.QueueInput(ctx, "s", id, original)
		if err != nil || !q.MessageText || q.ImageCount != 1 || len(q.Content) > 1024 {
			t.Fatalf("queue: %v", err)
		}
	}
	if _, _, err := db.UpdateInput(ctx, "s", "edit", "  "); !errors.Is(err, ErrEmptyInput) {
		t.Fatalf("empty edit: %v", err)
	}
	if q, _, err := db.UpdateInput(ctx, "s", "edit", inline); err != nil || q.MessageText || q.ImageCount != 0 || q.Content != inline {
		t.Fatalf("shrinking edit: %v", err)
	}
	if _, _, err := db.UpdateInput(ctx, "s", "edit", original+"end"); err != nil {
		t.Fatal(err)
	}
	pending, err := db.PendingInputs(ctx, "s")
	if err != nil || len(pending) != 2 || !pending[0].MessageText || !pending[1].MessageText {
		t.Fatalf("pending %d %v", len(pending), err)
	}
	first, err := db.DeliverInput(ctx, "s", "run", "edit", "edit-msg")
	if err != nil || first == nil {
		t.Fatalf("delivery: %v", err)
	}
	if _, err := db.FinishRun(ctx, "s", "run", "done", "succeeded", "done"); err != nil {
		t.Fatal(err)
	}
	second, err := db.BeginQueuedRun(ctx, "s", "next", "new-run", "next-msg")
	if err != nil || second == nil {
		t.Fatalf("queued run: %v", err)
	}
	for id, want := range map[string]string{first.ID: original + "end", second.ID: original} {
		edit, refs, _, err := db.HistoryDraft(ctx, "s", id)
		if err != nil || edit.Content != want || len(refs) != 0 {
			t.Fatalf("lost original for %s: %d %v", id, len(edit.Content), err)
		}
	}
}

func TestMessageTextScheduledPromptAndQuestion(t *testing.T) {
	db, item := newScheduledStore(t)
	ctx, now := t.Context(), time.Now().UnixMilli()
	item.Prompt = "  " + strings.Repeat("long\n", 30000) + "\t"
	item, err := db.SaveSchedule(ctx, item, now)
	if err != nil {
		t.Fatal(err)
	}
	if staged, err := db.StageSchedule(ctx, item.ID, now); err != nil || !staged {
		t.Fatalf("stage schedule: %t %v", staged, err)
	}
	_, runs, _, err := db.ScheduleWork(ctx, now)
	if err != nil || len(runs) != 1 {
		t.Fatalf("occurrences: %d %v", len(runs), err)
	}
	m, err := db.BeginScheduledRun(ctx, item, runs[0], "s", "run", "prompt", "test", now)
	if err != nil || m.ImageCount != 1 {
		t.Fatalf("schedule: %v", err)
	}
	if edit, _, _, err := db.HistoryDraft(ctx, "s", m.ID); err != nil || edit.Content != item.Prompt {
		t.Fatalf("schedule original: %v", err)
	}
	questions := []question.Question{{Question: "What?"}}
	pending := &PendingReply{CallID: "ask", Kind: "question", Content: question.Format(questions), Questions: questions}
	if _, err := db.FinishRunWithPending(ctx, "s", "run", "question", "succeeded", pending.Content, pending); err != nil {
		t.Fatal(err)
	}
	reply := question.Reply{RunID: "run", CallID: "ask", Answers: []question.Answer{{Text: item.Prompt}}}
	answer, _, err := db.BeginQuestionRun(ctx, "s", "new", "reply", reply)
	if err != nil || answer.QuestionCallID != "ask" || answer.ImageCount != 1 {
		t.Fatalf("question: %v", err)
	}
	if edit, _, _, err := db.HistoryDraft(ctx, "s", answer.ID); err != nil || edit.Content != "1. What?\n\n"+item.Prompt {
		t.Fatalf("answer original: %v", err)
	}
	if _, _, err := db.BeginQuestionRun(ctx, "s", "again", "twice", reply); !errors.Is(err, ErrNoPendingQuestion) {
		t.Fatalf("repeated question: %v", err)
	}
}

func TestMessageTextInterruptedReplacementAndWithdrawal(t *testing.T) {
	ctx := t.Context()
	db, err := Open(filepath.Join(t.TempDir(), "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Create(ctx, "session", "edit"); err != nil {
		t.Fatal(err)
	}
	original := strings.Repeat("abc\n", 33000)
	if _, _, err := db.BeginRun(ctx, "session", "old", "original", original); err != nil {
		t.Fatal(err)
	}
	if _, err := db.FinishRun(ctx, "session", "old", "", "interrupted", "interrupted"); err != nil {
		t.Fatal(err)
	}
	edit, refs, change, err := db.HistoryDraft(ctx, "session", "original")
	if err != nil || edit.Content != original || len(refs) != 0 {
		t.Fatalf("edit interrupted request: %v", err)
	}
	updated := edit.Content + " \tupdated\n"
	if _, _, err := db.BeginReplacementRun(ctx, "session", "new", "replacement", edit.ID, updated, nil, change, "", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := db.FinishRun(ctx, "session", "new", "done", "succeeded", "done"); err != nil {
		t.Fatal(err)
	}
	preview, refs, change, err := db.HistoryDraft(ctx, "session", "replacement")
	if err != nil || preview.Content != updated || len(refs) != 0 {
		t.Fatalf("replacement lost text: %v", err)
	}
	if _, _, err := db.WithdrawInPlace(ctx, "session", preview.ID, change); err != nil {
		t.Fatal(err)
	}
}
