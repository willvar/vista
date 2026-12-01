package resources

import (
	"bufio"
	"context"
	"errors"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

const MaxAttachmentBytes = 50 << 20

// Declared browser MIME is not used as a storage identity. Unknown formats
// retain their original bytes and can still be processed by a file tool.
func DetectMediaType(prefix []byte) string {
	if len(prefix) >= 4 && string(prefix[:4]) == "fLaC" {
		return "audio/flac"
	}
	t, _, _ := mime.ParseMediaType(http.DetectContentType(prefix))
	return t
}

func ValidAttachmentRef(ref Ref) bool {
	t, _, err := mime.ParseMediaType(ref.MediaType)
	return err == nil && t == ref.MediaType && ValidHash(ref.Hash) && ref.Bytes >= 0 && ref.Bytes <= MaxAttachmentBytes && len(ref.Name) <= 1024 && !strings.ContainsAny(ref.Name, "\r\n\x00")
}

func ValidAttachmentPaths(paths []string) bool {
	if len(paths) > 32 {
		return false
	}
	for _, path := range paths {
		if len(path) > 4096 || strings.ContainsRune(path, 0) || !filepath.IsAbs(path) {
			return false
		}
	}
	return true
}

// ImportAttachment publishes a staged, size-bounded upload under the caller's lock.
func (l Library) ImportAttachment(ctx context.Context, path, name string) (Ref, error) {
	f, err := os.Open(path)
	if err != nil {
		return Ref{}, err
	}
	defer f.Close()
	r := bufio.NewReader(f)
	prefix, err := r.Peek(512)
	if err != nil && !errors.Is(err, io.EOF) {
		return Ref{}, err
	}
	media := DetectMediaType(prefix)
	hash, n, err := l.Put(ctx, io.LimitReader(r, MaxAttachmentBytes+1))
	if err != nil {
		return Ref{}, err
	}
	ref := Ref{Hash: hash, Bytes: n, Name: name, MediaType: media, ReferenceOnly: true}
	if !ValidAttachmentRef(ref) {
		return Ref{}, errors.New("invalid or oversized attachment")
	}
	return ref, nil
}
