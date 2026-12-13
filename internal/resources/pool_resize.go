package resources

import (
	"context"
	"crypto/rand"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
)

// ResizePool is an explicit operation under Library.Lock. Capacity is usable
// original bytes, excluding the independently releasable emergency reserve.
func (l Library) ResizePool(ctx context.Context, capacityBytes, emergencyBytes int64) (err error) {
	if capacityBytes <= 0 || emergencyBytes < 0 || capacityBytes >= math.MaxInt64-emergencyBytes {
		return errors.New("invalid local resource pool size")
	}
	unpin, err := l.lockFile(ctx, "resource-reader.lock")
	if err != nil {
		return err
	}
	defer unpin()
	endWrite, err := l.lockFile(ctx, "resource-writer.lock")
	if err != nil {
		return err
	}
	defer endWrite()
	p, release, err := l.lockPool(ctx)
	if err != nil {
		return err
	}
	defer release()
	if p.Capacity == capacityBytes && p.Emergency == emergencyBytes {
		return nil
	}
	// Never relocate a live upload. Its verifier can be reading the held
	// positions without either the writer or the publication lock.
	left := capacityBytes
	if capacityBytes < p.Capacity {
		for _, f := range p.Staged {
			left -= f.Bytes
			for _, part := range f.Parts {
				if part.Offset+part.Bytes > capacityBytes {
					return ErrPoolFull
				}
			}
		}
	}
	for _, f := range p.Files {
		left -= f.Bytes
		if left < 0 {
			return ErrPoolFull
		}
	}
	var legacy []File
	if p.Capacity == 0 {
		err = l.legacyFiles(ctx, func(f File) error {
			if f.Hash != "" {
				left -= f.Bytes
				if left < 0 {
					return ErrPoolFull
				}
				legacy = append(legacy, f)
			}
			return nil
		})
		if err != nil {
			return err
		}
		if err = os.MkdirAll(l.poolPath(""), 0700); err != nil {
			return err
		}
		if err = syncResourceDirectory(l.StateDir); err != nil {
			return err
		}
	}
	// Durably record zero before creating a previously released reserve.
	if p.Capacity == 0 || p.Emergency == 0 && emergencyBytes > 0 {
		if err = l.savePool(ctx, p); err != nil {
			return err
		}
	}
	// On failure, roll growth back against the authoritative on-disk index,
	// even when rename succeeded but the directory sync reported an error.
	defer func() {
		if err != nil {
			_, cleanup := l.loadPool(ctx)
			err = errors.Join(err, cleanup)
		}
	}()
	if err = growPoolFile(ctx, l.poolPath("data"), p.Capacity, capacityBytes); err != nil {
		return err
	}
	if err = growPoolFile(ctx, l.poolPath("emergency"), p.Emergency, emergencyBytes); err != nil {
		return err
	}
	if err = syncResourceDirectory(l.poolPath("")); err != nil {
		return err
	}
	if len(legacy) > 0 || p.Capacity > capacityBytes {
		if err = l.movePoolFiles(ctx, p, legacy, capacityBytes); err != nil {
			return err
		}
	}
	p.Capacity, p.Emergency, p.Migrating = capacityBytes, emergencyBytes, len(legacy) > 0
	if err = l.savePool(ctx, p); err != nil {
		return err
	}
	if err = l.trimPool(p); err != nil {
		return err
	}
	if p.Migrating {
		return l.finishConversion(ctx, p)
	}
	return nil
}

// Ordinary writes of fresh, incompressible bytes, never sparse extension or
// filesystem-specific preallocation. Only the newly requested suffix is filled.
func growPoolFile(ctx context.Context, path string, from, to int64) error {
	if to <= from {
		return nil
	}
	flags := os.O_WRONLY
	if from == 0 {
		flags |= os.O_CREATE | os.O_EXCL
	}
	f, err := os.OpenFile(path, flags, 0600)
	if err != nil {
		return err
	}
	input := &contextReader{ctx: ctx, reader: rand.Reader}
	_, err = io.CopyN(io.NewOffsetWriter(f, from), input, to-from)
	if err == nil {
		err = f.Sync()
	}
	return errors.Join(err, f.Close())
}

