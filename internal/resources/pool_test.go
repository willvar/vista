package resources

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"testing/iotest"
	"time"
)

func lockedLibrary(t *testing.T) Library {
	t.Helper()
	l := Library{StateDir: t.TempDir()}
	release, err := l.Lock(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(release)
	return l
}

func checkSize(t *testing.T, l Library, capacity, emergency int64) {
	t.Helper()
	n, e, err := l.PoolSize()
	if err != nil || n != capacity || e != emergency {
		t.Fatalf("pool = (%d,%d,%v), want (%d,%d,nil)", n, e, err, capacity, emergency)
	}
	for name, want := range map[string]int64{"data": capacity, "emergency": emergency} {
		info, err := os.Stat(l.poolPath(name))
		if want == 0 && errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil || info.Size() != want {
			t.Fatalf("physical %s = %v, %v, want %d", name, info, err, want)
		}
	}
}

func putOriginal(t *testing.T, l Library, content string) Ref {
	t.Helper()
	hash, n, err := l.Put(t.Context(), strings.NewReader(content))
	if err != nil || n != int64(len(content)) || hash != fmt.Sprintf("%x", sha256.Sum256([]byte(content))) {
		t.Fatalf("publication = %q, %d, %v", hash, n, err)
	}
	return Ref{Hash: hash, Bytes: n}
}

func checkOriginal(t *testing.T, l Library, ref Ref, content string) {
	t.Helper()
	if err := l.Stat(t.Context(), Stamp{BackendID: LocalBackend}, ref); err != nil {
		t.Fatal(err)
	}
	if got, err := l.ReadContext(t.Context(), ref); err != nil || string(got) != content {
		t.Fatalf("read %q: got %q, %v", content, got, err)
	}
}

func removeOriginal(t *testing.T, l Library, ref Ref) File {
	t.Helper()
	var target File
	if err := l.Files(t.Context(), func(f File) error {
		if f.Hash == ref.Hash {
			target = f
		}
		return nil
	}); err != nil || target.ID == "" || target.Bytes != ref.Bytes {
		t.Fatalf("missing original: %+v, %v", target, err)
	}
	if err := l.RemoveFile(t.Context(), target); err != nil {
		t.Fatal(err)
	}
	return target
}

func TestPoolPhysicalReuseAndEmergency(t *testing.T) {
	l := lockedLibrary(t)
	ctx := t.Context()
	checkSize(t, l, 0, 0)
	for _, size := range [][2]int64{{0, 0}, {-1, 10}, {1, -1}, {math.MaxInt64, 1}} {
		if err := l.ResizePool(ctx, size[0], size[1]); err == nil {
			t.Fatalf("accepted invalid size %v", size)
		}
	}
	const capacity = 96<<10 + 1
	if err := l.ResizePool(ctx, capacity, 4096); err != nil {
		t.Fatal(err)
	}
	checkSize(t, l, capacity, 4096)
	path := l.poolPath("data")
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"data", "emergency"} {
		b, err := os.ReadFile(l.poolPath(name))
		if err != nil || bytes.Count(b, []byte{0}) > len(b)/10 || bytes.Equal(b[:2048], b[2048:4096]) {
			t.Fatalf("%s not physically filled with fresh bytes: %v", name, err)
		}
	}
	large := putOriginal(t, l, strings.Repeat("a", capacity))
	if _, _, err = l.Put(ctx, strings.NewReader("z")); !errors.Is(err, ErrPoolFull) {
		t.Fatalf("overflow: %v", err)
	}
	putOriginal(t, l, strings.Repeat("a", capacity)) // dedup at capacity
	removeOriginal(t, l, large)
	checkSize(t, l, capacity, 4096)
	short := putOriginal(t, l, "xyz")
	after, err := os.Stat(path)
	if err != nil || !os.SameFile(before, after) {
		t.Fatalf("replaced backing file: %v", err)
	}
	if raw, err := os.ReadFile(path); err != nil || string(raw) != "xyz"+strings.Repeat("a", capacity-3) {
		t.Fatalf("reuse was not direct prefix overwrite: %v", err)
	}
	checkOriginal(t, l, short, "xyz")
	if _, err := l.Read(large); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("removed hash still visible: %v", err)
	}
	for range 2 {
		if err = l.ReleaseEmergency(ctx); err != nil {
			t.Fatal(err)
		}
		checkSize(t, l, capacity, 0)
	}
	checkOriginal(t, l, short, "xyz")
	if err = l.ResizePool(ctx, capacity, 123); err != nil {
		t.Fatal(err)
	}
	checkSize(t, l, capacity, 123)
}

