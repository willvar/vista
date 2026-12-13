package resources_test

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/willvar/dofs"
	"vista/internal/resources"
)

func TestReclaimProtectsUnownedOriginalAndUploadBudget(t *testing.T) {
	f := newStorageFixture(t)
	ctx := t.Context()
	c := f.Store.ResourceControl()
	data := []byte("kept until explicit cleanup")
	orphan := publish(t, f.Library, data)
	if err := f.Library.SetQuota(ctx, resources.LocalBackend, 1024); err != nil {
		t.Fatal(err)
	}
	stamp, err := c.Current(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err = f.Library.Reserve(ctx, stamp, "paused", 47); err != nil {
		t.Fatal(err)
	}
	tmp := filepath.Join(f.Library.StateDir, "resources", ".upload-abandoned")
	if err = os.WriteFile(tmp, []byte("part"), 0600); err != nil {
		t.Fatal(err)
	}
	assertQuota(t, f.Library, resources.LocalBackend, 1024, orphan.Bytes+4, 47)
	if n, e := c.ReclaimStorage(ctx); e != nil || n != 1 {
		t.Fatalf("reclaimed %d: %v", n, e)
	}
	if _, e := os.Stat(tmp); !errors.Is(e, os.ErrNotExist) {
		t.Fatal("abandoned data remained", e)
	}
	if b, e := f.Library.Read(orphan); e != nil || !bytes.Equal(b, data) {
		t.Fatal("removed an unreferenced original", e)
	}
	q, e := f.Library.Lock(ctx)
	if e != nil {
		t.Fatal(e)
	}
	snapshot, e := f.Library.QuotaLocked(ctx, resources.LocalBackend, false)
	q()
	if e != nil || snapshot.Used != orphan.Bytes || snapshot.Reserved != 47 {
		t.Fatalf("stale quota: %+v %v", snapshot, e)
	}
	if n, e := c.ReclaimStorage(ctx); e != nil || n != 0 {
		t.Fatalf("not idempotent: %d %v", n, e)
	}
}

func TestReclaimSkipsUnverifiedCopiesAndCorruptSurvivor(t *testing.T) {
	f := newStorageFixture(t)
	ctx := t.Context()
	c := f.Store.ResourceControl()
	original := publish(t, f.Library, []byte("an original without session ownership"))
	source, _ := f.Library.Path(original.Hash)
	job := startMigration(t, f, f.Config.ID)
	copyMissing(t, f, job)
	for _, step := range []string{"syncing", "failed", "cancelling"} {
		switch step {
		case "failed":
			if err := c.Fail(ctx, job.ID); err != nil {
				t.Fatal(err)
			}
		case "cancelling":
			if err := c.Cancel(ctx, job.ID); err != nil {
				t.Fatal(err)
			}
		}
		if n, e := c.ReclaimStorage(ctx); e != nil || n != 0 || f.S3.Count() != 1 {
			t.Fatalf("%s protection: %d %v", step, n, e)
		}
	}
	if err := c.FinishCancellation(ctx, job.ID); err != nil {
		t.Fatal(err)
	}
	if n, e := c.ReclaimStorage(ctx); e != nil || n != 1 || f.S3.Count() != 0 {
		t.Fatalf("cancelled target: %d %v", n, e)
	}
	job = startMigration(t, f, f.Config.ID)
	copyMissing(t, f, job)
	if ok, e := c.Cutover(ctx, job); !ok || e != nil {
		t.Fatal(ok, e)
	}
	key := f.S3.Keys()[0]
	old := f.S3.Raw(key)
	f.S3.Corrupt(key)
	if n, e := c.ReclaimStorage(ctx); e == nil || n != 0 {
		t.Fatalf("discarded good source despite corrupt survivor: %d %v", n, e)
	}
	if _, e := os.Stat(source); e != nil {
		t.Fatal("source lost", e)
	}
	f.S3.PutUntracked(key, old)
	if n, e := c.ReclaimStorage(ctx); e != nil || n != 1 {
		t.Fatalf("healthy retry: %d %v", n, e)
	}
	if _, e := os.Stat(source); !errors.Is(e, os.ErrNotExist) {
		t.Fatal("old source retained", e)
	}
	if _, e := f.Library.Read(original); e != nil {
		t.Fatal("active original lost", e)
	}
}

func TestReclaimRechecksMigrationAfterSlowVerification(t *testing.T) {
	f := newStorageFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	c := f.Store.ResourceControl()
	original := publish(t, f.Library, []byte("kept through a concurrent reverse migration"))
	job := startMigration(t, f, f.Config.ID)
	copyMissing(t, f, job)
	if ok, e := c.Cutover(ctx, job); !ok || e != nil {
		t.Fatal(ok, e)
	}
	entered, proceed := make(chan struct{}), make(chan struct{})
	var once sync.Once
	f.S3.SetHook(func(r *http.Request) int {
		if r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/objects/") {
			once.Do(func() { close(entered) })
			select {
			case <-proceed:
			case <-ctx.Done():
				return 503
			}
		}
		return 0
	})
	finished := make(chan error, 1)
	go func() { _, err := c.ReclaimStorage(ctx); finished <- err }()
	select {
	case <-entered:
	case <-ctx.Done():
		t.Fatal("did not verify active bytes")
	}
	stamp, err := c.Current(ctx)
	if err != nil {
		t.Fatal(err)
	}
	_, err = c.Start(ctx, resources.LocalBackend, stamp)
	close(proceed)
	if err != nil {
		t.Fatal("verification pinned publication lock", err)
	}
	if err = <-finished; err != nil {
		t.Fatal(err)
	}
	path, _ := f.Library.Path(original.Hash)
	if _, e := os.Stat(path); e != nil {
		t.Fatal("target became protected after inventory", e)
	}
}

