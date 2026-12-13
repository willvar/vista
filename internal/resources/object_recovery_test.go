package resources

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"
	"github.com/minio/minio-go/v7"
	"github.com/willvar/dofs"
	"vista/internal/resourcetest"
)

func recoveryBackend(t *testing.T) (*objectBackend, *resourcetest.S3) {
	t.Helper()
	s3 := resourcetest.NewS3(t)
	cfg := BackendConfig{ID: uuid.NewString(), Kind: "s3", Endpoint: s3.Server.URL, Bucket: "resources", Region: "us-east-1", AccessKey: "test", SecretKey: "test", MasterKey: strings.Repeat("ab", 32)}
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	b, err := openObjectBackend(t.Context(), filepath.Join(dir, "state"), cfg, true)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { b.Close() })
	return b, s3
}

// Stop a real DOFS direct upload between PUT and CommitDirectUpload.
func prepareRecovery(t *testing.T, b *objectBackend, data string, replace bool) objectIntent {
	t.Helper()
	ctx := t.Context()
	hash := fmt.Sprintf("%x", sha256.Sum256([]byte(data)))
	key, err := dofs.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	defer dofs.Clear(key)
	u, err := b.backend.PrepareDirectUpload(ctx, dofs.DirectUploadRequest{ID: uuid.NewString(), Parent: dofs.RootInode, Name: hash, Size: int64(len(data)), FileKey: key, Replace: replace})
	if err != nil {
		t.Fatal(err)
	}
	intent := objectIntent{UploadID: u.ID, ObjectKey: u.ObjectKey, Hash: hash, Bytes: u.Size}
	if err = saveIntent(b.intentPath(u.ID), intent); err != nil {
		t.Fatal(err)
	}
	var encrypted bytes.Buffer
	if err = dofs.EncryptStream(key, strings.NewReader(data), &encrypted); err != nil {
		t.Fatal(err)
	}
	if err = b.objects.Put(ctx, u.ObjectKey, &encrypted, int64(encrypted.Len())); err != nil {
		t.Fatal(err)
	}
	return intent
}

func pendingRecovery(t *testing.T, b *objectBackend, key string, size int64) File {
	t.Helper()
	files, err := b.Files(t.Context(), true)
	if err != nil {
		t.Fatal(err)
	}
	var pending []File
	for _, f := range files {
		if f.ObjectKey == key && f.Pending {
			pending = append(pending, f)
		}
	}
	if len(pending) != 1 || pending[0].Bytes != size {
		t.Fatalf("expected one pending record of %d bytes, got %d records", size, len(pending))
	}
	return pending[0]
}

func TestObjectRecoveryCommittedOnlyFinishesMetadata(t *testing.T) {
	for _, stop := range []string{"before-ack", "after-ack", "missing-intent", "retained"} {
		t.Run(stop, func(t *testing.T) {
			ctx := t.Context()
			b, s3 := recoveryBackend(t)
			const data = "must stay readable"
			i := prepareRecovery(t, b, data, false)
			stale := pendingRecovery(t, b, i.ObjectKey, i.Bytes)
			if _, err := b.backend.CommitDirectUpload(ctx, i.UploadID); err != nil {
				t.Fatal(err)
			}
			if stop == "after-ack" {
				if err := b.backend.AcknowledgeDirectUpload(ctx, i.UploadID); err != nil {
					t.Fatal(err)
				}
			}
			if stop == "missing-intent" {
				if err := os.Remove(b.intentPath(i.UploadID)); err != nil {
					t.Fatal(err)
				}
			}
			if stop == "retained" {
				next := prepareRecovery(t, b, data, true)
				if _, err := b.backend.CommitDirectUpload(ctx, next.UploadID); err != nil {
					t.Fatal(err)
				}
				if err := b.backend.AcknowledgeDirectUpload(ctx, next.UploadID); err != nil {
					t.Fatal(err)
				}
				if err := removeIntent(b.intentPath(next.UploadID)); err != nil {
					t.Fatal(err)
				}
			}
			s3.SetHook(func(r *http.Request) int {
				if r.Method == http.MethodDelete || r.URL.Query().Has("delete") {
					t.Error("metadata recovery attempted physical deletion")
					return 403
				}
				return 0
			})
			if err := b.Remove(ctx, stale); err == nil {
				t.Fatal("stale active upload was treated as deleted")
			}
			if err := b.Remove(ctx, pendingRecovery(t, b, i.ObjectKey, 0)); err != nil {
				t.Fatal(err)
			}
			if _, err := b.backend.GetDirectUpload(ctx, i.UploadID); !errors.Is(err, dofs.ErrNotFound) {
				t.Fatal("committed reservation still present", err)
			}
			files, err := b.Files(ctx, true)
			if err != nil || len(files) != 1 || files[0].Pending || files[0].Bytes != i.Bytes || files[0].Hash != i.Hash || len(s3.Raw(i.ObjectKey)) == 0 {
				t.Fatal("ready accounting or retained generation changed", err)
			}
			r, _, _, err := b.Open(ctx, i.Hash)
			if err != nil {
				t.Fatal(err)
			}
			defer r.Close()
			got, err := io.ReadAll(r)
			if err != nil || string(got) != data {
				t.Fatal("recovered original changed", err)
			}
		})
	}
}