// Only uncommitted growth and already committed shrinkage can leave a suffix
// outside the index. Never synthesize missing data or truncate before writing.
func (l Library) trimPool(p *poolIndex) error {
	for _, name := range []string{"data", "emergency"} {
		n := p.Capacity
		if name == "emergency" {
			n = p.Emergency
		}
		path := l.poolPath(name)
		info, err := os.Lstat(path)
		if errors.Is(err, os.ErrNotExist) {
			if name == "emergency" {
				p.Emergency = 0
				continue
			}
			if n == 0 {
				continue
			}
			return errPoolDamaged
		}
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() || info.Size() < n {
			return errPoolDamaged
		}
		if n > 0 && info.Size() == n {
			continue
		}
		if err = syncResourceDirectory(l.poolPath("")); err != nil {
			return err
		}
		if n == 0 {
			if err = os.Remove(path); err == nil {
				err = syncResourceDirectory(l.poolPath(""))
			}
		} else {
			f, e := os.OpenFile(path, os.O_WRONLY, 0)
			if e != nil {
				return e
			}
			if err = f.Truncate(n); err == nil {
				err = f.Sync()
			}
			err = errors.Join(err, f.Close())
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// Relocate only the parts above the new end into previously free space below
// it. The previous layout and all legacy originals remain intact until commit.
func (l Library) movePoolFiles(ctx context.Context, p *poolIndex, legacy []File, limit int64) error {
	data, err := os.OpenFile(l.poolPath("data"), os.O_RDWR, 0)
	if err != nil {
		return err
	}
	defer data.Close()
	if p.Capacity == 0 {
		p.free = []segment{{0, limit}}
	} else {
		for i, part := range p.free {
			if part.Offset >= limit {
				p.free = p.free[:i]
				break
			}
			p.free[i].Bytes = min(part.Bytes, limit-part.Offset)
		}
	}
	for hash, f := range p.Files {
		var parts []segment
		moved := false
		for _, part := range f.Parts {
			keep := min(part.Bytes, max(0, limit-part.Offset))
			if keep > 0 {
				parts = append(parts, segment{part.Offset, keep})
			}
			if n := part.Bytes - keep; n != 0 {
				r := io.NewSectionReader(data, part.Offset+keep, n)
				tail, err := p.fill(data, &contextReader{ctx: ctx, reader: r}, n)
				if err != nil {
					return err
				}
				parts = append(parts, tail.Parts...)
				moved = true
			}
		}
		if moved {
			f.Parts = parts
			if err = verifyReader(ctx, f.reader(data), hash, f.Bytes); err != nil {
				return err
			}
			p.Files[hash] = f
		}
	}
	for _, file := range legacy {
		src, err := os.Open(file.path)
		if err != nil {
			return err
		}
		f, err := p.fill(data, &contextReader{ctx: ctx, reader: src}, file.Bytes)
		if err = errors.Join(err, src.Close()); err != nil {
			return err
		}
		if err = verifyReader(ctx, f.reader(data), file.Hash, file.Bytes); err != nil {
			return err
		}
		p.Files[file.Hash] = f
	}
	return errors.Join(data.Sync(), data.Close())
}

func (l Library) finishConversion(ctx context.Context, p *poolIndex) error {
	if err := syncResourceDirectory(l.poolPath("")); err != nil {
		return err
	}
	data, err := os.Open(l.poolPath("data"))
	if err != nil {
		return err
	}
	defer data.Close()
	for hash, f := range p.Files {
		path, _ := l.Path(hash)
		info, err := os.Lstat(path)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() || info.Size() != f.Bytes {
			return errPoolDamaged
		}
		if err = verifyReader(ctx, f.reader(data), hash, f.Bytes); err != nil {
			return err
		}
		if err = os.Remove(path); err != nil {
			return err
		}
		if err = syncResourceDirectory(filepath.Dir(path)); err != nil {
			return err
		}
	}
	p.Migrating = false
	return l.savePool(ctx, p)
}
