package resources

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/google/uuid"
	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
	"github.com/willvar/dofs"
	dofssqlite "github.com/willvar/dofs/metadata/sqlite"
	dofss3 "github.com/willvar/dofs/object/s3"
	"net/url"
	"vista/internal/network"
)

// Backend owns its readers, metadata connection and key-provider state until
// Close. Logical resource identity is independent of the physical locator.
type Backend interface {
	Open(context.Context, string) (io.ReadCloser, int64, string, error)
	PutFile(context.Context, io.ReadSeeker, string, int64) error
	Files(context.Context, bool) ([]File, error)
	Remove(context.Context, File) error
	Close() error
}

type localBackend struct{ library Library }

func (b *localBackend) Open(ctx context.Context, hash string) (io.ReadCloser, int64, string, error) {
	// A migration reads without Library.Lock and can stream directly into an
	// upload. Only relocation must wait, not publication or other readers.
	unpin, err := b.library.lockFile(ctx, "resource-reader.lock")
	if err != nil {
		return nil, 0, "", err
	}
	f, size, err := b.library.openLocal(ctx, hash, nil)
	if err != nil {
		unpin()
		return nil, 0, "", err
	}
	f.unpin = unpin
	return f, size, hash, nil
}
func (b *localBackend) PutFile(ctx context.Context, f io.ReadSeeker, hash string, size int64) error {
	if !ValidHash(hash) || size < 0 {
		return errors.New("invalid resource")
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return err
	}
	_, _, err := b.library.putLocal(ctx, f, Ref{Hash: hash, Bytes: size})
	return err
}
func (b *localBackend) Files(ctx context.Context, includePending bool) ([]File, error) {
	p, release, err := b.library.lockPool(ctx)
	if err != nil {
		return nil, err
	}
	defer release()
	var out []File
	for hash, f := range p.Files {
		out = append(out, File{Hash: hash, Bytes: f.Bytes, BackendID: LocalBackend, ID: f.ID})
	}
	if p.Capacity != 0 && !includePending {
		return out, ctx.Err()
	}
	err = b.library.legacyFiles(ctx, func(f File) error {
		if f.Hash == "" && includePending || f.Hash != "" && p.Capacity == 0 {
			f.Pending = f.Hash == ""
			f.BackendID = LocalBackend
			f.ID = f.path
			out = append(out, f)
		}
		return nil
	})
	return out, err
}
func (b *localBackend) Remove(ctx context.Context, f File) error {
	endWrite, err := b.library.lockFile(ctx, "resource-writer.lock")
	if err != nil {
		return err
	}
	defer endWrite()
	p, release, err := b.library.lockPool(ctx)
	if err != nil {
		return err
	}
	defer release()
	if p.Capacity == 0 || f.Hash == "" {
		return os.Remove(f.path)
	}
	item, ok := p.Files[f.Hash]
	if !ok || item.ID != f.ID {
		return os.ErrNotExist // this generation is already gone
	}
	delete(p.Files, f.Hash)
	return b.library.savePool(ctx, p)
}
func (b *localBackend) Close() error { return nil }

type objectIntent struct {
	UploadID  string `json:"uploadId"`
	ObjectKey string `json:"objectKey"`
	Hash      string `json:"hash"`
	Bytes     int64  `json:"bytes"`
	ETag      string `json:"etag,omitempty"` // observed identity of a late PUT
}
type objectBackend struct {
	config    BackendConfig
	stateDir  string
	meta      *dofssqlite.Store
	objects   dofs.ObjectStore
	keys      *dofs.EnvelopeKeyProvider
	backend   *dofs.Backend
	client    *minio.Client
	transport network.Transport
}

func (l Library) ConfigDir() string { return filepath.Dir(l.StateDir) }
func (l Library) OpenBackend(ctx context.Context, id string) (Backend, error) {
	if id == LocalBackend {
		return &localBackend{library: l}, nil
	}
	settings, err := LoadSettings(l.ConfigDir())
	if err != nil {
		return nil, err
	}
	cfg, err := settings.Backend(id)
	if err != nil {
		return nil, err
	}
	return openObjectBackend(ctx, l.StateDir, cfg, false)
}

