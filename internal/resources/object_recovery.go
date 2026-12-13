package resources

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/google/uuid"
	"github.com/minio/minio-go/v7"
	"github.com/willvar/dofs"
)

var errRecoveryConflict = errors.New("resource recovery identity changed or is invalid")

type managedKey struct {
	id         string
	inode      uint64 // zero only for a check object
	generation int64
}

// DOFS ValidateGenerationObjectKey checks the inode directory, not the leaf.
// Round-trip the entire key, without normalizing anything supplied by storage.
func (b *objectBackend) managedKey(key string) (managedKey, bool) {
	root, err := dofs.ObjectRoot(b.config.ID)
	rel, ok := strings.CutPrefix(key, root)
	if err != nil || !ok {
		return managedKey{}, false
	}
	dir, leaf, _ := strings.Cut(rel, "/")
	if dir == "checks" {
		return managedKey{id: leaf}, dofs.ValidateExternalUploadID(leaf) == nil
	}
	inode, err := strconv.ParseUint(dir, 10, 63)
	if err != nil || inode <= dofs.RootInode {
		return managedKey{}, false
	}
	number, suffix, _ := strings.Cut(leaf, "-")
	generation, err := strconv.ParseInt(number, 10, 64)
	id, ok := strings.CutSuffix(suffix, ".dofs")
	if err != nil || !ok || dofs.ValidateExternalUploadID(id) != nil {
		return managedKey{}, false
	}
	want, err := dofs.GenerationObjectKey(b.config.ID, inode, generation, id)
	return managedKey{id, inode, generation}, err == nil && key == want
}

func readIntent(path string) (objectIntent, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return objectIntent{}, err
	}
	if !info.Mode().IsRegular() {
		return objectIntent{}, errRecoveryConflict
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return objectIntent{}, err
	}
	var i objectIntent
	if json.Unmarshal(data, &i) != nil || i.Bytes < 0 || i.Hash != "" && !ValidHash(i.Hash) {
		return objectIntent{}, errRecoveryConflict
	}
	return i, nil
}

func saveIntentIfMissing(path string, value objectIntent) error {
	if err := saveIntent(path, value); !errors.Is(err, os.ErrExist) {
		return err
	}
	current, err := readIntent(path)
	if err != nil {
		return err
	}
	if current != value {
		return errRecoveryConflict
	}
	return nil
}

// Read the journal and DOFS together, both at discovery and again under the
// caller's publication, migration and backend-check protection. A published
// generation needs only an ACK (possibly already done) and intent removal.
func (b *objectBackend) recovery(ctx context.Context, id string) (File, objectIntent, error) {
	if dofs.ValidateExternalUploadID(id) != nil {
		return File{}, objectIntent{}, errRecoveryConflict
	}
	i, err := readIntent(b.intentPath(id))
	hasIntent := err == nil
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return File{}, i, err
	}
	u, err := b.backend.GetDirectUpload(ctx, id)
	hasUpload := err == nil
	if err != nil && !errors.Is(err, dofs.ErrNotFound) {
		return File{}, i, err
	}
	if !hasIntent && !hasUpload {
		return File{}, i, dofs.ErrNotFound
	}
	if !hasIntent {
		i = objectIntent{UploadID: id, ObjectKey: u.ObjectKey, Bytes: u.Size}
	}
	key, ok := b.managedKey(i.ObjectKey)
	if !ok || i.UploadID != id || key.id != id {
		return File{}, i, errRecoveryConflict
	}
	if hasUpload && (key.inode != u.Inode || key.generation != u.TargetGeneration || i.ObjectKey != u.ObjectKey || i.Bytes != u.Size || i.ETag != "") {
		return File{}, i, errRecoveryConflict
	}
	f := File{BackendID: b.config.ID, ObjectKey: i.ObjectKey, ID: "intent:" + id, Bytes: i.Bytes, Pending: true}
	if key.inode == 0 {
		if i.Hash != "" {
			return File{}, i, errRecoveryConflict
		}
		return f, i, nil
	}
	n, err := b.meta.GetNode(ctx, b.config.ID, key.inode)
	if errors.Is(err, dofs.ErrNotFound) && !hasUpload {
		return f, i, nil // detached by a previous metadata-first abort
	}
	if err != nil {
		return File{}, i, err
	}
	if !n.IsFile() || !ValidHash(n.Name) || i.Hash != "" && i.Hash != n.Name {
		return File{}, i, errRecoveryConflict
	}
	if !hasIntent {
		i.Hash = n.Name
	}
	if u.State == dofs.ExternalUploadActive {
		if !u.CreatesNode || n.State != dofs.NodeStateCreating || n.Parent != dofs.RootInode || n.Generation != 0 || u.ExpectedGeneration != 0 {
			return File{}, i, errRecoveryConflict
		}
		f.ID = "upload:" + id
		return f, i, nil
	}
	generations, err := b.meta.ListGenerations(ctx, b.config.ID, n.Inode)
	if err != nil {
		return File{}, i, err
	}
	for _, g := range generations {
		if g.ObjectKey == i.ObjectKey && g.Number == key.generation && g.Size == i.Bytes {
			f.ID, f.Bytes = "ack:"+id, 0
			return f, i, nil
		}
	}
	return File{}, i, errRecoveryConflict
}