func TestPoolFragmentedRangesAndShrink(t *testing.T) {
	l := lockedLibrary(t)
	ctx := t.Context()
	if err := l.ResizePool(ctx, 12, 1); err != nil {
		t.Fatal(err)
	}
	a := putOriginal(t, l, "aaa")
	b := putOriginal(t, l, "bbb")
	c := putOriginal(t, l, "ccc")
	removeOriginal(t, l, a)
	d := putOriginal(t, l, "123456") // [0,3) + [9,12)
	checkOriginal(t, l, d, "123456")
	f, err := l.Open(ctx, d)
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodGet, "/", nil)
	request.Header.Set("Range", "bytes=1-4")
	w := httptest.NewRecorder()
	http.ServeContent(w, request, "original.txt", time.Time{}, f)
	if w.Code != 206 || w.Body.String() != "2345" || w.Header().Get("Content-Range") != "bytes 1-4/6" {
		t.Fatalf("range: %d %q %v", w.Code, w.Body.String(), w.Header())
	}
	if _, err = f.Seek(-1, io.SeekEnd); err != nil {
		t.Fatal(err)
	}
	if tail, err := io.ReadAll(f); err != nil || string(tail) != "6" {
		t.Fatalf("tail: %q, %v", tail, err)
	}
	if err = f.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(filepath.Join(l.StateDir, "resource-staging")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("local range materialized a second file")
	}
	if err = l.ResizePool(ctx, 11, 0); !errors.Is(err, ErrPoolFull) {
		t.Fatalf("undersized shrink: %v", err)
	}
	checkSize(t, l, 12, 1)
	stale := removeOriginal(t, l, b)
	for _, size := range []int64{10, 9, 9, 13} {
		if err = l.ResizePool(ctx, size, 0); err != nil {
			t.Fatal(err)
		}
		checkSize(t, l, size, 0)
		checkOriginal(t, l, c, "ccc")
		checkOriginal(t, l, d, "123456")
	}
	putOriginal(t, l, "bbb")
	if err = l.RemoveFile(ctx, stale); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("stale generation: %v", err)
	}
	checkOriginal(t, l, b, "bbb")
	checkOriginal(t, l, putOriginal(t, l, ""), "")
}

