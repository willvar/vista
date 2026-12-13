package server

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"vista/internal/resources"
)

func TestBackgroundReclamationPreservesResumeWithoutStorageView(t *testing.T) {
	a := storageAppFixture(t)
	ctx := t.Context()
	lib := a.store.ResourceControl().Library
	path := filepath.Join(a.dir, "resources")
	if err := os.MkdirAll(path, 0700); err != nil {
		t.Fatal(err)
	}
	orphan := []byte("original awaiting user cleanup")
	release, err := lib.Lock(ctx)
	if err != nil {
		t.Fatal(err)
	}
	hash, n, err := lib.Put(ctx, bytes.NewReader(orphan))
	release()
	if err != nil {
		t.Fatal(err)
	}
	setBudget(t, a, 1<<20)
	id := createPoolTransfer(t, a, 7, 0)
	upload := homeTransfers + "/" + id
	transferRequest(t, a.handler(), "PATCH", upload+"?offset=0", strings.NewReader("abc"), 200)
	scratch := filepath.Join(a.transferDir(id), "pending-interrupted")
	if err := os.WriteFile(scratch, []byte("unfinished checkpoint"), 0600); err != nil {
		t.Fatal(err)
	}
	// Startup and a later wake must both work with no open storage view. The
	// storage notification is the post-commit barrier, not a delay or a rescan.
	a.reclaimWake = make(chan struct{}, 1)
	changed, leave, ok := a.updates.subscribe()
	if !ok {
		t.Fatal("subscribe")
	}
	defer leave()
	for i, name := range []string{".upload-orphan", ".upload-next"} {
		temp := filepath.Join(path, name)
		if err = os.WriteFile(temp, []byte("garbage"), 0600); err != nil {
			t.Fatal(err)
		}
		before := a.updates.snapshot().Revisions["storage"]
		if i == 0 {
			a.background.Go(a.cleanResourceTransfers)
		} else {
			a.wakeStorageReclaim()
		}
		timer := time.NewTimer(5 * time.Second)
		for a.updates.snapshot().Revisions["storage"] == before {
			select {
			case <-changed:
			case <-timer.C:
				t.Fatal("maintenance did not publish a storage revision")
			}
		}
		timer.Stop()
		if _, err := os.Stat(temp); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("residue remains", err)
		}
		if b, err := lib.ReadContext(ctx, resources.Ref{Hash: hash, Bytes: n}); err != nil || !bytes.Equal(b, orphan) {
			t.Fatal("original lost", err)
		}
		if _, err := os.Stat(scratch); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("uncommitted checkpoint remained", err)
		}
		checkTransferQuota(t, a, n, 7)
		checkTransferStatus(t, transferRequest(t, a.handler(), "GET", upload, nil, 200), 7, 3)
	}
	transferRequest(t, a.handler(), "PATCH", upload+"?offset=3", strings.NewReader("defg"), 200)
	transferRequest(t, a.handler(), "POST", upload+"/complete", nil, 200)
	checkTransferQuota(t, a, n+7, 0)
	if got := a.updates.interested("storage"); got {
		t.Fatal("test must not depend on a storage view")
	}
}