func nodeFile(n dofs.Node) File {
	f := File{Hash: n.Name, Bytes: n.Size, BackendID: n.NamespaceID, ObjectKey: n.ObjectKey, ID: fmt.Sprintf("node:%d:%d", n.Inode, n.Generation)}
	if n.State == dofs.NodeStateDeleted {
		f.ID, f.Pending = fmt.Sprintf("deleted:%d", n.Inode), true
	}
	return f
}

func (b *objectBackend) Files(ctx context.Context, includePending bool) ([]File, error) {
	var out []File
	known := make(map[string]bool)
	for _, state := range []dofs.NodeState{dofs.NodeStateReady, dofs.NodeStateDeleted} {
		nodes, err := b.meta.ListState(ctx, b.config.ID, state)
		if err != nil {
			return nil, err
		}
		for _, n := range nodes {
			if n.IsFile() && ValidHash(n.Name) {
				key, ok := b.managedKey(n.ObjectKey)
				if !ok || key.inode != n.Inode || key.generation != n.Generation || n.Size < 0 {
					return nil, errRecoveryConflict
				}
				out = append(out, nodeFile(n))
				known[n.ObjectKey] = true
			}
		}
		if !includePending {
			return out, ctx.Err()
		}
	}
	ids := make(map[string]bool)
	for _, state := range []dofs.ExternalUploadState{dofs.ExternalUploadActive, dofs.ExternalUploadCommitted} {
		uploads, err := b.meta.ListExternalUploads(ctx, b.config.ID, state)
		if err != nil {
			return nil, err
		}
		for _, u := range uploads {
			ids[u.ID] = true
		}
	}
	entries, err := os.ReadDir(filepath.Dir(b.intentPath("")))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	for _, entry := range entries {
		if id, ok := strings.CutSuffix(entry.Name(), ".json"); ok {
			ids[id] = true
		}
	}
	for id := range ids {
		f, _, err := b.recovery(ctx, id)
		if err != nil {
			return nil, err
		}
		out = append(out, f)
		known[f.ObjectKey] = true
	}
	// A reservation covers all parts of its one immutable transfer. Never
	// charge separate rows for those parts or for the corresponding PUT.
	remote, err := b.untrackedFiles(ctx, known)
	if err != nil {
		return nil, err
	}
	return append(out, remote...), ctx.Err()
}

// No external upload, generation (including history), or tombstone can own
// a DOFS key without its inode. Vista creates new files, never replacements.
func (b *objectBackend) untracked(ctx context.Context, key managedKey) (bool, error) {
	if key.inode != 0 {
		id, err := uuid.Parse(key.id)
		if err != nil || id.Version() != 4 || id.String() != key.id || key.generation != 1 {
			return false, nil
		}
		if _, err = b.meta.GetNode(ctx, b.config.ID, key.inode); !errors.Is(err, dofs.ErrNotFound) {
			return false, err
		}
	}
	if _, err := b.meta.GetExternalUpload(ctx, b.config.ID, key.id); !errors.Is(err, dofs.ErrNotFound) {
		return false, err
	}
	if _, err := os.Lstat(b.intentPath(key.id)); !errors.Is(err, os.ErrNotExist) {
		return false, err
	}
	return true, nil
}

func (b *objectBackend) Remove(ctx context.Context, f File) error {
	key, ok := b.managedKey(f.ObjectKey)
	kind, id, _ := strings.Cut(f.ID, ":")
	if !ok || f.BackendID != b.config.ID || f.Pending != (kind != "node") || f.Bytes < 0 {
		return errRecoveryConflict
	}
	var intent objectIntent
	switch kind {
	case "node", "deleted":
		return b.reclaimNode(ctx, key, f)
	case "multipart", "object":
		free, err := b.untracked(ctx, key)
		if err != nil {
			return err
		}
		if !free {
			return errRecoveryConflict
		}
		token, ok := strings.CutPrefix(id, f.ObjectKey+":")
		if !ok || token == "" {
			return errRecoveryConflict
		}
		if kind == "multipart" {
			return b.abortMultipart(ctx, f.ObjectKey, token)
		}
		intent = objectIntent{UploadID: key.id, ObjectKey: f.ObjectKey, Bytes: f.Bytes, ETag: token}
	case "upload", "intent", "ack":
		current, i, err := b.recovery(ctx, id)
		if kind == "ack" && errors.Is(err, dofs.ErrNotFound) {
			return os.ErrNotExist // already acknowledged and intent removed
		}
		if err != nil {
			return err
		}
		// The same pass may already have explicitly purged this node.
		if kind == "ack" && current.ID == "intent:"+id && current.ObjectKey == f.ObjectKey {
			if err := b.confirmDeleted(ctx, f.ObjectKey); err != nil {
				return err
			}
			return removeIntent(b.intentPath(id))
		}
		if current != f {
			return errRecoveryConflict
		}
		if kind == "ack" {
			if _, err = b.backend.GetDirectUpload(ctx, id); err == nil {
				err = b.backend.AcknowledgeDirectUpload(ctx, id)
			}
			if err != nil && !errors.Is(err, dofs.ErrNotFound) {
				return err
			}
			return removeIntent(b.intentPath(id))
		}
		intent = i
	default:
		return errRecoveryConflict
	}
	return b.discardUpload(ctx, f, intent, kind)
}

