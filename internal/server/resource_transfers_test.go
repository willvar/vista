package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"testing/iotest"
	"time"

	"github.com/google/uuid"
	"vista/internal/resources"
	"vista/internal/store"
)

const homeTransfers = "/api/drafts/home/uploads"

func transferApp(t *testing.T, dir string) *App {
	t.Helper()
	db, err := store.Open(filepath.Join(dir, "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return &App{dir: dir, store: db, ctx: t.Context(), workers: make(map[string]*worker)}
}

func transferRequest(t *testing.T, h http.Handler, method, path string, body io.Reader, want int) []byte {
	t.Helper()
	r := httptest.NewRequest(method, path, body)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != want || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("%s %s: got %d, want %d: %.256s", method, path, w.Code, want, w.Body.Bytes())
	}
	return w.Body.Bytes()
}

func checkTransferStatus(t *testing.T, data []byte, size, offset int64) string {
	t.Helper()
	var status map[string]any
	if json.Unmarshal(data, &status) != nil || len(status) != 4 || status["offset"] != float64(offset) || status["bytes"] != float64(size) || status["chunkBytes"] != float64(1<<20) {
		t.Fatalf("unexpected upload status: %.256s", data)
	}
	id, ok := status["id"].(string)
	if !ok || uuid.Validate(id) != nil {
		t.Fatal("missing upload ID")
	}
	return id
}

func TestResourceTransferDraftRecoveryAndReceipt(t *testing.T) {
	dir := t.TempDir()
	app := transferApp(t, dir)
	h := app.handler()
	ctx := t.Context()
	if _, err := app.store.SaveDraft(ctx, store.HomeDraft, store.Draft{Text: "keep this"}); err != nil {
		t.Fatal(err)
	}
	data := strings.Repeat("a", 1<<20) + "end"
	hash := fmt.Sprintf("%x", sha256.Sum256([]byte(data)))
	body := fmt.Sprintf(`{"name":"sample.txt","bytes":%d,"revision":1,"sha256":"%s"}`, len(data), hash)
	size := int64(len(data))
	id := checkTransferStatus(t, transferRequest(t, h, "POST", homeTransfers, strings.NewReader(body), 200), size, 0)
	path := homeTransfers + "/" + id
	file := filepath.Join(app.transferDir(id), "data")
	for _, name := range []string{app.transferDir(id), file, filepath.Join(app.transferDir(id), "manifest")} {
		if info, err := os.Stat(name); err != nil || runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0 {
			t.Fatal("missing or non-private upload state", err)
		}
	}
	transferRequest(t, h, "POST", path+"/complete", nil, 409)
	transferRequest(t, h, "PATCH", path+"?offset=0", io.MultiReader(strings.NewReader(data)), 413)
	transferRequest(t, h, "PATCH", path+"?offset=0", io.MultiReader(strings.NewReader("bad"), iotest.ErrReader(io.ErrUnexpectedEOF)), 400)
	checkTransferStatus(t, transferRequest(t, h, "GET", path, nil, 200), size, 0)
	checkTransferStatus(t, transferRequest(t, h, "PATCH", path+"?offset=0", strings.NewReader(data[:1<<20]), 200), size, 1<<20)
	transferRequest(t, h, "PATCH", path+"?offset=0", strings.NewReader("x"), 409)
	if err := app.store.Close(); err != nil {
		t.Fatal(err)
	}
	// Simulate a crash between data sync and manifest replacement.
	if err := os.Truncate(file, size+99); err != nil {
		t.Fatal(err)
	}
	app = transferApp(t, dir)
	app.sweepTransfers(ctx, time.Now())
	h = app.handler()
	checkTransferStatus(t, transferRequest(t, h, "GET", path, nil, 200), size, 1<<20)
	transferRequest(t, h, "PATCH", path+"?offset=1048576", strings.NewReader("ends"), 413)
	checkTransferStatus(t, transferRequest(t, h, "PATCH", path+"?offset=1048576", strings.NewReader("end"), 200), size, size)
	before := app.updates.revisions["drafts"]
	result := transferRequest(t, h, "POST", path+"/complete", nil, 200)
	var saved store.Draft
	if json.Unmarshal(result, &saved) != nil || saved.Revision != 2 || saved.Text != "keep this" || len(saved.Images) != 1 || !saved.Images[0].ReferenceOnly || saved.Images[0].Hash != hash || saved.Images[0].Name != "sample.txt" || saved.Images[0].MediaType != "text/plain" {
		t.Fatalf("wrong draft receipt: %.256s", result)
	}
	if _, err := os.Stat(file); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("completed transfer retained staging data", err)
	}
	if got := transferRequest(t, h, "GET", "/api/drafts/home/images/"+hash, nil, 200); string(got) != data {
		t.Fatal("server did not retain verified original")
	}
	if replay := transferRequest(t, h, "POST", path+"/complete", nil, 200); !bytes.Equal(replay, result) || app.updates.revisions["drafts"] != before+1 {
		t.Fatal("repeated completion mutated the draft")
	}
	if err := app.store.Close(); err != nil {
		t.Fatal(err)
	}
	app = transferApp(t, dir)
	saved.Text = "edited"
	if _, err := app.store.SaveDraft(ctx, store.HomeDraft, saved); err != nil {
		t.Fatal(err)
	}
	if replay := transferRequest(t, app.handler(), "POST", path+"/complete", nil, 200); !bytes.Equal(replay, result) {
		t.Fatal("lost receipt after restart")
	}
	if current, err := app.store.Draft(ctx, store.HomeDraft); err != nil || current.Text != "edited" || current.Revision != 3 || len(current.Images) != 1 {
		t.Fatal("replay overwrote a newer draft", err)
	}
}

