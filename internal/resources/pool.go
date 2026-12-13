package resources

import (
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

var ErrPoolFull = errors.New("not enough free space in the local resource pool")
var errPoolDamaged = errors.New("inconsistent local resource pool")

// The index is the only commit point. Segments are byte ranges in one reusable
// data file; their complement is free, even after an interrupted write. No
// padding, free-list journal or allocation proportional to capacity is needed.
// Index reads and rewrites scale with the number of originals and fragments.
type poolIndex struct {
	Version   int
	Capacity  int64
	Emergency int64
	Migrating bool
	Files     map[string]poolFile
	Staged    map[string]poolFile `json:",omitempty"` // upload ID, never a published hash
	free      []segment
}

type poolFile struct {
	ID    string
	Bytes int64
	Parts []segment
}

type segment struct{ Offset, Bytes int64 }

func (p *poolIndex) validate() error {
	if p.Version != 1 && p.Version != 2 || p.Capacity < 0 || p.Emergency < 0 || p.Capacity >= math.MaxInt64-p.Emergency || p.Files == nil ||
		p.Capacity == 0 && (len(p.Files) != 0 || len(p.Staged) != 0 || p.Emergency != 0) {
		return errPoolDamaged
	}
	var used []segment
	count := func(f poolFile) error {
		if !strings.HasPrefix(f.ID, "pool:") || f.Bytes < 0 {
			return errPoolDamaged
		}
		left := f.Bytes
		for _, part := range f.Parts {
			if part.Offset < 0 || part.Bytes <= 0 || part.Bytes > p.Capacity-part.Offset || part.Bytes > left {
				return errPoolDamaged
			}
			left -= part.Bytes
			used = append(used, part)
		}
		if left != 0 {
			return errPoolDamaged
		}
		return nil
	}
	for hash, f := range p.Files {
		if !ValidHash(hash) || count(f) != nil {
			return errPoolDamaged
		}
	}
	for id, f := range p.Staged {
		if p.Version != 2 || id == "" || count(f) != nil {
			return errPoolDamaged
		}
	}
	slices.SortFunc(used, func(a, b segment) int { return cmp.Compare(a.Offset, b.Offset) })
	p.free = nil
	var end int64
	for _, part := range used {
		if part.Offset < end {
			return errPoolDamaged
		}
		if part.Offset > end {
			p.free = append(p.free, segment{end, part.Offset - end})
		}
		end = part.Offset + part.Bytes
	}
	if end < p.Capacity {
		p.free = append(p.free, segment{end, p.Capacity - end})
	}
	return nil
}

func (l Library) poolPath(name string) string {
	return filepath.Join(l.StateDir, "resource-pool", name)
}

// Lock order: publication (if held), migration reader (if needed), writer,
// then pool index. No database calls or attempts to acquire Lock under the pool lock.
func (l Library) lockPool(ctx context.Context) (*poolIndex, func(), error) {
	release, err := l.lockFile(ctx, "resource-pool.lock")
	if err != nil {
		return nil, nil, err
	}
	p, err := l.loadPool(ctx)
	if err != nil {
		release()
		return nil, nil, err
	}
	return p, release, nil
}

func (l Library) loadPool(ctx context.Context) (*poolIndex, error) {
	p := &poolIndex{Version: 1, Files: make(map[string]poolFile)}
	dir, err := os.Lstat(l.poolPath(""))
	if errors.Is(err, os.ErrNotExist) {
		return p, nil
	}
	if err != nil {
		return nil, err
	}
	if !dir.IsDir() {
		return nil, errPoolDamaged
	}
	if err = removeIntent(l.poolPath("index.next")); err != nil {
		return nil, err
	}
	data, err := os.ReadFile(l.poolPath("index"))
	if errors.Is(err, os.ErrNotExist) {
		// An initial, empty index always precedes the first allocation.
		for _, name := range []string{"data", "emergency"} {
			if _, err = os.Lstat(l.poolPath(name)); !errors.Is(err, os.ErrNotExist) {
				return nil, errPoolDamaged
			}
		}
		return p, nil
	}
	if err != nil {
		return nil, err
	}
	if len(data) < sha256.Size {
		return nil, errPoolDamaged
	}
	body := data[sha256.Size:]
	sum := sha256.Sum256(body)
	p = new(poolIndex)
	if !bytes.Equal(sum[:], data[:sha256.Size]) || json.Unmarshal(body, p) != nil || p.validate() != nil {
		return nil, errPoolDamaged
	}
	if err = l.trimPool(p); err != nil {
		return nil, err
	}
	if p.Migrating {
		if err = l.finishConversion(ctx, p); err != nil {
			return nil, err
		}
	}
	return p, ctx.Err()
}

func (l Library) savePool(ctx context.Context, p *poolIndex) error {
	if err := p.validate(); err != nil {
		return err
	}
	body, err := json.Marshal(p)
	if err != nil {
		return err
	}
	sum := sha256.Sum256(body)
	tmp := l.poolPath("index.next")
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer os.Remove(tmp)
	if _, err = f.Write(sum[:]); err == nil {
		_, err = f.Write(body)
	}
	if err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close(), ctx.Err()); err != nil {
		return err
	}
	if err = os.Rename(tmp, l.poolPath("index")); err != nil {
		return err
	}
	return syncResourceDirectory(l.poolPath(""))
}

// PoolSize reports committed net capacity and the remaining emergency file.
// A library which has never been configured has neither.
func (l Library) PoolSize() (capacityBytes, emergencyBytes int64, err error) {
	if _, err = os.Lstat(l.poolPath("")); errors.Is(err, os.ErrNotExist) {
		return 0, 0, nil
	}
	p, release, err := l.lockPool(context.Background())
	if err != nil {
		return 0, 0, err
	}
	defer release()
	return p.Capacity, p.Emergency, nil
}

// ReleaseEmergency needs neither the publication lock nor space for an index
// rewrite. Absence of this independent file durably means zero bytes held.
func (l Library) ReleaseEmergency(ctx context.Context) error {
	release, err := l.lockFile(ctx, "resource-pool.lock")
	if err != nil {
		return err
	}
	defer release()
	dir, err := os.Lstat(l.poolPath(""))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !dir.IsDir() {
		return errPoolDamaged
	}
	if err = removeIntent(l.poolPath("emergency")); err != nil {
		return err
	}
	return syncResourceDirectory(l.poolPath(""))
}