func TestReclaimPendingDoesNotAuthorizeDeletionOfUnprovenCopies(t *testing.T) {
	f := newStorageFixture(t)
	ctx := t.Context()
	c := f.Store.ResourceControl()
	b, err := f.Library.OpenBackend(ctx, f.Config.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	other := []byte("not part of a migration")
	hash := publish(t, f.Library, other).Hash
	if err = b.PutFile(ctx, bytes.NewReader(other), hash, int64(len(other))); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(f.Library.StateDir, "resource-backends", f.Config.ID, "uploads")
	scratch := filepath.Join(dir, ".intent-interrupted")
	if err = os.WriteFile(scratch, []byte("unfinished"), 0600); err != nil {
		t.Fatal(err)
	}
	root, _ := dofs.ObjectRoot(f.Config.ID)
	stale := f.Config.Prefix + "/" + root + "checks/expired"
	f.S3.PutUntracked(stale, []byte("stale"))
	if n, e := c.ReclaimStorage(ctx); e != nil || n != 1 || f.S3.Count() != 1 || len(f.S3.Raw(stale)) != 0 {
		t.Fatalf("wrong scope: %d %v", n, e)
	}
	if _, err = os.Stat(scratch); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("uncommitted intent file remained", err)
	}
	if r, _, _, e := b.Open(ctx, hash); e != nil {
		t.Fatal(e)
	} else {
		r.Close()
	}
}

func TestReclaimRetiresOldFenceWithoutDeletingReplacement(t *testing.T) {
	f := newStorageFixture(t)
	ctx := t.Context()
	c := f.Store.ResourceControl()
	content := []byte("the new publication is still wanted")
	ref := publish(t, f.Library, content)
	fence := resources.Deletion{BackendID: resources.LocalBackend, Hash: ref.Hash, Identity: "pool:superseded"}
	if err := c.DB.WithContext(ctx).Create(&fence).Error; err != nil {
		t.Fatal(err)
	}
	if n, err := c.ReclaimStorage(ctx); err != nil || n != 0 {
		t.Fatal("unexpected file deletion", n, err)
	}
	var remaining int64
	if err := c.DB.WithContext(ctx).Model(&resources.Deletion{}).Where("backend_id=? AND hash=?", fence.BackendID, fence.Hash).Count(&remaining).Error; err != nil || remaining != 0 {
		t.Fatal("obsolete fence remained", remaining, err)
	}
	if got, e := f.Library.ReadContext(ctx, ref); e != nil || !bytes.Equal(got, content) {
		t.Fatal("replacement was deleted", e)
	}
}