func TestPoolLegacyConversionAndRecovery(t *testing.T) {
	l := lockedLibrary(t)
	ctx := t.Context()
	ref := putOriginal(t, l, "legacy")
	checkSize(t, l, 0, 0)
	path, _ := l.Path(ref.Hash)
	if err := l.ResizePool(ctx, 5, 1); !errors.Is(err, ErrPoolFull) {
		t.Fatalf("undersized conversion: %v", err)
	}
	checkOriginal(t, l, ref, "legacy")
	if err := os.WriteFile(path, []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := l.ResizePool(ctx, 9, 4); err == nil {
		t.Fatal("migrated corrupted legacy original")
	}
	checkSize(t, l, 0, 0)
	if err := os.WriteFile(path, []byte("legacy"), 0600); err != nil {
		t.Fatal(err)
	}
	pending := filepath.Join(l.StateDir, "resources", ".upload-interrupted")
	if err := os.WriteFile(pending, []byte("old"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := l.ResizePool(ctx, 9, 4); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("legacy path not retired: %v", err)
	}
	checkOriginal(t, l, ref, "legacy")
	// Simulate interruption after index commit but before legacy retirement,
	// plus extra physical bytes and a partial index from interrupted growth.
	p, release, err := l.lockPool(ctx)
	if err != nil {
		t.Fatal(err)
	}
	p.Migrating = true
	err = l.savePool(ctx, p)
	release()
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path, []byte("legacy"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(l.poolPath("index.next"), []byte("partial"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = growPoolFile(ctx, l.poolPath("data"), 9, 11); err != nil {
		t.Fatal(err)
	}
	l = Library{StateDir: l.StateDir}
	checkSize(t, l, 9, 4)
	checkOriginal(t, l, ref, "legacy")
	files, err := l.BackendFiles(ctx, LocalBackend, true)
	if err != nil || len(files) != 2 {
		t.Fatalf("inventory: %+v %v", files, err)
	}
	for _, f := range files {
		if f.Hash == "" {
			if err = l.RemoveFile(ctx, f); err != nil {
				t.Fatal(err)
			}
		}
	}
	for _, name := range []string{path, pending, l.poolPath("index.next")} {
		if _, err = os.Stat(name); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("unexpected recovery residue %s: %v", name, err)
		}
	}
}

func TestPoolRejectsCorruptionAndFailedPublications(t *testing.T) {
	l := lockedLibrary(t)
	ctx := t.Context()
	if err := l.ResizePool(ctx, 10, 2); err != nil {
		t.Fatal(err)
	}
	ref := putOriginal(t, l, "orig")
	wrong := Ref{Hash: ref.Hash, Bytes: 3}
	if _, err := l.Open(ctx, wrong); err == nil || l.Stat(ctx, Stamp{BackendID: LocalBackend}, wrong) == nil {
		t.Fatal("wrong logical size accepted")
	}
	backend, err := l.OpenBackend(ctx, LocalBackend)
	if err != nil {
		t.Fatal(err)
	}
	defer backend.Close()
	if err = backend.PutFile(ctx, strings.NewReader("oops"), ref.Hash, 4); err == nil {
		t.Fatal("migration target accepted unexpected bytes")
	}
	fail := errors.New("source failure")
	if _, _, err = l.Put(ctx, io.MultiReader(strings.NewReader("part"), iotest.ErrReader(fail))); !errors.Is(err, fail) {
		t.Fatalf("unexpected read error: %v", err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	_, _, err = l.Put(cancelled, cancelReader{cancel})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled publication: %v", err)
	}
	if files, err := backend.Files(ctx, true); err != nil || len(files) != 1 || files[0].Hash != ref.Hash {
		t.Fatalf("unexpected partial publication: %v %v", files, err)
	}
	putOriginal(t, l, "123456")
	checkOriginal(t, l, ref, "orig")
	if err = os.WriteFile(l.poolPath("data"), []byte("Xrig123456"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = l.Read(ref); err == nil {
		t.Fatal("same-size corruption accepted")
	}
	if _, _, err = l.Put(ctx, strings.NewReader("orig")); err == nil {
		t.Fatal("duplicate accepted corrupted original")
	}
	if err = os.WriteFile(l.poolPath("index"), []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err = l.Put(ctx, strings.NewReader("bypass")); err == nil {
		t.Fatal("damaged index fell back to legacy storage")
	}
	if err = l.ReleaseEmergency(ctx); err != nil {
		t.Fatal(err)
	}
}

type cancelReader struct{ cancel context.CancelFunc }

func (r cancelReader) Read(p []byte) (int, error) {
	r.cancel()
	return copy(p, "cut"), io.EOF
}

// Simulate a second process copying into the pool while a stream is in
// progress. The index and emergency reserve must remain independently usable.
func TestPoolWriterIsolation(t *testing.T) {
	if dir := os.Getenv("VISTA_TEST_POOL_WRITER"); dir != "" {
		l := Library{StateDir: dir}
		ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
		defer cancel()
		if _, _, err := l.putLocal(ctx, strings.NewReader("x"), Ref{}); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("second writer did not wait: %v", err)
		}
		ctx, stop := context.WithTimeout(t.Context(), time.Second)
		defer stop()
		if files, err := l.BackendFiles(ctx, LocalBackend, false); err != nil || len(files) != 0 {
			t.Fatalf("in-flight bytes visible or inventory blocked: %v, %v", files, err)
		}
		if err := l.ReleaseEmergency(ctx); err != nil {
			t.Fatal(err)
		}
		return
	}
	l := lockedLibrary(t)
	if err := l.ResizePool(t.Context(), 6, 7); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	r, w := io.Pipe()
	defer w.Close()
	done := make(chan error, 1)
	ref := Ref{Hash: fmt.Sprintf("%x", sha256.Sum256([]byte("abcdef"))), Bytes: 6}
	go func() {
		_, _, err := l.putLocal(ctx, io.MultiReader(strings.NewReader("abc"), r), ref)
		r.CloseWithError(err)
		done <- err
	}()
	if _, err := w.Write([]byte("d")); err != nil {
		t.Fatal(err)
	}
	child := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestPoolWriterIsolation$")
	child.Env = append(os.Environ(), "VISTA_TEST_POOL_WRITER="+l.StateDir)
	if output, err := child.CombinedOutput(); err != nil {
		t.Fatalf("child writer: %v, %s", err, output)
	}
	if _, err := w.Write([]byte("ef")); err != nil {
		t.Fatal(err)
	}
	w.Close()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	checkOriginal(t, l, ref, "abcdef")
	checkSize(t, l, 6, 0)
}

// Cancel at the first context check after an actual growth write rather than
// trying to race a tiny allocation against a timer.
type cancelOnGrowth struct {
	context.Context
	cancel context.CancelFunc
	path   string
}

func (c cancelOnGrowth) Err() error {
	if info, err := os.Stat(c.path); err == nil && info.Size() > 8 {
		c.cancel()
	}
	return c.Context.Err()
}

func TestPoolCancelledGrowthKeepsCommittedLayout(t *testing.T) {
	l := lockedLibrary(t)
	if err := l.ResizePool(t.Context(), 8, 2); err != nil {
		t.Fatal(err)
	}
	ref := putOriginal(t, l, "original")
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	err := l.ResizePool(cancelOnGrowth{ctx, cancel, l.poolPath("data")}, 96<<10, 6)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("growth not cancelled: %v", err)
	}
	checkSize(t, l, 8, 2)
	checkOriginal(t, l, ref, "original")
}
