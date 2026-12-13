package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"vista/internal/store"
)

// Inspect the public wire projection, not the quota implementation. An upload
// may span many requests and must never surface as a partial draft attachment.
type storageAccounting struct {
	Limit      int64 `json:"limitBytes"`
	Used       int64 `json:"usedBytes"`
	Reserved   int64 `json:"reservedBytes"`
	Available  int64 `json:"availableBytes"`
	Emergency  int64 `json:"emergencyBytes"`
	Target     int64 `json:"emergencyTargetBytes"`
	Configured bool  `json:"configured"`
}

func readBudget(t *testing.T, a *App) (string, storageAccounting) {
	t.Helper()
	status, state, b := storageRequest(t, a, nil)
	var observed struct {
		Capacity *storageAccounting `json:"capacity"`
	}
	if status != 200 || state.Config == nil || json.Unmarshal(b, &observed) != nil || observed.Capacity == nil {
		t.Fatalf("invalid storage projection: %d %s", status, b)
	}
	return state.Config.Revision, *observed.Capacity
}
func setBudget(t *testing.T, a *App, n int64) storageAccounting {
	t.Helper()
	rev, _ := readBudget(t, a)
	code, _, b := storageRequest(t, a, map[string]any{"action": "capacity", "revision": rev, "capacityBytes": n})
	if code < 200 || code > 299 {
		t.Fatalf("set capacity: %d %s", code, b)
	}
	_, c := readBudget(t, a)
	if c.Limit != n || !c.Configured {
		t.Fatalf("not configured: %+v", c)
	}
	return c
}
func budgetCall(t *testing.T, a *App, method, path string, body io.Reader) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(method, "/api/"+path, body).WithContext(t.Context())
	if method == http.MethodPost || method == http.MethodPut {
		r.Header.Set("Content-Type", "application/json")
	} else if method == http.MethodPatch {
		r.Header.Set("Content-Type", "application/octet-stream")
	}
	w := httptest.NewRecorder()
	a.handler().ServeHTTP(w, r)
	return w
}
func successJSON(t *testing.T, w *httptest.ResponseRecorder, v any) {
	t.Helper()
	if w.Code < 200 || w.Code >= 300 {
		t.Fatalf("operation failed: %d %s", w.Code, w.Body.String())
	}
	if v != nil {
		if err := json.Unmarshal(w.Body.Bytes(), v); err != nil {
			t.Fatal(err)
		}
	}
}

func TestUploadBudgetAcrossDraftAndStorage(t *testing.T) {
	a := storageAppFixture(t)
	const limit = 8 << 20
	// An original published by the previous layout must count even if it
	// predates the first capacity setting.
	old := []byte("before configuring capacity")
	d, err := a.store.UploadDraftImage(a.ctx, store.HomeDraft, 0, "earlier.txt", "text/plain", bytes.NewReader(old), true)
	if err != nil {
		t.Fatal(err)
	}
	c := setBudget(t, a, limit)
	if c.Used != int64(len(old)) || c.Reserved != 0 || c.Available != limit-int64(len(old)) || c.Emergency <= 0 || c.Target != c.Emergency {
		t.Fatalf("initial budget %+v", c)
	}
	read := budgetCall(t, a, "GET", "drafts/home/images/"+d.Images[0].Hash, nil)
	if read.Code != 200 || !bytes.Equal(read.Body.Bytes(), old) {
		t.Fatal("old draft bytes lost")
	}
	const root = "drafts/home/uploads"
	payload := bytes.Repeat([]byte("12345678"), 391017)
	start := func(n int) *httptest.ResponseRecorder {
		b, _ := json.Marshal(map[string]any{"revision": d.Revision, "bytes": n, "name": "new.bin", "sha256": fmt.Sprintf("%x", sha256.Sum256(payload))})
		return budgetCall(t, a, "POST", root, bytes.NewReader(b))
	}
	type status struct {
		ID         string `json:"id"`
		Offset     int    `json:"offset"`
		ChunkBytes int    `json:"chunkBytes"`
	}
	var u status
	successJSON(t, start(len(payload)), &u)
	if u.ID == "" || u.Offset != 0 || u.ChunkBytes < 1 {
		t.Fatal("missing upload receipt")
	}
	_, c = readBudget(t, a)
	if c.Reserved != int64(len(payload)) || c.Available != limit-int64(len(old)+len(payload)) {
		t.Fatalf("reservation not accounted %+v", c)
	}
	if w := start(limit); w.Code != 507 {
		t.Fatalf("second upload overcommitted: %d", w.Code)
	}
	if _, err = a.store.UploadDraftImage(a.ctx, store.HomeDraft, d.Revision, "excess.txt", "text/plain", io.LimitReader(strings.NewReader(strings.Repeat("z", limit)), limit), true); err == nil {
		t.Fatal("an ordinary publication overbooked the reservation")
	}
	path := root + "/" + u.ID
	for off := 0; off < len(payload); {
		end := min(off+u.ChunkBytes, len(payload))
		w := budgetCall(t, a, "PATCH", fmt.Sprintf("%s?offset=%d", path, off), bytes.NewReader(payload[off:end]))
		var next status
		successJSON(t, w, &next)
		if next.Offset != end {
			t.Fatalf("confirmed %d want %d", next.Offset, end)
		}
		off = end
	}
	during, err := a.store.Draft(a.ctx, store.HomeDraft)
	if err != nil || len(during.Images) != 1 || during.Revision != d.Revision {
		t.Fatalf("partial draft publication: %v", err)
	}
	var saved store.Draft
	successJSON(t, budgetCall(t, a, "POST", path+"/complete", nil), &saved)
	if len(saved.Images) != 2 || saved.Images[1].Hash != fmt.Sprintf("%x", sha256.Sum256(payload)) {
		t.Fatal("invalid original or duplicate draft reference")
	}
	_, c = readBudget(t, a)
	if c.Reserved != 0 || c.Used != int64(len(payload)+len(old)) || c.Available+c.Used != limit {
		t.Fatalf("commit did not transfer reserved to used %+v", c)
	}
	read = budgetCall(t, a, "GET", "drafts/home/images/"+saved.Images[1].Hash, nil)
	if read.Code != 200 || !bytes.Equal(read.Body.Bytes(), payload) {
		t.Fatalf("download differs: %d %d", read.Code, read.Body.Len())
	}
	if _, err = a.store.SaveDraft(a.ctx, store.HomeDraft, store.Draft{Revision: saved.Revision}); err != nil {
		t.Fatal(err)
	}
	_, after := readBudget(t, a)
	if after.Used != c.Used {
		t.Fatalf("deleting a reference incorrectly credits a retained original: %+v", after)
	}
	if n, _, err := a.store.CleanResources(a.ctx, nil); err != nil || n != 2 {
		t.Fatalf("cleanup count=%d err=%v", n, err)
	}
	_, after = readBudget(t, a)
	if after.Used != 0 || after.Available != limit || after.Reserved != 0 {
		t.Fatalf("space not returned %+v", after)
	}
}