func openObjectBackend(ctx context.Context, stateDir string, cfg BackendConfig, prepare bool) (_ *objectBackend, err error) {
	if err = cfg.Validate(); err != nil {
		return nil, err
	}
	// DOFS trims outer whitespace. Never list and delete with different prefixes.
	if strings.TrimSpace(cfg.Prefix) != cfg.Prefix {
		return nil, errors.New("invalid storage prefix")
	}
	u, _ := url.Parse(cfg.Endpoint)
	base, err := minio.DefaultTransport(u.Scheme == "https")
	if err != nil {
		return nil, err
	}
	settings, err := network.Load(filepath.Dir(stateDir))
	if err != nil {
		return nil, err
	}
	policy, err := settings.Select(settings.GlobalProxy)
	if err != nil {
		return nil, err
	}
	transport := network.Transport{Base: base, Policy: &policy, Scope: network.ApplicationScope}

	client, err := minio.New(u.Host, &minio.Options{Creds: credentials.NewStaticV4(cfg.AccessKey, cfg.SecretKey, cfg.SessionToken), Secure: u.Scheme == "https", Region: cfg.Region, Transport: transport})
	if err != nil {
		return nil, errors.New("could not create object storage client")
	}
	objects, err := dofss3.NewWithClient(client, cfg.Bucket, cfg.Prefix)
	if err != nil {
		return nil, err
	}
	meta, err := dofssqlite.Open(ctx, dofssqlite.Config{Path: metadataPath(stateDir, cfg.ID)})
	if err != nil {
		return nil, err
	}
	b := &objectBackend{config: cfg, stateDir: stateDir, meta: meta, objects: objects, client: client, transport: transport}
	defer func() {
		if err != nil {
			b.Close()
		}
	}()
	if prepare {
		if err = meta.Migrate(ctx); err != nil {
			return nil, err
		}
	}
	master, _ := hex.DecodeString(cfg.MasterKey)
	b.keys, err = dofs.NewEnvelopeKeyProvider(master)
	dofs.Clear(master)
	if err != nil {
		return nil, err
	}
	if prepare {
		if _, err = meta.GetNamespace(ctx, cfg.ID); errors.Is(err, dofs.ErrNotFound) {
			var wrapped []byte
			wrapped, err = b.keys.WrapNewNamespaceKey()
			if err != nil {
				return nil, err
			}
			_, err = meta.CreateNamespace(ctx, dofs.Namespace{ID: cfg.ID, Label: "Vista resources", WrappedKEK: wrapped, HistoryLimit: 1})
		}
		if err != nil {
			return nil, err
		}
	}
	b.backend, err = dofs.NewBackend(ctx, cfg.ID, meta, objects, b.keys, dofs.BackendOptions{ControlPlane: true})
	if err != nil {
		return nil, err
	}
	return b, nil
}
func (b *objectBackend) Close() error {
	b.transport.CloseIdleConnections()
	var err error
	if b.backend != nil {
		err = b.backend.Close()
	}
	if b.keys != nil {
		b.keys.Close()
	}
	if b.meta != nil {
		err = errors.Join(err, b.meta.Close())
	}
	return err
}
func (b *objectBackend) Open(ctx context.Context, hash string) (io.ReadCloser, int64, string, error) {
	if !ValidHash(hash) {
		return nil, 0, "", errors.New("invalid resource hash")
	}
	n, err := b.backend.Lookup(ctx, dofs.RootInode, hash)
	if err != nil {
		return nil, 0, "", err
	}
	r, err := b.backend.OpenPlaintext(ctx, n)
	return r, n.Size, fmt.Sprintf("%d:%d", n.Inode, n.Generation), err
}
func (b *objectBackend) intentPath(id string) string {
	return filepath.Join(b.stateDir, "resource-backends", b.config.ID, "uploads", id+".json")
}
func (b *objectBackend) PutFile(ctx context.Context, f io.ReadSeeker, hash string, size int64) error {
	if !ValidHash(hash) || size < 0 {
		return errors.New("invalid resource")
	}
	lib := Library{StateDir: b.stateDir}
	if err := lib.CheckWrite(ctx, b.config.ID, hash, size); err != nil {
		return err
	}
	if n, err := b.backend.Lookup(ctx, dofs.RootInode, hash); err == nil {
		if n.Size != size {
			return errors.New("existing resource size mismatch")
		}
		r, _, _, err := b.Open(ctx, hash)
		if err != nil {
			return err
		}
		defer r.Close()
		return verifyReader(ctx, r, hash, size)
	} else if !errors.Is(err, dofs.ErrNotFound) {
		return err
	}
	// A failed single-file transfer is retried as a fresh immutable upload.
	// Retain its exact recovery key if remote deletion has an uncertain result.
	uploads, err := b.meta.ListExternalUploads(ctx, b.config.ID, dofs.ExternalUploadActive)
	if err != nil {
		return err
	}
	for _, upload := range uploads {
		node, err := b.meta.GetNode(ctx, b.config.ID, upload.Inode)
		if err != nil {
			return err
		}
		if node.Name != hash {
			continue
		}
		if err = b.Remove(ctx, File{ID: "upload:" + upload.ID, BackendID: b.config.ID, ObjectKey: upload.ObjectKey, Bytes: upload.Size, Pending: true}); err != nil {
			return err
		}
	}
	// Intent precedes all payload transfer and survives AbortDirectUpload's
	// metadata-first deletion, so a failed remote deletion never loses its key.
	key, err := dofs.GenerateKey()
	if err != nil {
		return err
	}
	defer dofs.Clear(key)
	up, err := b.backend.PrepareDirectUpload(ctx, dofs.DirectUploadRequest{ID: uuid.NewString(), Parent: dofs.RootInode, Name: hash, Mode: 0600, Size: size, FileKey: key})
	if err != nil {
		return err
	}
	intent := objectIntent{UploadID: up.ID, ObjectKey: up.ObjectKey, Hash: hash, Bytes: size}
	if err = saveIntent(b.intentPath(up.ID), intent); err != nil {
		return err
	}
	if _, err = f.Seek(0, io.SeekStart); err != nil {
		return err
	}
	transferCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	reader, writer := io.Pipe()
	done := make(chan error, 1)
	go func() {
		e := dofs.EncryptStream(key, &contextReader{ctx: transferCtx, reader: f}, writer)
		_ = writer.CloseWithError(e)
		done <- e
	}()
	encryptedSize, err := dofs.CheckedEncryptedSize(size, dofs.DefaultChunkSize)
	if err == nil {
		err = b.objects.Put(transferCtx, up.ObjectKey, reader, encryptedSize)
	}
	if err != nil {
		cancel()
		_ = reader.CloseWithError(err)
	}
	streamErr := <-done
	_ = reader.Close()
	if err != nil {
		return err
	}
	if streamErr != nil {
		return streamErr
	}
	if _, err = b.backend.CommitDirectUpload(ctx, up.ID); err != nil {
		return err
	}
	// Durable ready-node metadata precedes acknowledgement and intent removal.
	if err = b.backend.AcknowledgeDirectUpload(ctx, up.ID); err != nil {
		return err
	}
	return removeIntent(b.intentPath(up.ID))
}
func saveIntent(path string, value objectIntent) error {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	if _, err := os.Lstat(path); err == nil {
		return os.ErrExist
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	file, err := os.CreateTemp(filepath.Dir(path), ".intent-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if err = json.NewEncoder(file).Encode(value); err != nil {
		return err
	}
	if err = file.Sync(); err != nil {
		return err
	}
	if err = file.Close(); err != nil {
		return err
	}
	if err = os.Rename(file.Name(), path); err != nil {
		return err
	}
	return syncResourceDirectory(filepath.Dir(path))
}
func removeIntent(path string) error {
	err := os.Remove(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func verifyReader(ctx context.Context, r io.Reader, hash string, size int64) error {
	sum := sha256.New()
	n, err := io.Copy(sum, io.LimitReader(&contextReader{ctx: ctx, reader: r}, size+1))
	if err != nil {
		return err
	}
	if n != size || hex.EncodeToString(sum.Sum(nil)) != hash {
		return errors.New("resource content does not match its hash")
	}
	return nil
}

type contextReader struct {
	ctx    context.Context
	reader io.Reader
}

func (r *contextReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.reader.Read(p)
}
