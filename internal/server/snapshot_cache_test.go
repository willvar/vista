package server

import (
	"bytes"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"testing"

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
	read := func() []byte {
		t.Helper()
		w := httptest.NewRecorder()
		a.conversationSnapshot(w, httptest.NewRequest("GET", "/", nil), id)
		if w.Code != 200 {
			t.Fatalf("snapshot: %d", w.Code)
		}
		return w.Body.Bytes()
	}
	x := read()
	version, ok := s.SnapshotRevision(ctx)
	if !ok {
		t.Fatal("missing revision")
	}
	entry, ok := a.idleSnapshots.get().GetIfPresent(snapshotCacheKey{id, version})
	if !ok || !bytes.Equal(x, entry) || !bytes.Equal(x, read()) {
		t.Fatal("idle snapshot was not reused")
	}
	if err = s.SetPinned(ctx, id, true); err != nil {
		t.Fatal(err)
	}
	y := read()
	if bytes.Equal(x, y) || !bytes.Contains(y, []byte(`"pinned":true`)) {
		t.Fatal("served stale metadata after commit")
	}
	if _, _, err = s.BeginRun(ctx, id, "working", "current", "new input"); err != nil {
		t.Fatal(err)
	}
	_ = read()
	version, ok = s.SnapshotRevision(ctx)
	if !ok {
		t.Fatal("missing active revision")
	}
	if _, ok = a.idleSnapshots.get().GetIfPresent(snapshotCacheKey{id, version}); ok {
		t.Fatal("active snapshot was cached")
	}
}
