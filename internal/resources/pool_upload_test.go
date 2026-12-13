package resources

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestPoolUploadFragmentedHoldAndPublish(t *testing.T) {
	ctx := t.Context()
	l := Library{StateDir: t.TempDir()}
	stamp := Stamp{BackendID: LocalBackend, Epoch: 1}
	const id = "held"
	unlock, err := l.LockUpload(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	if ok, err := l.HoldPoolUpload(ctx, id, 6); ok || err != nil {
		t.Fatal("unconfigured pool allocated storage", err)
	}
	release, err := l.Lock(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := l.ResizePool(ctx, 10, 5); err != nil {
		t.Fatal(err)
	}
	old := putOriginal(t, l, "old")
	keep := putOriginal(t, l, "keep")
	removeOriginal(t, l, old)
	release()
	if err := l.SetQuota(ctx, LocalBackend, 10); err != nil {
		t.Fatal(err)
	}
	if err := l.Reserve(ctx, stamp, id, 6); err != nil {
		t.Fatal(err)
	}
	if ok, err := l.HoldPoolUpload(ctx, id, 6); !ok || err != nil {
		t.Fatal(err)
	}
	if _, err := l.HoldPoolUpload(ctx, "another", 1); !errors.Is(err, ErrPoolFull) {
		t.Fatal("held parts allocated twice", err)
	}
	p, done, err := l.lockPool(ctx)
	if err != nil {
		t.Fatal(err)
	}
	done()
	held := p.Staged[id]
	if !slices.Equal(held.Parts, []segment{{0, 3}, {7, 3}}) || len(p.free) != 0 {
		t.Fatal("bad held segments", held.Parts, p.free)
	}
	if files, err := l.BackendFiles(ctx, LocalBackend, true); err != nil || len(files) != 1 || files[0].Hash != keep.Hash {
		t.Fatal("hold visible to inventory or cleanup", err)
	}
	release, err = l.Lock(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := l.Put(ctx, strings.NewReader("race")); !errors.Is(err, ErrPoolFull) {
		t.Fatal("ordinary writer reused a held segment", err)
	}
	if err := l.ResizePool(ctx, 9, 5); !errors.Is(err, ErrPoolFull) {
		t.Fatal("unsafe shrink", err)
	}
	if err := l.ResizePool(ctx, 12, 4); err != nil {
		t.Fatal(err)
	}
	release()
	if err := l.WritePoolChunk(ctx, id, 6, 5, []byte("xx")); !errors.Is(err, ErrReservationConflict) {
		t.Fatal("frame exceeded hold", err)
	}
	for i, part := range []string{"ab", "cdef"} {
		if err := l.WritePoolChunk(ctx, id, 6, int64(i*2), []byte(part)); err != nil {
			t.Fatal(err)
		}
	}
	ref := Ref{Hash: fmt.Sprintf("%x", sha256.Sum256([]byte("abcdef"))), Bytes: 6, MediaType: "text/plain", ReferenceOnly: true}
	proof, err := l.VerifyPoolUpload(ctx, id, 6, ref.Hash)
	if err != nil || proof.MediaType != ref.MediaType {
		t.Fatal(proof.MediaType, err)
	}
	if err := l.Stat(ctx, stamp, ref); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("verification published data", err)
	}
	if err := l.Release(ctx, id); err != nil {
		t.Fatal(err)
	}
	publish := func() error {
		release, err := l.Lock(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer release()
		return l.PublishPoolUpload(ctx, stamp, id, ref, proof)
	}
	if err := publish(); !errors.Is(err, ErrReservationConflict) {
		t.Fatal("published without ledger authorization", err)
	}
	if err := l.Reserve(ctx, stamp, id, 6); err != nil {
		t.Fatal(err)
	}
	if err := publish(); err != nil {
		t.Fatal(err)
	}
	p, done, err = l.lockPool(ctx)
	if err != nil {
		t.Fatal(err)
	}
	done()
	if f := p.Files[ref.Hash]; f.ID != held.ID || !slices.Equal(f.Parts, held.Parts) || len(p.Staged) != 0 {
		t.Fatal("publication didn't reuse the original extents")
	}
	if err := l.DiscardPoolUpload(ctx, id); err != nil {
		t.Fatal(err)
	}
	if err := l.WritePoolChunk(ctx, id, 6, 0, []byte("x")); !errors.Is(err, ErrReservationConflict) {
		t.Fatal("late frame modified published data", err)
	}
	if _, used, reserved, err := l.Quota(ctx, LocalBackend); err != nil || used != 10 || reserved != 0 {
		t.Fatal("ledger did not settle publication", used, reserved, err)
	}
	checkOriginal(t, l, ref, "abcdef")
	checkOriginal(t, l, keep, "keep")
	checkSize(t, l, 12, 4)
}

func TestPoolUploadCrossProcessLock(t *testing.T) {
	const key = "VISTA_TEST_UPLOAD_DIR"
	if dir := os.Getenv(key); dir != "" {
		ctx, cancel := context.WithTimeout(t.Context(), 150*time.Millisecond)
		defer cancel()
		if _, err := (Library{StateDir: dir}).LockUpload(ctx, "same"); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatal("acquired parent's upload lock", err)
		}
		return
	}
	l := Library{StateDir: t.TempDir()}
	unlock, err := l.LockUpload(t.Context(), "same")
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(t.Context(), exe, "-test.run=^TestPoolUploadCrossProcessLock$")
	cmd.Env = append(os.Environ(), key+"="+l.StateDir)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
}
