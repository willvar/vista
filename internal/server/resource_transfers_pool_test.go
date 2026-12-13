package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"vista/internal/resources"
	"vista/internal/store"
)

func configureTransferPool(t *testing.T, app *App, size int64) resources.Library {
	t.Helper()
	lib := app.store.ResourceControl().Library
	ctx := t.Context()
	unlock, err := lib.Lock(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	if err := lib.SetQuotaLocked(ctx, resources.LocalBackend, size, func() error {
		return lib.ResizePool(ctx, size, 0)
	}); err != nil {
		t.Fatal(err)
	}
	return lib
}

func createPoolTransfer(t *testing.T, app *App, n, revision int64) string {
	t.Helper()
	body := fmt.Sprintf(`{"name":"sample","bytes":%d,"revision":%d}`, n, revision)
	id := checkTransferStatus(t, transferRequest(t, app.handler(), "POST", homeTransfers, strings.NewReader(body), 200), n, 0)
	if _, err := os.Lstat(filepath.Join(app.transferDir(id), "data")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("staged a second upload file", err)
	}
	return id
}

func restartTransferApp(t *testing.T, app *App) *App {
	t.Helper()
	if err := app.store.Close(); err != nil {
		t.Fatal(err)
	}
	app = transferApp(t, app.dir)
	app.sweepTransfers(t.Context(), time.Now())
	return app
}

func TestResourceTransferPoolResumeAndRevisions(t *testing.T) {
	app := transferApp(t, t.TempDir())
	ctx := t.Context()
	data := "fLaC" + strings.Repeat("x", 1<<20) + "tail"
	size := int64(len(data))
	lib := configureTransferPool(t, app, size)
	private := strings.Repeat("private draft", 4096)
	if _, err := app.store.SaveDraft(ctx, store.HomeDraft, store.Draft{Text: private}); err != nil {
		t.Fatal(err)
	}
	id := createPoolTransfer(t, app, size, 1)
	path := homeTransfers + "/" + id
	checkTransferQuota(t, app, 0, size)
	h := app.handler()
	transferRequest(t, h, "POST", homeTransfers, strings.NewReader(`{"name":"full","bytes":1,"revision":1}`), 507)
	transferRequest(t, h, "POST", path+"/complete", nil, 409)
	checkTransferStatus(t, transferRequest(t, h, "PATCH", path+"?offset=0", strings.NewReader(data[:7]), 200), size, 7)
	// An unacknowledged, longer frame reached the arena before a crash.
	if err := lib.WritePoolChunk(ctx, id, size, 7, bytes.Repeat([]byte("!"), 256)); err != nil {
		t.Fatal(err)
	}
	app = restartTransferApp(t, app)
	h = app.handler()
	checkTransferStatus(t, transferRequest(t, h, "GET", path, nil, 200), size, 7)
	transferRequest(t, h, "PATCH", path+"?offset=0", strings.NewReader("!"), 409)
	transferRequest(t, h, "PATCH", path+"?offset=7", strings.NewReader(data[7:8]), 200)
	checkTransferStatus(t, transferRequest(t, h, "PATCH", path+"?offset=8", strings.NewReader(data[8:]), 200), size, size)
	arena := filepath.Join(app.dir, "resource-pool", "data")
	if b, err := os.ReadFile(arena); err != nil || string(b) != data {
		t.Fatal("partial frame or stale tail", err)
	}
	if files, err := lib.BackendFiles(ctx, resources.LocalBackend, true); err != nil || len(files) != 0 {
		t.Fatal("visible before publication", err)
	}
	if _, err := os.Lstat(filepath.Join(app.transferDir(id), "data")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("second copy during upload", err)
	}
	// Changes to the arena on publication would violate the no-recopy contract.
	old := time.Now().Add(-time.Hour).Truncate(time.Second)
	if err := os.Chtimes(arena, old, old); err != nil {
		t.Fatal(err)
	}
	var d store.Draft
	if err := json.Unmarshal(transferRequest(t, h, "POST", path+"/complete", nil, 200), &d); err != nil || d.Revision != 2 || d.Text != private || len(d.Images) != 1 || d.Images[0].MediaType != "audio/flac" || d.Images[0].Hash != fmt.Sprintf("%x", sha256.Sum256([]byte(data))) {
		t.Fatal("unexpected draft", err)
	}
	if info, err := os.Stat(arena); err != nil || !info.ModTime().Equal(old) || info.Size() != size {
		t.Fatal("publication rewrote the arena", err)
	}
	if b, err := os.ReadFile(filepath.Join(app.transferDir(id), "manifest")); err != nil || len(b) > 2048 || bytes.Contains(b, []byte("private draft")) || bytes.Contains(b, []byte(`"Digest"`)) {
		t.Fatal("receipt exposed draft or upload state", len(b), err)
	}
	checkTransferQuota(t, app, size, 0)
	d.Text = "newer"
	if _, err := app.store.SaveDraft(ctx, store.HomeDraft, d); err != nil {
		t.Fatal(err)
	}
	app = restartTransferApp(t, app)
	if err := json.Unmarshal(transferRequest(t, app.handler(), "POST", path+"/complete", nil, 200), &d); err != nil || d.Revision != 3 || d.Text != "newer" || len(d.Images) != 1 {
		t.Fatal("replayed stale draft", err)
	}
	if got, err := lib.ReadContext(ctx, d.Images[0]); err != nil || string(got) != data {
		t.Fatal("original changed on restart", err)
	}
}

func TestResourceTransferPoolInterruptedPublication(t *testing.T) {
	for _, boundary := range []string{"prepared", "swapped", "attached", "receipt"} {
		t.Run(boundary, func(t *testing.T) {
			app := transferApp(t, t.TempDir())
			ctx := t.Context()
			lib := configureTransferPool(t, app, 4)
			id := createPoolTransfer(t, app, 4, 0)
			path := homeTransfers + "/" + id
			transferRequest(t, app.handler(), "PATCH", path+"?offset=0", strings.NewReader("data"), 200)
			dir := app.transferDir(id)
			token, err := app.loadTransfer(ctx, dir, id)
			if err != nil {
				t.Fatal(err)
			}
			ref, err := token.verifyPool(ctx, lib)
			if err != nil {
				t.Fatal(err)
			}
			token.Prepared = &ref
			if err := token.save(dir); err != nil {
				t.Fatal(err)
			}
			if boundary != "prepared" {
				release, err := lib.Lock(ctx)
				if err != nil {
					t.Fatal(err)
				}
				if err = lib.PublishPoolUpload(ctx, token.Stamp, id, ref, token.verified); err != nil {
					t.Fatal(err)
				}
				if boundary != "swapped" {
					if _, err = app.store.AttachDraftResource(ctx, store.HomeDraft, 0, ref, token.Stamp); err != nil {
						t.Fatal(err)
					}
				}
				release()
			}
			if boundary == "receipt" {
				token.Done = true
				if err := token.save(dir); err != nil {
					t.Fatal(err)
				}
			}
			app = restartTransferApp(t, app)
			h := app.handler()
			checkTransferStatus(t, transferRequest(t, h, "GET", path, nil, 200), 4, 4)
			for range 2 {
				var d store.Draft
				if err := json.Unmarshal(transferRequest(t, h, "POST", path+"/complete", nil, 200), &d); err != nil || d.Revision != 1 || len(d.Images) != 1 || d.Images[0] != ref {
					t.Fatal("replayed or lost reference", err)
				}
			}
			if _, err := os.Lstat(filepath.Join(dir, "held")); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("outstanding hold", err)
			}
			checkTransferQuota(t, app, 4, 0)
			if got, err := lib.ReadContext(ctx, ref); err != nil || string(got) != "data" {
				t.Fatal("lost original", err)
			}
		})
	}
}

