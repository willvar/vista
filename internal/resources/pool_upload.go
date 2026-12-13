package resources

import (
	"bufio"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/google/uuid"
)

// LockUpload serializes manifest CAS, including creation and reclamation, before
// any library locks. The lock inode must outlive the directory being removed.
// Stripe the locks to bound their number independently of upload history.
func (l Library) LockUpload(ctx context.Context, id string) (func(), error) {
	locks := Library{StateDir: filepath.Join(l.StateDir, "resource-upload-locks")}
	return locks.lockFile(ctx, fmt.Sprintf("%02x.lock", sha256.Sum256([]byte(id))[0]))
}

// All mutations also exclude ordinary writers, which can hold an allocation
// snapshot across I/O with the index unlocked.
func (l Library) lockPoolWriter(ctx context.Context) (*poolIndex, func(), error) {
	end, err := l.lockFile(ctx, "resource-writer.lock")
	if err != nil {
		return nil, nil, err
	}
	p, unlock, err := l.lockPool(ctx)
	if err != nil {
		end()
		return nil, nil, err
	}
	return p, func() { unlock(); end() }, nil
}

// HoldPoolUpload assigns the entire logical file before the first ACK. Only
// uploads that started before local pool configuration need a separate file.
func (l Library) HoldPoolUpload(ctx context.Context, id string, size int64) (bool, error) {
	if id == "" || size < 0 || size > MaxAttachmentBytes {
		return false, ErrReservationConflict
	}
	p, unlock, err := l.lockPoolWriter(ctx)
	if err != nil {
		return false, err
	}
	defer unlock()
	if p.Capacity == 0 {
		return false, nil
	}
	if f, ok := p.Staged[id]; ok {
		if f.Bytes != size {
			return false, ErrReservationConflict
		}
		return true, nil
	}
	f := poolFile{ID: "pool:" + uuid.NewString(), Bytes: size}
	left := size
	for _, part := range p.free {
		if left == 0 {
			break
		}
		part.Bytes = min(part.Bytes, left)
		f.Parts = append(f.Parts, part)
		left -= part.Bytes
	}
	if left != 0 {
		return false, ErrPoolFull
	}
	if p.Staged == nil {
		p.Staged = make(map[string]poolFile)
	}
	p.Version = 2 // older allocators must not mistake held ranges for free space
	p.Staged[id] = f
	return true, l.savePool(ctx, p)
}

// DiscardPoolUpload is idempotent even after publication. Never remove a
// committed original on cancellation or failure of the SQL reference commit.
func (l Library) DiscardPoolUpload(ctx context.Context, id string) error {
	p, unlock, err := l.lockPoolWriter(ctx)
	if err != nil {
		return err
	}
	defer unlock()
	if _, ok := p.Staged[id]; !ok {
		return nil
	}
	delete(p.Staged, id)
	return l.savePool(ctx, p)
}

// WritePoolChunk takes a bounded frame, never a network reader. The caller
// holds LockUpload from checking the manifest offset until committing its new
// offset and rolling digest. No per-frame rewrite of the global index.
func (l Library) WritePoolChunk(ctx context.Context, id string, size, offset int64, chunk []byte) error {
	p, unlock, err := l.lockPoolWriter(ctx)
	if err != nil {
		return err
	}
	defer unlock()
	f, ok := p.Staged[id]
	if !ok || size != f.Bytes || offset < 0 || len(chunk) == 0 || int64(len(chunk)) > size-offset {
		return ErrReservationConflict
	}
	data, err := os.OpenFile(l.poolPath("data"), os.O_WRONLY, 0)
	if err != nil {
		return err
	}
	defer data.Close()
	for _, part := range f.Parts {
		if offset >= part.Bytes {
			offset -= part.Bytes
			continue
		}
		if err = ctx.Err(); err != nil {
			return err
		}
		n := min(part.Bytes-offset, int64(len(chunk)))
		if _, err = data.WriteAt(chunk[:n], part.Offset+offset); err != nil {
			return err
		}
		chunk, offset = chunk[n:], 0
		if len(chunk) == 0 {
			return errors.Join(data.Sync(), data.Close())
		}
	}
	return io.ErrShortWrite
}

// VerifiedPoolUpload ties verification to a particular allocation, not merely
// a claimed hash. It is intentionally not persisted across process restarts.
type VerifiedPoolUpload struct {
	generation, hash string
	MediaType        string
}

// VerifyPoolUpload reads the held ranges exactly once, outside publication and
// writer locks. LockUpload pins them; ResizePool won't relocate held ranges.
// The expected hash comes from acknowledged frames, not from arena contents.
func (l Library) VerifyPoolUpload(ctx context.Context, id string, size int64, hash string) (VerifiedPoolUpload, error) {
	p, unlock, err := l.lockPool(ctx)
	if err != nil {
		return VerifiedPoolUpload{}, err
	}
	unlock()
	f, ok := p.Staged[id]
	if !ok {
		return VerifiedPoolUpload{}, os.ErrNotExist
	}
	if f.Bytes != size || !ValidHash(hash) {
		return VerifiedPoolUpload{}, ErrReservationConflict
	}
	data, err := os.Open(l.poolPath("data"))
	if err != nil {
		return VerifiedPoolUpload{}, err
	}
	defer data.Close()
	r := bufio.NewReader(f.reader(data))
	prefix, err := r.Peek(512)
	if err != nil && !errors.Is(err, io.EOF) {
		return VerifiedPoolUpload{}, err
	}
	media := DetectMediaType(prefix)
	if err = verifyReader(ctx, r, hash, size); err != nil {
		return VerifiedPoolUpload{}, err
	}
	return VerifiedPoolUpload{f.ID, hash, media}, nil
}

// PublishPoolUpload requires LockUpload continuously from VerifyPoolUpload
// through the prepared manifest and Library.Lock through the reference commit.
// CheckWrite can itself consult the pool. Never call it under the index lock.
func (l Library) PublishPoolUpload(ctx context.Context, stamp Stamp, id string, ref Ref, verified VerifiedPoolUpload) error {
	if stamp.BackendID != LocalBackend || !ValidAttachmentRef(ref) {
		return ErrReservationConflict
	}
	endWrite, err := l.lockFile(ctx, "resource-writer.lock")
	if err != nil {
		return err
	}
	defer endWrite()
	p, unlock, err := l.lockPool(ctx)
	if err != nil {
		return err
	}
	unlock()
	f, held := p.Staged[id]
	if held && (f.Bytes != ref.Bytes || f.ID != verified.generation || ref.Hash != verified.hash || ref.MediaType != verified.MediaType) {
		return ErrReservationConflict
	}
	if existing, ok := p.Files[ref.Hash]; ok {
		// A duplicate, or a crash after the index swap but before SQL.
		data, err := os.Open(l.poolPath("data"))
		if err != nil {
			return err
		}
		err = verifyReader(ctx, existing.reader(data), ref.Hash, ref.Bytes)
		if err = errors.Join(err, data.Close()); err != nil {
			return err
		}
	} else if !held {
		return ErrReservationConflict
	}
	if err = l.CheckWrite(WithReservation(ctx, id), stamp.BackendID, ref.Hash, ref.Bytes); err != nil {
		return err
	}
	if !held {
		return syncResourceDirectory(l.poolPath(""))
	}
	release, err := l.lockFile(ctx, "resource-pool.lock")
	if err != nil {
		return err
	}
	defer release()
	if _, exists := p.Files[ref.Hash]; !exists {
		p.Files[ref.Hash] = f
	}
	delete(p.Staged, id)
	return l.savePool(ctx, p)
}