func (b *objectBackend) discardUpload(ctx context.Context, f File, intent objectIntent, kind string) error {
	id := intent.UploadID
	if intent.ETag != "" {
		info, err := b.client.StatObject(ctx, b.config.Bucket, b.physicalKey(f.ObjectKey), minio.StatObjectOptions{})
		if err != nil {
			// A previous DELETE may have succeeded without confirmation.
			if kind != "intent" || minio.ToErrorResponse(err).Code != "NoSuchKey" {
				return err
			}
			if err := b.abortMultipart(ctx, f.ObjectKey, ""); err != nil {
				return err
			}
			return removeIntent(b.intentPath(id))
		} else if info.Size != f.Bytes || info.ETag != intent.ETag {
			return errRecoveryConflict
		}
	}
	if err := saveIntentIfMissing(b.intentPath(id), intent); err != nil {
		return err
	}
	if err := b.abortMultipart(ctx, f.ObjectKey, ""); err != nil {
		return err
	}
	if kind == "upload" {
		// AbortDirectUpload takes only an ID. Recheck its binding after the
		// remote list/abort, immediately before the metadata-first operation.
		u, err := b.backend.GetDirectUpload(ctx, id)
		if err != nil {
			return err
		}
		if u.State != dofs.ExternalUploadActive || u.ObjectKey != f.ObjectKey || u.Size != f.Bytes {
			return errRecoveryConflict
		}
		if err := b.backend.AbortDirectUpload(ctx, id); err != nil {
			return err
		}
	} else if err := b.objects.Delete(ctx, f.ObjectKey); err != nil && !errors.Is(err, dofs.ErrObjectNotFound) {
		return err
	}
	if err := b.confirmDeleted(ctx, f.ObjectKey); err != nil {
		return err
	}
	return removeIntent(b.intentPath(id))
}

func (b *objectBackend) confirmDeleted(ctx context.Context, key string) error {
	if _, err := b.objects.Stat(ctx, key); err == nil {
		return errors.New("resource deletion is pending")
	} else if !errors.Is(err, dofs.ErrObjectNotFound) {
		return err
	}
	return ctx.Err()
}

// DOFS ReclaimDeleted also purges unrelated tombstones and prunes history.
// A Vista cleanup decision covers exactly one immutable node, never a history.
func (b *objectBackend) reclaimNode(ctx context.Context, key managedKey, f File) error {
	lease, err := b.meta.AcquireReclaimLease(ctx, b.config.ID)
	if err != nil {
		return err
	}
	defer lease.Close()
	n, err := b.meta.GetNode(ctx, b.config.ID, key.inode)
	if err != nil {
		return err
	}
	if !n.IsFile() || !ValidHash(n.Name) || n.Generation != key.generation || nodeFile(n) != f || !f.Pending && (n.State != dofs.NodeStateReady || n.Parent != dofs.RootInode) {
		return errRecoveryConflict
	}
	generations, err := b.meta.ListGenerations(ctx, b.config.ID, n.Inode)
	if err != nil {
		return err
	}
	if len(generations) != 1 || generations[0].ObjectKey != f.ObjectKey || generations[0].Number != n.Generation {
		return errRecoveryConflict
	}
	active, err := b.meta.ListExternalUploads(ctx, b.config.ID, dofs.ExternalUploadActive)
	if err != nil {
		return err
	}
	for _, u := range active {
		if u.Inode == n.Inode {
			return errRecoveryConflict
		}
	}
	if err = lease.Err(); err != nil {
		return err
	}
	if !f.Pending {
		if err = b.backend.Remove(ctx, dofs.RootInode, f.Hash, false); err != nil {
			return err
		}
	}
	if err = b.abortMultipart(ctx, f.ObjectKey, ""); err != nil {
		return err
	}
	if err = lease.Err(); err != nil {
		return err
	}
	if err = b.objects.Delete(ctx, f.ObjectKey); err != nil && !errors.Is(err, dofs.ErrObjectNotFound) {
		return err
	}
	if err = b.confirmDeleted(ctx, f.ObjectKey); err != nil {
		return err
	}
	if err = lease.Err(); err != nil {
		return err
	}
	purged, err := b.meta.Purge(ctx, b.config.ID, n.Inode, n.Generation)
	if err == nil && !purged {
		return errRecoveryConflict
	}
	return err
}
