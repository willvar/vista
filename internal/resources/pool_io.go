package resources

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"sort"

	"github.com/google/uuid"
)

// Never expose the arena handle to consumers, including through os.File's
// WriteTo fast path. Seeking and range requests see only the logical original.
type poolReader struct {
	data  *os.File
	parts []segment
	ends  []int64
}

func (f poolFile) reader(data *os.File) *io.SectionReader {
	r := &poolReader{data: data, parts: f.Parts}
	var end int64
	for _, part := range f.Parts {
		end += part.Bytes
		r.ends = append(r.ends, end)
	}
	return io.NewSectionReader(r, 0, f.Bytes)
}

func (r *poolReader) ReadAt(buf []byte, off int64) (int, error) {
	if off < 0 {
		return 0, os.ErrInvalid
	}
	i := sort.Search(len(r.ends), func(i int) bool { return r.ends[i] > off })
	n := 0
	for len(buf) > 0 {
		if i == len(r.parts) {
			return n, io.EOF
		}
		part := r.parts[i]
		left := r.ends[i] - off
		m, err := r.data.ReadAt(buf[:min(int64(len(buf)), left)], part.Offset+part.Bytes-left)
		n += m
		if err != nil {
			return n, err
		}
		buf, off = buf[m:], off+int64(m)
		i++
	}
	return n, nil
}

// fill writes directly into unused segments. The in-memory allocation is
// disposable until the data is synced and the new index replaces the old one.
func (p *poolIndex) fill(data *os.File, input io.Reader, limit int64) (poolFile, error) {
	f := poolFile{ID: "pool:" + uuid.NewString()}
	buf := make([]byte, 64<<10)
	for len(p.free) > 0 && f.Bytes < limit {
		part := &p.free[0]
		want := min(part.Bytes, limit-f.Bytes)
		n, err := io.CopyBuffer(io.NewOffsetWriter(data, part.Offset), io.LimitReader(input, want), buf)
		if err != nil {
			return poolFile{}, err
		}
		if n > 0 {
			f.Parts = append(f.Parts, segment{part.Offset, n})
			f.Bytes += n
			part.Offset += n
			part.Bytes -= n
			if part.Bytes == 0 {
				p.free = p.free[1:]
			}
		}
		if n < want {
			break
		}
	}
	return f, nil
}

func (l Library) putPooled(ctx context.Context, p *poolIndex, input io.Reader, expected Ref) (string, int64, error) {
	if _, exists := p.Files[expected.Hash]; expected.Hash != "" && !exists {
		var available int64
		for _, part := range p.free {
			available += part.Bytes
		}
		if expected.Bytes > available {
			return "", 0, ErrPoolFull
		}
	}
	data, err := os.OpenFile(l.poolPath("data"), os.O_RDWR, 0)
	if err != nil {
		return "", 0, err
	}
	defer data.Close()
	sum := sha256.New()
	f, err := p.fill(data, io.TeeReader(input, sum), p.Capacity)
	if err != nil {
		return "", 0, err
	}
	// Even a completely full pool can accept a duplicate. Once out of space
	// hash only as far as the largest existing original, plus one byte.
	var extra int64
	if len(p.free) == 0 {
		largest := f.Bytes
		for _, existing := range p.Files {
			largest = max(largest, existing.Bytes)
		}
		extra, err = io.Copy(sum, io.LimitReader(input, largest-f.Bytes+1))
		if err != nil {
			return "", 0, err
		}
	}
	if err = ctx.Err(); err != nil {
		return "", 0, err
	}
	hash := hex.EncodeToString(sum.Sum(nil))
	n := f.Bytes + extra
	if expected.Hash != "" && (expected.Hash != hash || expected.Bytes != n) {
		return "", 0, errors.New("resource changed while publishing")
	}
	// When bytes did not fit, the bounded duplicate probe may have hashed
	// only a prefix. Never journal it as a prospective publication.
	if _, exists := p.Files[hash]; extra != 0 && !exists {
		return "", 0, ErrPoolFull
	}
	if err = l.CheckWrite(ctx, LocalBackend, hash, n); err != nil {
		return "", 0, err
	}
	if existing, ok := p.Files[hash]; ok {
		if err = verifyReader(ctx, existing.reader(data), hash, n); err != nil {
			return "", 0, err
		}
		return hash, n, nil
	}
	if err = data.Sync(); err != nil {
		return "", 0, err
	}
	if err = data.Close(); err != nil {
		return "", 0, err
	}
	release, err := l.lockFile(ctx, "resource-pool.lock")
	if err != nil {
		return "", 0, err
	}
	defer release()
	p.Files[hash] = f
	if err = l.savePool(ctx, p); err != nil {
		return "", 0, err
	}
	return hash, n, nil
}

func (l Library) localInfo(p *poolIndex, hash string) (int64, error) {
	path, err := l.Path(hash)
	if err != nil {
		return 0, err
	}
	if p.Capacity != 0 {
		f, ok := p.Files[hash]
		if !ok {
			return 0, os.ErrNotExist
		}
		return f.Bytes, nil
	}
	info, err := os.Stat(path)
	if err != nil {
		return 0, err
	}
	if !info.Mode().IsRegular() {
		return 0, errors.New("resource is not a regular file")
	}
	return info.Size(), nil
}

// Callers hold Lock through Close, or the migration reader lock plus deletion
// protection, so resize and reuse cannot invalidate the physical snapshot.
func (l Library) openLocal(ctx context.Context, hash string, expected *int64) (*Original, int64, error) {
	p, release, err := l.lockPool(ctx)
	if err != nil {
		return nil, 0, err
	}
	release()
	n, err := l.localInfo(p, hash)
	if err != nil {
		return nil, 0, err
	}
	if expected != nil && *expected != n {
		return nil, 0, errors.New("resource size does not match its reference")
	}
	if p.Capacity == 0 {
		file, err := l.openLegacy(ctx, Ref{Hash: hash, Bytes: n})
		if err != nil {
			return nil, 0, err
		}
		return &Original{originalReader: file, file: file}, n, nil
	}
	data, err := os.Open(l.poolPath("data"))
	if err != nil {
		return nil, 0, err
	}
	f := p.Files[hash]
	if err = verifyReader(ctx, f.reader(data), hash, n); err != nil {
		data.Close()
		return nil, 0, err
	}
	return &Original{originalReader: f.reader(data), file: data}, n, nil
}