func TestObjectRecoveryValidatesIntentAndRetriesDetachedUpload(t *testing.T) {
	ctx := t.Context()
	b, s3 := recoveryBackend(t)
	i := prepareRecovery(t, b, "not committed", false)
	f := pendingRecovery(t, b, i.ObjectKey, i.Bytes)
	path := b.intentPath(i.UploadID)
	bad := i
	bad.Bytes++
	if err := saveIntentIfMissing(path, bad); err == nil {
		t.Fatal("mismatched existing intent silently accepted")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := saveIntent(path, bad); err != nil {
		t.Fatal(err)
	}
	if err := b.Remove(ctx, f); err == nil || s3.Count() != 1 {
		t.Fatal("mismatched intent did not stop abort", err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{http.MethodDelete, http.MethodHead} {
		s3.SetHook(func(r *http.Request) int {
			if r.Method == method {
				return 403
			}
			return 0
		})
		if err := b.Remove(ctx, f); err == nil {
			t.Fatal("failed deletion or missing confirmation was counted as successful")
		}
		if _, err := b.backend.GetDirectUpload(ctx, i.UploadID); !errors.Is(err, dofs.ErrNotFound) {
			t.Fatal("test did not cross the metadata-first abort", err)
		}
		s3.SetHook(nil)
		f = pendingRecovery(t, b, i.ObjectKey, i.Bytes)
	}
	if err := b.Remove(ctx, f); err != nil {
		t.Fatal(err)
	}
	if files, err := b.Files(ctx, true); err != nil || len(files) != 0 || s3.Count() != 0 {
		t.Fatal("retry did not settle the charge", err)
	}
}

func TestObjectRecoveryOnlyVisitsManagedKeysAndOneTombstone(t *testing.T) {
	ctx := t.Context()
	b, s3 := recoveryBackend(t)
	i := prepareRecovery(t, b, "explicit deletion", false)
	if _, err := b.backend.CommitDirectUpload(ctx, i.UploadID); err != nil {
		t.Fatal(err)
	}
	if err := b.backend.AcknowledgeDirectUpload(ctx, i.UploadID); err != nil {
		t.Fatal(err)
	}
	if err := removeIntent(b.intentPath(i.UploadID)); err != nil {
		t.Fatal(err)
	}
	if err := b.backend.Remove(ctx, dofs.RootInode, i.Hash, false); err != nil {
		t.Fatal(err)
	}
	root, _ := dofs.ObjectRoot(b.config.ID)
	check := root + "checks/late-arrival"
	s3.PutUntracked(check, []byte("late"))
	for _, suffix := range []string{"not-owned", "checks/not/a-check", "checks/report.txt", "12/a.dofs", "0012/00000000000000000001-invalid.dofs"} {
		s3.PutUntracked(root+suffix, []byte("foreign"))
	}
	files, err := b.Files(ctx, true)
	if err != nil || len(files) != 2 {
		t.Fatalf("foreign objects exposed as cleanup candidates: %d records, %v", len(files), err)
	}
	if err := b.Remove(ctx, pendingRecovery(t, b, check, 4)); err != nil {
		t.Fatal(err)
	}
	if len(s3.Raw(i.ObjectKey)) == 0 || s3.Count() != 6 {
		t.Fatal("an unrelated tombstone or foreign object was reclaimed")
	}
	deleted := pendingRecovery(t, b, i.ObjectKey, i.Bytes)
	s3.SetHook(func(r *http.Request) int {
		if r.Method == http.MethodHead {
			return 403
		}
		return 0
	})
	if err = b.Remove(ctx, deleted); err == nil {
		t.Fatal("unconfirmed tombstone was purged")
	}
	s3.SetHook(nil)
	if err := b.Remove(ctx, pendingRecovery(t, b, i.ObjectKey, i.Bytes)); err != nil || s3.Count() != 5 {
		t.Fatal("failed to retry only the tombstone", err)
	}
}

func TestObjectRecoveryRejectsMalformedInventoryAndStaleKeys(t *testing.T) {
	ctx := t.Context()
	b, s3 := recoveryBackend(t)
	i := prepareRecovery(t, b, "protected", false)
	f := pendingRecovery(t, b, i.ObjectKey, i.Bytes)
	root, _ := dofs.ObjectRoot(b.config.ID)
	for _, key := range []string{root + "checks/../foreign", root + "checks//leaf", root + `checks/bad\leaf`, root + "checks/leaf/"} {
		s3.PutUntracked(key, []byte("foreign"))
		if files, err := b.Files(ctx, true); err == nil || len(files) != 0 {
			t.Fatal("partial inventory returned despite malformed key")
		}
		bad := f
		bad.ObjectKey = key
		if err := b.Remove(ctx, bad); err == nil || string(s3.Raw(key)) != "foreign" {
			t.Fatal("invalid key accepted")
		}
	}
	if _, err := b.backend.GetDirectUpload(ctx, i.UploadID); err != nil {
		t.Fatal("reservation lost", err)
	}
}

func TestObjectRecoveryRechecksUntrackedGeneration(t *testing.T) {
	ctx := t.Context()
	b, s3 := recoveryBackend(t)
	i := prepareRecovery(t, b, "late PUT", false)
	late := s3.Raw(i.ObjectKey)
	if err := b.Remove(ctx, pendingRecovery(t, b, i.ObjectKey, i.Bytes)); err != nil {
		t.Fatal(err)
	}
	s3.PutUntracked(i.ObjectKey, bytes.Repeat([]byte("x"), len(late)))
	if files, err := b.Files(ctx, true); err != nil || len(files) != 0 {
		t.Fatal("foreign payload accepted solely by name", err)
	}
	s3.PutUntracked(i.ObjectKey, late)
	stale := pendingRecovery(t, b, i.ObjectKey, int64(len(late)))
	s3.Corrupt(i.ObjectKey)
	if err := b.Remove(ctx, stale); err == nil || s3.Count() != 1 {
		t.Fatal("stale object identity accepted")
	}
	s3.PutUntracked(i.ObjectKey, late)
	s3.SetHook(func(r *http.Request) int {
		if r.Method == http.MethodDelete {
			return 403
		}
		return 0
	})
	if err := b.Remove(ctx, stale); err == nil {
		t.Fatal("failed deletion reported as success")
	}
	s3.SetHook(nil)
	retry := pendingRecovery(t, b, i.ObjectKey, int64(len(late)))
	s3.Corrupt(i.ObjectKey)
	if err := b.Remove(ctx, retry); err == nil || s3.Count() != 1 {
		t.Fatal("retry lost the original ETag")
	}
	s3.PutUntracked(i.ObjectKey, late)
	if err := b.Remove(ctx, retry); err != nil || s3.Count() != 0 {
		t.Fatal("failed to remove late ciphertext", err)
	}
}

// The normal HTTP fixture has no multipart implementation. Use the real SDK
// against deliberately partial responses, including a 404 on the first abort.
func TestObjectRecoveryPagedMultipartConfirmation(t *testing.T) {
	ctx := t.Context()
	b, s3 := recoveryBackend(t)
	i := prepareRecovery(t, b, "pending", false)
	f := pendingRecovery(t, b, i.ObjectKey, i.Bytes)
	key := i.ObjectKey
	var aborts atomic.Int32
	var malformed atomic.Bool
	malformed.Store(true)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if r.Method == http.MethodDelete {
			if r.URL.Path != "/resources/"+key || q.Get("uploadId") != "target" {
				t.Error("aborted a different key or upload ID")
			}
			if aborts.Add(1) == 1 {
				w.WriteHeader(http.StatusNotFound)
			} else {
				w.WriteHeader(http.StatusNoContent)
			}
			return
		}
		if q.Get("prefix") != key || !q.Has("uploads") {
			t.Error("multipart enumeration widened")
		}
		fmt.Fprint(w, "<ListMultipartUploadsResult><Bucket>resources</Bucket>")
		if q.Get("key-marker") == "" {
			fmt.Fprintf(w, `<Upload><Key>%s.other</Key><UploadId>sibling</UploadId></Upload><IsTruncated>true</IsTruncated><NextKeyMarker>%s.other</NextKeyMarker><NextUploadIdMarker>sibling</NextUploadIdMarker>`, key, key)
		} else {
			if q.Get("key-marker") != key+".other" || q.Get("upload-id-marker") != "sibling" {
				t.Error("incorrect continuation markers")
			}
			if malformed.Load() {
				fmt.Fprint(w, `<IsTruncated>true</IsTruncated>`)
			} else if aborts.Load() < 2 {
				fmt.Fprintf(w, `<Upload><Key>%s</Key><UploadId>target</UploadId></Upload>`, key)
			}
		}
		fmt.Fprint(w, "</ListMultipartUploadsResult>")
	}))
	defer server.Close()
	client, err := minio.New(server.Listener.Addr().String(), &minio.Options{Region: "us-east-1"})
	if err != nil {
		t.Fatal(err)
	}
	b.client = client
	for n := int32(0); n < 2; n++ {
		if err := b.Remove(ctx, f); err == nil || aborts.Load() != n || s3.Count() != 1 {
			t.Fatal("incomplete listing or lingering multipart accepted", n, err)
		}
		if _, err := b.backend.GetDirectUpload(ctx, i.UploadID); err != nil {
			t.Fatal("reservation lost", err)
		}
		if _, err := os.Stat(b.intentPath(i.UploadID)); err != nil {
			t.Fatal("intent lost", err)
		}
		malformed.Store(false)
	}
	if err := b.Remove(ctx, f); err != nil || aborts.Load() != 2 || s3.Count() != 0 {
		t.Fatal("failed to retry paginated deletion", err)
	}
}
