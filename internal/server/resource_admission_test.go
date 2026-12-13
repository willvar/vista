package server

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"vista/internal/resources"
	"vista/internal/store"
)

type watchedBody struct {
	*bytes.Reader
	read bool
}

func (r *watchedBody) Read(p []byte) (int, error) { r.read = true; return r.Reader.Read(p) }
func TestRawUploadsPreserveResumableBudget(t *testing.T) {
	a := storageAppFixture(t)
	lib := a.store.ResourceControl().Library
	ctx := t.Context()
	stamp, err := lib.Stamp(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err = lib.SetQuota(ctx, stamp.BackendID, 32); err != nil {
		t.Fatal(err)
	}
	if err = lib.Reserve(ctx, stamp, "paused", 16); err != nil {
		t.Fatal(err)
	}
	send := func(n int64, code int, read bool) {
		t.Helper()
		body := &watchedBody{Reader: bytes.NewReader(bytes.Repeat([]byte("x"), 16))}
		r := httptest.NewRequest(http.MethodPost, "/api/drafts/home/attachments?revision=0&name=demo", body)
		r.ContentLength = n
		w := httptest.NewRecorder()
		a.handler().ServeHTTP(w, r)
		if w.Code != code || body.read != read {
			t.Fatalf("size %d: code=%d consumed=%v, want %d %v", n, w.Code, body.read, code, read)
		}
	}
	send(17, http.StatusInsufficientStorage, false)
	send(-1, http.StatusLengthRequired, false)
	send(16, http.StatusOK, true)
	if err = lib.Release(ctx, "paused"); err != nil {
		t.Fatal(err)
	}
	if err = lib.Reserve(ctx, stamp, "raw-interrupted", 10); err != nil {
		t.Fatal(err)
	}
	if err = lib.Reserve(ctx, stamp, "durable", 6); err != nil {
		t.Fatal(err)
	}
	if err = lib.RecoverRawUploads(ctx); err != nil {
		t.Fatal(err)
	}
	if cap, used, held, err := lib.Quota(ctx, stamp.BackendID); err != nil || cap != 32 || used != 16 || held != 6 {
		t.Fatalf("quota %d used %d held %d: %v", cap, used, held, err)
	}
}

func TestOverBudgetMessageDoesNotReplaceDraft(t *testing.T) {
	a := storageAppFixture(t)
	ctx := t.Context()
	lib := a.store.ResourceControl().Library
	if err := lib.SetQuota(ctx, resources.LocalBackend, 2048); err != nil {
		t.Fatal(err)
	}
	draft, err := a.store.SaveDraft(ctx, store.HomeDraft, store.Draft{Text: "not lost"})
	if err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest(http.MethodPut, "/api/drafts/home", strings.NewReader(`{"revision":1,"text":"`+strings.Repeat("x", 65537)+`"}`))
	w := httptest.NewRecorder()
	a.handler().ServeHTTP(w, r)
	if w.Code != http.StatusInsufficientStorage {
		t.Fatalf("over quota returned %d", w.Code)
	}
	restored, err := a.store.Draft(ctx, store.HomeDraft)
	if err != nil || restored.Revision != draft.Revision || restored.Text != draft.Text {
		t.Fatalf("draft lost: %v", err)
	}
}
