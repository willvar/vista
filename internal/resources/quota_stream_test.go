package resources_test

import (
	"bytes"
	"errors"
	"io"
	"os"
	"testing"
	"testing/iotest"

	"vista/internal/resources"
)

func TestQuotaStreamChargesBeforeWritingEachFrame(t *testing.T) {
	ctx := t.Context()
	lib := resources.Library{StateDir: t.TempDir()}
	stamp, err := lib.Stamp(ctx)
	if err != nil {
		t.Fatal(err)
	}
	const limit = 1<<20 + 17
	if err = lib.SetQuota(ctx, stamp.BackendID, limit); err != nil {
		t.Fatal(err)
	}
	for _, size := range []int{limit + 1, limit} {
		hold, err := lib.BeginStream(ctx, stamp)
		if err != nil {
			t.Fatal(err)
		}
		input := bytes.Repeat([]byte("x"), size)
		var dst bytes.Buffer
		n, err := hold.Copy(ctx, &dst, bytes.NewReader(input))
		if size > limit {
			if !errors.Is(err, resources.ErrQuotaExceeded) || n != 1<<20 || dst.Len() != 1<<20 {
				t.Fatalf("overrun: %d/%d %v", n, dst.Len(), err)
			}
		} else if err != nil || n != int64(size) || !bytes.Equal(dst.Bytes(), input) {
			t.Fatalf("copy: %d %v", n, err)
		}
		assertQuota(t, lib, stamp.BackendID, limit, 0, n)
		if err = hold.Close(); err != nil {
			t.Fatal(err)
		}
		assertQuota(t, lib, stamp.BackendID, limit, 0, 0)
	}
	hold, err := lib.BeginStream(ctx, stamp)
	if err != nil {
		t.Fatal(err)
	}
	defer hold.Close()
	broken := io.MultiReader(bytes.NewBufferString("short"), iotest.ErrReader(io.ErrUnexpectedEOF))
	if _, err = hold.Copy(ctx, io.Discard, broken); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("truncation became successful EOF: %v", err)
	}
}

func TestQuotaGeneratedStreamUsesItsOwnReservation(t *testing.T) {
	ctx := t.Context()
	lib := resources.Library{StateDir: t.TempDir()}
	stamp, err := lib.Stamp(ctx)
	if err != nil {
		t.Fatal(err)
	}
	data := append([]byte("\x89PNG\r\n\x1a\n"), bytes.Repeat([]byte("test"), 800)...)
	n := int64(len(data))
	if err = lib.SetQuota(ctx, stamp.BackendID, n); err != nil {
		t.Fatal(err)
	}
	hold, err := lib.BeginStream(ctx, stamp)
	if err != nil {
		t.Fatal(err)
	}
	defer hold.Close()
	file, ref, err := hold.StageGenerated(ctx, bytes.NewReader(data), false)
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if ref.Bytes != n || ref.MediaType != "image/png" {
		t.Fatalf("bad reference: %+v", ref)
	}
	assertQuota(t, lib, stamp.BackendID, n, 0, n)
	unlock, err := lib.Lock(ctx)
	if err != nil {
		t.Fatal(err)
	}
	_, count, err := lib.Put(resources.WithReservation(ctx, hold.ID()), file)
	unlock()
	if count != n || err != nil {
		t.Fatalf("publish: %v", err)
	}
	if err = hold.Close(); err != nil {
		t.Fatal(err)
	}
	assertQuota(t, lib, stamp.BackendID, n, n, 0)
}