func TestResourceTransferPoolCancellationAndCleanup(t *testing.T) {
	app := transferApp(t, t.TempDir())
	ctx := t.Context()
	lib := configureTransferPool(t, app, 8)
	// Interrupted create: quota and extents persisted, no manifest yet.
	id := uuid.NewString()
	if err := os.MkdirAll(app.transferDir(id), 0700); err != nil {
		t.Fatal(err)
	}
	stamp, err := lib.Stamp(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := lib.Reserve(ctx, stamp, id, 8); err != nil {
		t.Fatal(err)
	}
	if ok, err := lib.HoldPoolUpload(ctx, id, 8); err != nil || !ok {
		t.Fatal(err)
	}
	app = restartTransferApp(t, app)
	checkTransferQuota(t, app, 0, 0)
	h := app.handler()
	path := homeTransfers + "/" + createPoolTransfer(t, app, 8, 0)
	transferRequest(t, h, "PATCH", path+"?offset=0", strings.NewReader("half"), 200)
	transferRequest(t, h, "DELETE", path, nil, 204)
	checkTransferQuota(t, app, 0, 0)
	createPoolTransfer(t, app, 8, 0)
	app.sweepTransfers(ctx, time.Now().Add(25*time.Hour))
	checkTransferQuota(t, app, 0, 0)
	stale := homeTransfers + "/" + createPoolTransfer(t, app, 4, 0)
	winner := homeTransfers + "/" + createPoolTransfer(t, app, 4, 0)
	for _, url := range []string{stale, winner} {
		transferRequest(t, h, "PATCH", url+"?offset=0", strings.NewReader("same"), 200)
	}
	transferRequest(t, h, "POST", winner+"/complete", nil, 200)
	transferRequest(t, h, "POST", stale+"/complete", nil, 409)
	checkTransferQuota(t, app, 4, 0)
	duplicate := homeTransfers + "/" + createPoolTransfer(t, app, 4, 1)
	transferRequest(t, h, "PATCH", duplicate+"?offset=0", strings.NewReader("same"), 200)
	transferRequest(t, h, "POST", duplicate+"/complete", nil, 200)
	checkTransferQuota(t, app, 4, 0)
	if d, err := app.store.Draft(ctx, store.HomeDraft); err != nil || d.Revision != 2 || len(d.Images) != 2 {
		t.Fatal("different revisions confused with retries", err)
	}
}

func TestResourceTransferPoolSlowBodyDoesNotPinLocks(t *testing.T) {
	app := transferApp(t, t.TempDir())
	lib := configureTransferPool(t, app, 4)
	id := createPoolTransfer(t, app, 4, 0)
	path := homeTransfers + "/" + id + "?offset=0"
	r, w := io.Pipe()
	defer w.Close()
	done := make(chan int, 1)
	h := app.handler()
	go func() {
		defer r.Close()
		response := httptest.NewRecorder()
		h.ServeHTTP(response, httptest.NewRequest("PATCH", path, r))
		done <- response.Code
	}()
	if _, err := w.Write([]byte("slow")); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	unlock, err := lib.LockUpload(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	release, err := lib.Lock(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := lib.ResizePool(ctx, 5, 0); err != nil {
		t.Fatal(err)
	}
	release()
	unlock()
	other := transferApp(t, app.dir)
	transferRequest(t, other.handler(), "PATCH", path, strings.NewReader("fast"), 200)
	w.Close()
	if code := <-done; code != 409 {
		t.Fatal("stale writer won", code)
	}
	transferRequest(t, h, "POST", homeTransfers+"/"+id+"/complete", nil, 200)
	if got, err := os.ReadFile(filepath.Join(app.dir, "resource-pool", "data")); err != nil || string(got[:4]) != "fast" {
		t.Fatal("stale writer overwrote bytes", err)
	}
}

func TestResourceTransferPoolIntegrityAndSession(t *testing.T) {
	app := transferApp(t, t.TempDir())
	ctx := t.Context()
	lib := configureTransferPool(t, app, 4)
	h := app.handler()
	id := createPoolTransfer(t, app, 4, 0)
	path := homeTransfers + "/" + id
	transferRequest(t, h, "PATCH", path+"?offset=0", strings.NewReader("safe"), 200)
	// Even without a client hash, replacing a synced frame must be detected.
	if err := lib.WritePoolChunk(ctx, id, 4, 0, []byte("oops")); err != nil {
		t.Fatal(err)
	}
	transferRequest(t, h, "POST", path+"/complete", nil, 500)
	checkTransferQuota(t, app, 0, 4)
	transferRequest(t, h, "DELETE", path, nil, 204)
	owner := uuid.NewString()
	if _, err := app.store.Create(ctx, owner, "session"); err != nil {
		t.Fatal(err)
	}
	app.workers[owner] = &worker{}
	root := "/api/sessions/" + owner + "/uploads"
	id = checkTransferStatus(t, transferRequest(t, h, "POST", root, strings.NewReader(`{"name":"audio","bytes":4}`), 200), 4, 0)
	path = root + "/" + id
	transferRequest(t, h, "PATCH", path+"?offset=0", strings.NewReader("fLaC"), 200)
	var ref resources.Ref
	if err := json.Unmarshal(transferRequest(t, h, "POST", path+"/complete", nil, 200), &ref); err != nil || ref.MediaType != "audio/flac" {
		t.Fatal(ref, err)
	}
	if _, err := app.store.SessionResource(ctx, owner, ref.Hash); err != nil {
		t.Fatal(err)
	}
	checkTransferQuota(t, app, 4, 0)
}

func TestResourceTransferPoolConfiguredMidUpload(t *testing.T) {
	app := transferApp(t, t.TempDir())
	h := app.handler()
	id := checkTransferStatus(t, transferRequest(t, h, "POST", homeTransfers, strings.NewReader(`{"name":"first","bytes":4,"revision":0}`), 200), 4, 0)
	path := homeTransfers + "/" + id
	transferRequest(t, h, "PATCH", path+"?offset=0", strings.NewReader("da"), 200)
	lib := configureTransferPool(t, app, 4)
	checkTransferQuota(t, app, 0, 4)
	transferRequest(t, h, "PATCH", path+"?offset=2", strings.NewReader("ta"), 200)
	var d store.Draft
	if err := json.Unmarshal(transferRequest(t, h, "POST", path+"/complete", nil, 200), &d); err != nil || len(d.Images) != 1 {
		t.Fatal(err)
	}
	if got, err := lib.ReadContext(t.Context(), d.Images[0]); err != nil || string(got) != "data" {
		t.Fatal("in-flight upload lost on configuration", err)
	}
	checkTransferQuota(t, app, 4, 0)
}