func TestResourceTransferSessionScope(t *testing.T) {
	app := transferApp(t, t.TempDir())
	h := app.handler()
	ctx := t.Context()
	owner, other := uuid.NewString(), uuid.NewString()
	root := "/api/sessions/" + owner + "/uploads"
	create := func(want int) []byte {
		return transferRequest(t, h, "POST", root, strings.NewReader(`{"name":"file.bin","bytes":4}`), want)
	}
	create(404)
	for _, id := range []string{owner, other} {
		if _, err := app.store.Create(ctx, id, "session"); err != nil {
			t.Fatal(err)
		}
	}
	create(503)
	app.workers[owner] = &worker{}
	id := checkTransferStatus(t, create(200), 4, 0)
	path := root + "/" + id
	for _, foreign := range []string{"/api/sessions/" + other + "/uploads/", "/api/drafts/" + owner + "/uploads/", homeTransfers + "/"} {
		transferRequest(t, h, "GET", foreign+id, nil, 404)
		transferRequest(t, h, "DELETE", foreign+id, nil, 404)
	}
	transferRequest(t, h, "PATCH", path+"?offset=0", strings.NewReader("fLaC"), 200)
	if err := app.store.SetOpen(ctx, owner, false); err != nil {
		t.Fatal(err)
	}
	create(409)
	transferRequest(t, h, "POST", path+"/complete", nil, 409)
	if err := app.store.SetOpen(ctx, owner, true); err != nil {
		t.Fatal(err)
	}
	response := transferRequest(t, h, "POST", path+"/complete", nil, 200)
	var ref resources.Ref
	if json.Unmarshal(response, &ref) != nil || !ref.ReferenceOnly || ref.MediaType != "audio/flac" || ref.Name != "file.bin" || ref.Bytes != 4 {
		t.Fatalf("unexpected session reference: %.256s", response)
	}
	if _, err := app.store.SessionResource(ctx, owner, ref.Hash); err != nil {
		t.Fatal(err)
	}
	if _, err := app.store.SessionResource(ctx, other, ref.Hash); !errors.Is(err, store.ErrNotFound) {
		t.Fatal("foreign resource", err)
	}
	if again := transferRequest(t, h, "POST", path+"/complete", nil, 200); !bytes.Equal(again, response) || app.storageGeneration != 1 {
		t.Fatal("session publication repeated")
	}
}

