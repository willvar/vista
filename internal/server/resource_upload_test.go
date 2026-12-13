//go:build linux

package server

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"vista/internal/resources"
	"vista/internal/store"
	workerprocess "vista/internal/worker"
)

func TestResourceWorkerHelper(t *testing.T) {
	if os.Getenv("VISTA_RESOURCE_WORKER_HELPER") != "1" {
		return
	}
	if err := workerprocess.Run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	os.Exit(0)
}
func TestImageUploadUsesRealWorkerAndBoundedReferences(t *testing.T) {
	root := t.TempDir()
	config := filepath.Join(root, "vista")
	state := filepath.Join(config, "state")
	if err := os.MkdirAll(state, 0700); err != nil {
		t.Fatal(err)
	}
	db, err := store.Open(filepath.Join(state, "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	session := "00000000-0000-4000-8000-000000000091"
	if _, err = db.Create(context.Background(), session, "image"); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	app := &App{ctx: ctx, store: db, dir: state, configDir: config, workers: map[string]*worker{}}
	launch := func(ctx context.Context, id string) (*worker, *bufio.Scanner, error) {
		cmd := exec.Command(os.Args[0], "-test.run=^TestResourceWorkerHelper$")
		cmd.Env = append(os.Environ(), "VISTA_RESOURCE_WORKER_HELPER=1", "XDG_CONFIG_HOME="+root)
		return app.launchWorkerCommand(ctx, id, cmd)
	}
	if err = app.startWorkerUsing(session, launch); err != nil {
		t.Fatal(err)
	}
	defer func() { app.stopAll(); app.background.Wait() }()
	// The Server only streams this 50 MiB original. Worker imports/hash-checks it;
	// neither the HTTP JSON response nor IPC carries the bytes.
	prefix := testPNG(t)
	data := io.MultiReader(bytes.NewReader(prefix), io.LimitReader(zeroImageReader{}, resources.MaxImageBytes-int64(len(prefix))))
	request := httptest.NewRequest(http.MethodPost, "/resources?name=original.png", data)
	request.Header.Set("Content-Type", "image/png")
	response := httptest.NewRecorder()
	app.uploadResource(response, request, session)
	var ref resources.Ref
	if response.Code != 200 || response.Body.Len() > 2048 || json.Unmarshal(response.Body.Bytes(), &ref) != nil || ref.Bytes != resources.MaxImageBytes {
		t.Fatalf("upload: %d %s", response.Code, response.Body.String())
	}
	expected := sha256.New()
	io.Copy(expected, io.MultiReader(bytes.NewReader(prefix), io.LimitReader(zeroImageReader{}, resources.MaxImageBytes-int64(len(prefix)))))
	if ref.Hash != fmt.Sprintf("%x", expected.Sum(nil)) {
		t.Fatal("upload bytes changed")
	}
	if _, err = db.SessionResource(ctx, session, ref.Hash); err != nil {
		t.Fatal("resource returned before ownership commit", err)
	}
	entries, err := os.ReadDir(filepath.Join(state, "inputs"))
	if err != nil || len(entries) != 0 {
		t.Fatal("staged upload leaked", err)
	}
	// The raw generic path stores a reference even when those same bytes
	// would not fit the direct image-input budget. Verify the final byte too.
	large := int64(resources.MaxImageBytes + 1)
	generic := httptest.NewRequest(http.MethodPost, "/resources?attachment=1&name=payload.bin",
		io.MultiReader(io.LimitReader(zeroImageReader{}, large-1), strings.NewReader("!")))
	generic.ContentLength = large
	stored := httptest.NewRecorder()
	app.uploadResource(stored, generic, session)
	var attachment resources.Ref
	if stored.Code != 200 || stored.Body.Len() > 2048 || json.Unmarshal(stored.Body.Bytes(), &attachment) != nil || !attachment.ReferenceOnly || attachment.Bytes != large {
		t.Fatalf("large upload: %d %s", stored.Code, stored.Body.String())
	}
	read := httptest.NewRequest(http.MethodGet, "/resources/"+attachment.Hash, nil)
	read.Header.Set("Range", "bytes=-1")
	ranged := httptest.NewRecorder()
	app.sessionResource(ranged, read, session, attachment.Hash)
	if ranged.Code != http.StatusPartialContent || ranged.Body.String() != "!" {
		t.Fatalf("last byte: status=%d bytes=%d", ranged.Code, ranged.Body.Len())
	}
	// Capacity rejection happens before consuming or staging the request body.
	app.memoryMu.Lock()
	app.memoryConfig = memoryConfig{BudgetMiB: 256, WorkerMiB: 128, ConcurrentRuns: 1}
	app.memoryMu.Unlock()
	app.mu.Lock()
	app.workers[session].metrics.RSSBytes = 256 << 20
	app.mu.Unlock()
	blocked := httptest.NewRecorder()
	blockedRequest := httptest.NewRequest(http.MethodPost, "/resources", bytes.NewReader(prefix))
	blockedRequest.Header.Set("Content-Type", "image/png")
	app.uploadResource(blocked, blockedRequest, session)
	if blocked.Code != 503 {
		t.Fatalf("exhausted capacity accepted upload: %d", blocked.Code)
	}
}

func TestResourceMetadataIsScopedAndDoesNotReadOriginal(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	db, err := store.Open(filepath.Join(dir, "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	owner, other := "00000000-0000-4000-8000-000000000070", "00000000-0000-4000-8000-000000000071"
	for _, id := range []string{owner, other} {
		if _, err = db.Create(ctx, id, "preview"); err != nil {
			t.Fatal(err)
		}
	}
	name := filepath.Join(dir, "report.txt")
	if err = os.WriteFile(name, []byte("preview original"), 0600); err != nil {
		t.Fatal(err)
	}
	lib := resources.Library{StateDir: dir}
	unlock, err := lib.Lock(ctx)
	if err != nil {
		t.Fatal(err)
	}
	ref, err := lib.ImportAttachment(ctx, name, "report.txt")
	if err == nil {
		err = db.AttachResource(ctx, owner, ref, nil)
	}
	unlock()
	if err != nil {
		t.Fatal(err)
	}
	blob, err := lib.Path(ref.Hash)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(blob); err != nil {
		t.Fatal(err)
	}
	app := &App{store: db, dir: dir}
	query := httptest.NewRequest(http.MethodGet, "/resources/"+ref.Hash+"?metadata=1", nil)
	owned := httptest.NewRecorder()
	app.sessionResource(owned, query, owner, ref.Hash)
	var got resources.Ref
	if owned.Code != http.StatusOK || owned.Header().Get("Cache-Control") != "no-store" ||
		json.Unmarshal(owned.Body.Bytes(), &got) != nil || got.Name != ref.Name || got.MediaType != "text/plain" || got.Bytes != ref.Bytes || got.Hash != ref.Hash {
		t.Fatalf("owned metadata: %d %s", owned.Code, owned.Body.String())
	}
	missing := httptest.NewRecorder()
	app.sessionResource(missing, query, other, ref.Hash)
	if missing.Code != http.StatusNotFound {
		t.Fatalf("foreign metadata: %d", missing.Code)
	}

	batch := func(session, query string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		app.sessionResource(w, httptest.NewRequest(http.MethodGet, "/resources/metadata"+query, nil), session, "metadata")
		return w
	}
	ownedBatch := batch(owner, "?hash="+ref.Hash+"&hash="+strings.Repeat("f", 64)+"&hash="+ref.Hash)
	var refs []resources.Ref
	if ownedBatch.Code != http.StatusOK || ownedBatch.Header().Get("Cache-Control") != "no-store" ||
		json.Unmarshal(ownedBatch.Body.Bytes(), &refs) != nil || len(refs) != 1 || refs[0] != got {
		t.Fatalf("owned batch metadata: %d %s", ownedBatch.Code, ownedBatch.Body.String())
	}
	foreignBatch := batch(other, "?hash="+ref.Hash)
	if foreignBatch.Code != http.StatusOK || strings.TrimSpace(foreignBatch.Body.String()) != "[]" {
		t.Fatalf("foreign batch metadata: %d %s", foreignBatch.Code, foreignBatch.Body.String())
	}
	for _, query := range []string{"", "?hash=invalid", "?hash=" + ref.Hash + strings.Repeat("&hash="+ref.Hash, 64)} {
		if invalid := batch(owner, query); invalid.Code != http.StatusBadRequest {
			t.Fatalf("invalid metadata batch accepted: %d", invalid.Code)
		}
	}
}

type zeroImageReader struct{}

func (zeroImageReader) Read(p []byte) (int, error) { clear(p); return len(p), nil }

func TestDownloadOriginalKeepsPreviewInlineAndChecksOwnership(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	db, err := store.Open(filepath.Join(dir, "vista.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	owner, other := "00000000-0000-4000-8000-000000000080", "00000000-0000-4000-8000-000000000081"
	for _, id := range []string{owner, other} {
		if _, err := db.Create(ctx, id, "download"); err != nil {
			t.Fatal(err)
		}
	}
	original, err := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPQDmj8DwADogH8oe96jAAAAABJRU5ErkJggg==")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "source.png")
	if err := os.WriteFile(path, original, 0600); err != nil {
		t.Fatal(err)
	}
	lib := resources.Library{StateDir: dir}
	const filename = "原件.png"
	ref, err := lib.ImportAttachment(ctx, path, filename)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.AttachResource(ctx, owner, ref, nil); err != nil {
		t.Fatal(err)
	}
	app := &App{store: db, dir: dir}
	fetch := func(session, query string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		app.sessionResource(w, httptest.NewRequest(http.MethodGet, "/resources/"+ref.Hash+query, nil), session, ref.Hash)
		return w
	}
	preview := fetch(owner, "")
	if preview.Code != 200 || preview.Header().Get("Content-Disposition") != "" || !bytes.Equal(preview.Body.Bytes(), original) {
		t.Fatalf("image preview changed: code %d, disposition %q", preview.Code, preview.Header().Get("Content-Disposition"))
	}
	saved := fetch(owner, "?download=1")
	typ, args, err := mime.ParseMediaType(saved.Header().Get("Content-Disposition"))
	if saved.Code != 200 || err != nil || typ != "attachment" || args["filename"] != filename || !bytes.Equal(saved.Body.Bytes(), original) {
		t.Fatalf("wrong original download: code %d, disposition %q", saved.Code, saved.Header().Get("Content-Disposition"))
	}
	if foreign := fetch(other, "?download=1"); foreign.Code != 404 {
		t.Fatalf("foreign download: %d", foreign.Code)
	}
}
