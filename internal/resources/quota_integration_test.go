package resources_test

import (
	"bytes"
	"errors"
	"testing"

	"vista/internal/resources"
)

func TestQuotaProtectsOrdinaryWritesAndMigration(t *testing.T) {
	f := newStorageFixture(t)
	lib, ctx := f.Library, t.Context()
	// Existing originals count against the target even before a write through the new API.
	body := bytes.Repeat([]byte("retained"), 1024)
	original := publish(t, lib, body)
	local := resources.LocalBackend
	if err := lib.SetQuota(ctx, local, original.Bytes+1); err != nil {
		t.Fatal(err)
	}
	stamp, err := lib.Stamp(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err = lib.Reserve(ctx, stamp, "active", 1); err != nil {
		t.Fatal(err)
	}
	put := func(what []byte) error {
		unlock, e := lib.Lock(ctx)
		if e != nil {
			return e
		}
		defer unlock()
		_, _, e = lib.Put(ctx, bytes.NewReader(what))
		return e
	}
	if err = put(body); err != nil {
		t.Fatal("duplicate at quota", err)
	}
	if err = put([]byte("x")); !errors.Is(err, resources.ErrQuotaExceeded) {
		t.Fatal("unreserved publication ignored active reservation", err)
	}
	if err = lib.Release(ctx, "active"); err != nil {
		t.Fatal(err)
	}
	if err = put([]byte("x")); err != nil {
		t.Fatal("new bytes double charged", err)
	}
	target := f.Config.ID
	if err = lib.SetQuota(ctx, target, original.Bytes-1); err != nil {
		t.Fatal(err)
	}
	job := startMigration(t, f, target)
	ctl := f.Store.ResourceControl()
	if err = ctl.Copy(ctx, job, resources.File{Hash: original.Hash, Bytes: original.Bytes}); !errors.Is(err, resources.ErrQuotaExceeded) {
		t.Fatal("oversize copy not rejected", err)
	}
	if b, err := lib.Read(original); err != nil || !bytes.Equal(body, b) {
		t.Fatal("source lost", err)
	}
	if err = lib.SetQuota(ctx, target, original.Bytes+1); err != nil {
		t.Fatal(err)
	}
	copyMissing(t, f, job)
	if ok, e := ctl.Cutover(ctx, job); e != nil || !ok {
		t.Fatal("cutover", ok, e)
	}
	if err = put([]byte("y")); !errors.Is(err, resources.ErrQuotaExceeded) {
		t.Fatal("object backend ignored limit", err)
	}
	if err = put(body); err != nil {
		t.Fatal("object duplicate rejected", err)
	}
	if err = lib.SetQuota(ctx, target, 0); err != nil {
		t.Fatal(err)
	}
	if err = put([]byte("y")); err != nil {
		t.Fatal("unlimited DOFS", err)
	}
	assertQuota(t, lib, target, 0, original.Bytes+2, 0)
}