func TestResourceTransferValidationAndConflicts(t *testing.T) {
	app := transferApp(t, t.TempDir())
	h := app.handler()
	ctx := t.Context()
	for _, body := range []string{`{"bytes":2,"revision":0}`, `{"name":"a","bytes":1}`, `{"name":"a","revision":0}`, `{"name":"bad\nfile","bytes":2,"revision":0}`, `{"name":"a","bytes":-1,"revision":0}`, `{"name":"a","bytes":1,"revision":0,"sha256":"xyz"}`} {
		transferRequest(t, h, "POST", homeTransfers, strings.NewReader(body), 400)
	}
	transferRequest(t, h, "POST", homeTransfers, strings.NewReader(`{"name":"a","bytes":1,"revision":1}`), 409)
	if _, err := os.Stat(app.transferDir("")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("invalid creation allocated state")
	}
	create := func(hash string) string {
		body := fmt.Sprintf(`{"name":"a","bytes":1,"revision":0,"sha256":"%s"}`, hash)
		id := checkTransferStatus(t, transferRequest(t, h, "POST", homeTransfers, strings.NewReader(body), 200), 1, 0)
		path := homeTransfers + "/" + id
		transferRequest(t, h, "PATCH", path+"?offset=0", strings.NewReader("a"), 200)
		return path
	}
	bad := create(strings.Repeat("0", 64))
	transferRequest(t, h, "POST", bad+"/complete", nil, 409)
	hash := fmt.Sprintf("%x", sha256.Sum256([]byte("a")))
	stale := create(hash)
	if err := app.store.ResourceControl().DB.WithContext(ctx).Model(&resources.RuntimeState{}).Where("id = ?", 1).Update("epoch", 2).Error; err != nil {
		t.Fatal(err)
	}
	transferRequest(t, h, "POST", stale+"/complete", nil, 409)
	stale = create(hash)
	if _, err := app.store.SaveDraft(ctx, store.HomeDraft, store.Draft{Text: "edited"}); err != nil {
		t.Fatal(err)
	}
	transferRequest(t, h, "POST", stale+"/complete", nil, 409)
	if d, err := app.store.Draft(ctx, store.HomeDraft); err != nil || len(d.Images) != 0 || d.Revision != 1 || d.Text != "edited" {
		t.Fatal("stale draft or unverified attachment committed", err)
	}
	if app.storageGeneration != 0 {
		t.Fatal("failed completion published a resource change")
	}
}

type testTransferReservations map[string]int64

func (c testTransferReservations) Reserve(_ context.Context, stamp resources.Stamp, id string, size int64) error {
	if stamp.BackendID == "" || stamp.Epoch < 1 {
		return resources.ErrStorageChanged
	}
	if size > 1024 {
		return fmt.Errorf("reserve: %w", syscall.ENOSPC)
	}
	c[id] = size
	return nil
}
func (c testTransferReservations) Release(_ context.Context, id string) error {
	delete(c, id)
	return nil
}

func TestResourceTransferReservationAndCleanup(t *testing.T) {
	app := transferApp(t, t.TempDir())
	h := app.handler()
	capacity := testTransferReservations{}
	app.transfers.capacity = capacity
	transferRequest(t, h, "POST", homeTransfers, strings.NewReader(`{"name":"a","bytes":1025,"revision":0}`), 507)
	create := func() string {
		r := transferRequest(t, h, "POST", homeTransfers, strings.NewReader(`{"name":"a","bytes":1,"revision":0}`), 200)
		id := checkTransferStatus(t, r, 1, 0)
		if capacity[id] != 1 {
			t.Fatal("missing reservation")
		}
		return homeTransfers + "/" + id
	}
	cancelled, expired, abandoned, completed := create(), create(), create(), create()
	transferRequest(t, h, "DELETE", cancelled, nil, 204)
	transferRequest(t, h, "GET", cancelled, nil, 404)
	old := time.Now().Add(-25 * time.Hour)
	if err := os.Chtimes(filepath.Join(app.transferDir(filepath.Base(expired)), "manifest"), old, old); err != nil {
		t.Fatal(err)
	}
	transferRequest(t, h, "GET", expired, nil, 404)
	transferRequest(t, h, "PATCH", completed+"?offset=0", strings.NewReader("x"), 200)
	transferRequest(t, h, "POST", completed+"/complete", nil, 200)
	if len(capacity) != 1 || capacity[filepath.Base(abandoned)] != 1 {
		t.Fatal("reservation leaked after cancellation, expiry or publication")
	}
	app.sweepTransfers(t.Context(), time.Now().Add(25*time.Hour))
	if files, err := os.ReadDir(app.transferDir("")); err != nil || len(files) != 0 || len(capacity) != 0 {
		t.Fatal("sweep leaked transfer files or capacity", err)
	}
}

