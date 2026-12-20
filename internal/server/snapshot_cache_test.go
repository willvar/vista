package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"vista/internal/provider"
	"vista/internal/store"
)

func TestIdleSnapshotCacheNeverReusesUnversionedMetadata(t *testing.T) {
	ctx := t.Context()
	s, err := store.Open(filepath.Join(t.TempDir(), "snapshot.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	const id = "test-session"
	if _, err = s.Create(ctx, id, "Saved"); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 25; i++ {
		r := fmt.Sprintf("run-%d", i)
		if _, _, err = s.BeginRun(ctx, id, r, r+"-q", "question"); err != nil {
			t.Fatal(err)
		}
		if _, err = s.FinishRun(ctx, id, r, r+"-a", "succeeded", "answer"); err != nil {
			t.Fatal(err)
		}
	}
	a := &App{store: s}
	read := func(query string) []byte {
		t.Helper()
		w := httptest.NewRecorder()
		a.conversationSnapshot(w, httptest.NewRequest("GET", "/snapshot"+query, nil), id)
		if w.Code != 200 {
			t.Fatalf("snapshot: %d", w.Code)
		}
		return w.Body.Bytes()
	}
	x := read("")
	version, ok := s.SnapshotRevision(ctx)
	if !ok {
		t.Fatal("missing revision")
	}
	entry, ok := a.idleSnapshots.get().GetIfPresent(snapshotCacheKey{id, version, store.MaxConversationSnapshotLimit, false, provider.ModelCatalogRevision()})
	if !ok || !bytes.Equal(x, entry) || !bytes.Equal(x, read("")) {
		t.Fatal("idle snapshot was not reused")
	}
	for _, query := range []string{"?limit=", "?limit=0", "?limit=-1", "?limit=101", "?limit=2.5", "?limit=3&limit=4"} {
		w := httptest.NewRecorder()
		a.conversationSnapshot(w, httptest.NewRequest("GET", "/snapshot"+query, nil), id)
		if w.Code != 400 {
			t.Fatalf("%s: got status %d", query, w.Code)
		}
	}
	var full, small, exact store.ConversationSnapshot
	compact := read("?limit=3")
	for _, item := range []struct {
		body []byte
		view *store.ConversationSnapshot
	}{{x, &full}, {compact, &small}, {read("?limit=50"), &exact}} {
		if err := json.Unmarshal(item.body, item.view); err != nil {
			t.Fatal(err)
		}
	}
	if len(full.Messages) != 50 || len(small.Messages) != 3 || len(small.Events) != 3 || !small.HasOlder || !small.HasOlderEvents ||
		small.EventsBefore != small.Events[0].Sequence || small.Messages[0].Sequence != full.Messages[47].Sequence ||
		small.ThroughSequence != full.ThroughSequence || small.Session.LatestReplySequence != full.Session.LatestReplySequence ||
		exact.HasOlder || exact.HasOlderEvents || len(exact.Messages) != 50 || len(exact.Events) != 50 {
		t.Fatal("changing the page size changed committed state or returned the wrong history window")
	}
	entry, ok = a.idleSnapshots.get().GetIfPresent(snapshotCacheKey{id, version, 3, false, provider.ModelCatalogRevision()})
	if !ok || !bytes.Equal(compact, entry) || !bytes.Equal(compact, read("?limit=3")) || !bytes.Equal(x, read("")) || len(compact) >= len(x) {
		t.Fatal("snapshot sizes did not remain separate in the cache")
	}
	seeded := read("?limit=3&opening=1")
	var opening store.ConversationSnapshot
	if err = json.Unmarshal(seeded, &opening); err != nil {
		t.Fatal(err)
	}
	if len(opening.OpeningRuns) != 2 || opening.OpeningRuns[0].RunID != "run-24" || opening.OpeningRuns[1].RunID != "run-23" ||
		opening.ThroughSequence != small.ThroughSequence || len(opening.Events) != len(small.Events) || len(opening.Messages) != len(small.Messages) {
		t.Fatalf("opening changed the durable snapshot or missed the complete tail: %#v", opening.OpeningRuns)
	}
	if !bytes.Equal(seeded, read("?limit=3&opening=1")) || !bytes.Equal(compact, read("?limit=3")) || bytes.Contains(compact, []byte(`"openingRuns"`)) {
		t.Fatal("opening cache entry replaced the ordinary snapshot")
	}
	if err = s.SetPinned(ctx, id, true); err != nil {
		t.Fatal(err)
	}
	y := read("")
	if bytes.Equal(x, y) || !bytes.Contains(y, []byte(`"pinned":true`)) || !bytes.Contains(read("?limit=3"), []byte(`"pinned":true`)) {
		t.Fatal("served stale metadata after commit")
	}
	const background = "background-run"
	if _, _, err = s.BeginRun(ctx, id, background, "background-q", "start job"); err != nil {
		t.Fatal(err)
	}
	if event, err := s.RecordJob(ctx, store.Job{ID: "job", SessionID: id, RunID: background, Status: "starting"}); err != nil || event == nil {
		t.Fatalf("record background job: event=%v err=%v", event != nil, err)
	}
	if _, err = s.FinishRun(ctx, id, background, "background-a", "succeeded", "job started"); err != nil {
		t.Fatal(err)
	}

	checkBackgroundOpening := func(wantRun string, wantQueued int) {
		t.Helper()
		var active store.ConversationSnapshot
		if err := json.Unmarshal(read("?limit=3&opening=1"), &active); err != nil {
			t.Fatal(err)
		}
		if !active.Session.Running || active.Session.Executing || len(active.QueuedInputs) != wantQueued ||
			len(active.OpeningRuns) != 2 || active.OpeningRuns[0].RunID != wantRun {
			t.Fatalf("non-idle opening lost the completed tail or queue: running=%v executing=%v queued=%d seeds=%d",
				active.Session.Running, active.Session.Executing, len(active.QueuedInputs), len(active.OpeningRuns))
		}
		rev, ok := s.SnapshotRevision(ctx)
		if !ok {
			t.Fatal("missing snapshot revision")
		}
		if _, ok := a.idleSnapshots.get().GetIfPresent(snapshotCacheKey{id, rev, 3, true, provider.ModelCatalogRevision()}); ok {
			t.Fatal("non-idle opening snapshot was cached")
		}
	}
	checkBackgroundOpening(background, 0)
	const working = "working"
	if _, _, err = s.BeginRun(ctx, id, working, "current", "new input"); err != nil {
		t.Fatal(err)
	}
	if _, _, err = s.QueueInput(ctx, id, "queued", "follow up"); err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(read("?limit=3&opening=1"), []byte(`"openingRuns"`)) {
		t.Fatal("unfinished new tail advertised a complete opening seed")
	}
	_ = read("")
	version, ok = s.SnapshotRevision(ctx)
	if !ok {
		t.Fatal("missing active revision")
	}
	if _, ok = a.idleSnapshots.get().GetIfPresent(snapshotCacheKey{id, version, store.MaxConversationSnapshotLimit, false, provider.ModelCatalogRevision()}); ok {
		t.Fatal("active snapshot was cached")
	}
	if _, err = s.FinishRun(ctx, id, working, "working-a", "succeeded", "follow-up answer"); err != nil {
		t.Fatal(err)
	}
	checkBackgroundOpening(working, 1)
}
