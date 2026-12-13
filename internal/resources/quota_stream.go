package resources

import (
	"context"
	"io"
	"time"

	"github.com/google/uuid"
)

// StreamReservation covers non-resumable readers that don't declare their
// length. Never hold a publication or SQLite lock while waiting for a frame.
// Like other raw precharges, a process crash is recoverable at startup.
type StreamReservation struct {
	library Library
	stamp   Stamp
	id      string
}

func (l Library) BeginStream(ctx context.Context, stamp Stamp) (*StreamReservation, error) {
	hold := &StreamReservation{library: l, stamp: stamp, id: "raw-" + uuid.NewString()}
	if err := l.Reserve(ctx, stamp, hold.id, 0); err != nil {
		return nil, err
	}
	return hold, nil
}
func (s *StreamReservation) ID() string { return s.id }

// Copy buffers at most one additional frame, charges that frame atomically,
// then writes it. Do not charge padding on a short final read.
func (s *StreamReservation) Copy(ctx context.Context, dst io.Writer, src io.Reader) (int64, error) {
	buf := make([]byte, 1<<20)
	var size int64
	for {
		n := 0
		for n < len(buf) {
			if err := ctx.Err(); err != nil {
				return size, err
			}
			got, err := src.Read(buf[n:])
			n += got
			if err == io.EOF {
				break
			}
			if err != nil {
				return size, err
			}
			if got == 0 {
				return size, io.ErrNoProgress
			}
		}
		if n == 0 {
			return size, nil
		}
		next := size + int64(n)
		if next > MaxAttachmentBytes {
			return size, ErrQuotaExceeded
		}
		if e := s.library.reserve(ctx, s.stamp, s.id, next, true); e != nil {
			return size, e
		}
		written, e := dst.Write(buf[:n])
		size += int64(written)
		if e != nil {
			return size, e
		}
		if written != n {
			return size, io.ErrShortWrite
		}
		if n < len(buf) {
			return size, nil
		}
	}
}
func (s *StreamReservation) Close() error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return s.library.Release(ctx, s.id)
}