func TestResourceTransferConcurrentWriters(t *testing.T) {
	device := transferApp(t, t.TempDir())
	device.memoryConfig = defaultMemoryConfig
	device.memoryConfig.ConcurrentRuns = 1
	sibling := transferApp(t, t.TempDir())
	sibling.namedWorkspace = true
	sibling.workspaces = &workspaces{device: device}
	h, other := device.handler(), sibling.handler()
	create := func(h http.Handler) string {
		data := transferRequest(t, h, "POST", homeTransfers, strings.NewReader(`{"name":"a","bytes":2,"revision":0}`), 200)
		return homeTransfers + "/" + checkTransferStatus(t, data, 2, 0) + "?offset=0"
	}
	path, second := create(h), create(other)
	reader, writer := io.Pipe()
	defer writer.Close()
	done := make(chan int, 1)
	go func() {
		defer reader.Close()
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("PATCH", path, reader))
		done <- w.Code
	}()
	if _, err := writer.Write([]byte("a")); err != nil {
		t.Fatal(err)
	}
	// The first handler consumed one byte but cannot acknowledge until EOF.
	transferRequest(t, h, "PATCH", path, strings.NewReader("b"), 409)
	blocked := strings.NewReader("b")
	transferRequest(t, other, "PATCH", second, blocked, 503)
	if blocked.Len() != 1 {
		t.Fatal("admission rejection read the body")
	}
	writer.Close()
	if code := <-done; code != 200 {
		t.Fatal("first writer failed", code)
	}
	transferRequest(t, h, "PATCH", path, strings.NewReader("b"), 409)
	transferRequest(t, other, "PATCH", second, blocked, 200)
}

func TestResourceTransferRecoverCommittedDraft(t *testing.T) {
	dir := t.TempDir()
	app := transferApp(t, dir)
	ctx := t.Context()
	body := strings.NewReader(`{"name":"empty.txt","bytes":0,"revision":0}`)
	id := checkTransferStatus(t, transferRequest(t, app.handler(), "POST", homeTransfers, body, 200), 0, 0)
	tokenDir := app.transferDir(id)
	token, err := app.loadTransfer(ctx, tokenDir, id)
	if err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(filepath.Join(tokenDir, "data"))
	if err != nil {
		t.Fatal(err)
	}
	ref := resources.Ref{Hash: fmt.Sprintf("%x", sha256.Sum256(nil)), MediaType: "text/plain", Name: "empty.txt", ReferenceOnly: true}
	_, err = app.publishAndAttach(ctx, tokenDir, token, f, ref)
	f.Close()
	if err != nil {
		t.Fatal(err)
	}
	// Simulate process exit at the SQL / receipt boundary, then resume via GET.
	if err := app.store.Close(); err != nil {
		t.Fatal(err)
	}
	app = transferApp(t, dir)
	h := app.handler()
	path := homeTransfers + "/" + id
	checkTransferStatus(t, transferRequest(t, h, "GET", path, nil, 200), 0, 0)
	result := transferRequest(t, h, "POST", path+"/complete", nil, 200)
	var saved store.Draft
	if json.Unmarshal(result, &saved) != nil || saved.Revision != 1 || len(saved.Images) != 1 || saved.Images[0] != ref {
		t.Fatalf("wrong recovered draft: %.256s", result)
	}
	if _, err := app.store.AttachDraftResource(ctx, store.HomeDraft, 0, ref, token.Stamp); !errors.Is(err, store.ErrDraftConflict) {
		t.Fatal("missing transaction revision check", err)
	}
	token.Stamp.Epoch++
	if _, err := app.store.AttachDraftResource(ctx, store.HomeDraft, 1, ref, token.Stamp); !errors.Is(err, resources.ErrStorageChanged) {
		t.Fatal("missing transaction stamp check", err)
	}
}
