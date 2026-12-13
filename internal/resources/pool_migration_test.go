package resources_test

import (
	"bytes"
	"errors"
	"testing"

	"vista/internal/resources"
)

func TestPoolMigrationAndRetiredCopyCleanup(t *testing.T) {
	f := newStorageFixture(t)
	ctx := t.Context()
	resize := func(n int64) {
		t.Helper()
		release, err := f.Library.Lock(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer release()
		if err = f.Library.ResizePool(ctx, n, 5); err != nil {
			t.Fatal(err)
		}
	}
	resize(9)
	control := f.Store.ResourceControl()
	put := publish(t, f.Library, []byte("123456789"))
	out := startMigration(t, f, f.Config.ID)
	copyMissing(t, f, out)
	if switched, err := control.Cutover(ctx, out); err != nil || !switched {
		t.Fatalf("cutover to object backend: %v, %v", switched, err)
	}
	if got, err := f.Library.Read(put); err != nil || !bytes.Equal(got, []byte("123456789")) {
		t.Fatalf("remote bytes: %q %v", got, err)
	}
	if n, err := control.ReclaimStorage(ctx); err != nil || n != 1 {
		t.Fatalf("retired copy: %d, %v", n, err)
	}
	if got, err := f.Library.Read(put); err != nil || !bytes.Equal(got, []byte("123456789")) {
		t.Fatal("active original lost", err)
	}
	if n, freed, err := f.Store.CleanResources(ctx, nil); err != nil || n != 1 || freed != 9 {
		t.Fatalf("unowned original: %d, %d, %v", n, freed, err)
	}
	if n, e, err := f.Library.PoolSize(); n != 9 || e != 5 || err != nil {
		t.Fatalf("cleanup changed capacity: %d, %d, %v", n, e, err)
	}
	original := publish(t, f.Library, []byte("return"))
	resize(5)
	back := startMigration(t, f, resources.LocalBackend)
	item := resources.File{Hash: original.Hash, Bytes: original.Bytes}
	if err := control.Copy(ctx, back, item); !errors.Is(err, resources.ErrPoolFull) {
		t.Fatalf("migration overflow: %v", err)
	}
	if files, err := f.Library.BackendFiles(ctx, resources.LocalBackend, true); err != nil || len(files) != 0 {
		t.Fatalf("partial migration target: %v, %v", files, err)
	}
	resize(6)
	copyMissing(t, f, back)
	if err := control.Reverify(ctx, back); err != nil {
		t.Fatal(err)
	}
	if switched, err := control.Cutover(ctx, back); err != nil || !switched {
		t.Fatalf("cutover to pool: %v, %v", switched, err)
	}
	if got, err := f.Library.Read(original); err != nil || string(got) != "return" {
		t.Fatalf("pooled bytes: %q %v", got, err)
	}
}
