package resources

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
)

type originalReader interface {
	io.ReadSeeker
	io.ReaderAt
}

// Original exposes only the verified logical stream. Only remote originals
// require a private file to make arbitrary seeks possible.
type Original struct {
	originalReader
	file      *os.File
	unpin     func()
	temporary string
}

func (f *Original) Close() error {
	err := f.file.Close()
	if f.unpin != nil {
		f.unpin()
	}
	if f.temporary != "" {
		err = errors.Join(err, os.Remove(f.temporary))
	}
	return err
}

func (l Library) Put(ctx context.Context, input io.Reader) (string, int64, error) {
	stamp, err := l.Stamp(ctx)
	if err != nil {
		return "", 0, err
	}
	if stamp.BackendID == LocalBackend {
		return l.putLocal(ctx, input, Ref{})
	}
	f, hash, size, err := l.stage(ctx, input)
	if err != nil {
		return "", 0, err
	}
	defer os.Remove(f.Name())
	defer f.Close()
	backend, err := l.OpenBackend(ctx, stamp.BackendID)
	if err != nil {
		return "", 0, err
	}
	defer backend.Close()
	if err = backend.PutFile(ctx, f, hash, size); err != nil {
		return "", 0, err
	}
	return hash, size, nil
}
func (l Library) stage(ctx context.Context, input io.Reader) (*os.File, string, int64, error) {
	dir := filepath.Join(l.StateDir, "resource-staging")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, "", 0, err
	}
	f, err := os.CreateTemp(dir, "original-*")
	if err != nil {
		return nil, "", 0, err
	}
	sum := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, sum), &contextReader{ctx: ctx, reader: input})
	if err != nil {
		f.Close()
		os.Remove(f.Name())
		return nil, "", 0, err
	}
	return f, hex.EncodeToString(sum.Sum(nil)), n, nil
}
func (l Library) Read(ref Ref) ([]byte, error) { return l.ReadContext(context.Background(), ref) }
func (l Library) ReadContext(ctx context.Context, ref Ref) ([]byte, error) {
	f, err := l.Open(ctx, ref)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(&contextReader{ctx: ctx, reader: f}, ref.Bytes+1))
}
func (l Library) Open(ctx context.Context, ref Ref) (*Original, error) {
	stamp, err := l.Stamp(ctx)
	if err != nil {
		return nil, err
	}
	if stamp.BackendID == LocalBackend {
		f, _, err := l.openLocal(ctx, ref.Hash, &ref.Bytes)
		return f, err
	}
	backend, err := l.OpenBackend(ctx, stamp.BackendID)
	if err != nil {
		return nil, err
	}
	defer backend.Close()
	r, size, _, err := backend.Open(ctx, ref.Hash)
	if err != nil {
		return nil, err
	}
	defer r.Close()
	if size != ref.Bytes || size < 0 {
		return nil, errors.New("resource size does not match its reference")
	}
	f, hash, n, err := l.stage(ctx, io.LimitReader(r, size+1))
	if err != nil {
		return nil, err
	}
	if hash != ref.Hash || n != size {
		f.Close()
		os.Remove(f.Name())
		return nil, errors.New("resource content does not match its hash")
	}
	if _, err = f.Seek(0, io.SeekStart); err != nil {
		f.Close()
		os.Remove(f.Name())
		return nil, err
	}
	return &Original{originalReader: f, file: f, temporary: f.Name()}, nil
}
func (l Library) Stat(ctx context.Context, stamp Stamp, ref Ref) error {
	backend, err := l.OpenBackend(ctx, stamp.BackendID)
	if err != nil {
		return err
	}
	defer backend.Close()
	if stamp.BackendID == LocalBackend {
		p, release, err := l.lockPool(ctx)
		if err != nil {
			return err
		}
		defer release()
		n, err := l.localInfo(p, ref.Hash)
		if err != nil {
			return err
		}
		if n != ref.Bytes {
			return errors.New("resource file is unavailable")
		}
		return nil
	}
	b := backend.(*objectBackend)
	node, err := b.backend.Lookup(ctx, 1, ref.Hash)
	if err != nil {
		return err
	}
	if node.Size != ref.Bytes {
		return errors.New("resource size mismatch")
	}
	return nil
}
func (l Library) Files(ctx context.Context, visit func(File) error) error {
	stamp, err := l.Stamp(ctx)
	if err != nil {
		return err
	}
	files, err := l.BackendFiles(ctx, stamp.BackendID, true)
	if err != nil {
		return err
	}
	for _, f := range files {
		if err = visit(f); err != nil {
			return err
		}
	}
	return nil
}
func (l Library) BackendFiles(ctx context.Context, id string, includePending bool) ([]File, error) {
	backend, err := l.OpenBackend(ctx, id)
	if err != nil {
		return nil, err
	}
	defer backend.Close()
	return backend.Files(ctx, includePending)
}
func (l Library) RemoveFile(ctx context.Context, f File) error {
	if err := l.InvalidateQuotaLocked(ctx, f.BackendID); err != nil {
		return err
	}
	backend, err := l.OpenBackend(ctx, f.BackendID)
	if err != nil {
		return err
	}
	defer backend.Close()
	return backend.Remove(ctx, f)
}

// CopyOriginal never takes the publication lock. Its durable migration task
// protects source/target deletion; immutable objects make unlocked reads safe.
func (l Library) CopyOriginal(ctx context.Context, source, target, hash string, size int64) (string, error) {
	if !ValidHash(hash) || size < 0 {
		return "", errors.New("invalid resource")
	}
	ctx, err := l.admitCopy(ctx, target, hash, size)
	if err != nil {
		return "", err
	}
	src, err := l.OpenBackend(ctx, source)
	if err != nil {
		return "", err
	}
	defer src.Close()
	dst, err := l.OpenBackend(ctx, target)
	if err != nil {
		return "", err
	}
	defer dst.Close()
	r, n, _, err := src.Open(ctx, hash)
	if err != nil {
		return "", err
	}
	if n != size {
		r.Close()
		return "", errors.New("migration source size changed")
	}
	switch {
	case target == LocalBackend:
		// Validate the expected identity before publishing, without a second
		// full-size file alongside the preallocated pool.
		_, _, err = l.putLocal(ctx, io.LimitReader(r, size+1), Ref{Hash: hash, Bytes: size})
		err = errors.Join(err, r.Close())
	case source == LocalBackend:
		// The verified local original is already seekable.
		err = errors.Join(dst.PutFile(ctx, r.(*Original), hash, size), r.Close())
	default:
		var f *os.File
		var actual string
		f, actual, n, err = l.stage(ctx, io.LimitReader(r, size+1))
		closeErr := r.Close()
		if err != nil {
			return "", errors.Join(err, closeErr)
		}
		defer os.Remove(f.Name())
		defer f.Close()
		if closeErr != nil {
			return "", closeErr
		}
		if actual != hash || n != size {
			return "", errors.New("migration source integrity check failed")
		}
		err = dst.PutFile(ctx, f, hash, size)
	}
	if err != nil {
		return "", err
	}
	check, n, locator, err := dst.Open(ctx, hash)
	if err != nil {
		return "", err
	}
	err = verifyReader(ctx, check, hash, size)
	closeErr := check.Close()
	if n != size {
		return "", errors.New("migration target size mismatch")
	}
	return locator, errors.Join(err, closeErr)
}
