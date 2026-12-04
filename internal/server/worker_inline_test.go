package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"vista/internal/resources"
	"vista/internal/store"
)

func TestInProcessWorkerCommitsAttachmentInOwningWorkspace(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	config := filepath.Join(t.TempDir(), "profile")
	state := filepath.Join(config, "state")
	if err := os.MkdirAll(state, 0700); err != nil {
		t.Fatal(err)
	}
	db, err := store.Open(filepath.Join(state, "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	const id = "00000000-0000-4000-8000-000000000092"
	if _, err := db.Create(ctx, id, "in-process fixture"); err != nil {
		t.Fatal(err)
	}
	app := &App{ctx: ctx, store: db, configDir: config, dir: state}
	if err := app.startWorkerUsing(id, app.launchInProcessWorker); err != nil {
		t.Fatal(err)
	}
	defer func() { app.stopAll(); app.background.Wait() }()
	image := testPNG(t)
	r := httptest.NewRequest(http.MethodPost, "/resources?name=fixture.png", bytes.NewReader(image))
	r.Header.Set("Content-Type", "image/png")
	w := httptest.NewRecorder()
	app.uploadResource(w, r, id)
	var ref resources.Ref
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &ref) != nil || ref.Bytes != int64(len(image)) {
		t.Fatalf("upload: %d %s", w.Code, w.Body.String())
	}
	if _, err := db.SessionResource(ctx, id, ref.Hash); err != nil {
		t.Fatalf("resource did not commit in its workspace: %v", err)
	}
	owners, err := db.WorkerOwners(ctx)
	if err != nil || len(owners) != 0 {
		t.Fatalf("an in-process Worker must not record process ownership: %v, %v", owners, err)
	}
	app.stopWorker(id)
	app.mu.Lock()
	defer app.mu.Unlock()
	if app.workers[id] != nil {
		t.Fatal("stopped Worker is still registered")
	}
}
