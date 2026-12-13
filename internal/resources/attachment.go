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

// Resource sizes and offsets round-trip through JSON numbers in the SDK. This
// is a wire-format bound, not a storage quota or a model-input limit.
const MaxAttachmentBytes = 1<<53 - 1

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

// ValidMessageRef checks IPC references without treating an opaque attachment
// as a direct image input. In particular a zero-length text file is valid.
func ValidMessageRef(ref Ref) bool {
	if ref.ReferenceOnly {
		return ValidAttachmentRef(ref)
	}
	return ValidHash(ref.Hash) && ValidImageType(ref.MediaType) && ref.Bytes > 0 && ref.Bytes <= MaxImageBytes && len(ref.Name) <= 1024 && !strings.ContainsAny(ref.Name, "\x00\r\n")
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

// ImportAttachment streams a regular file under the caller's publication lock.
// Reject sources that grow or shrink instead of publishing a truncated prefix.
func (l Library) ImportAttachment(ctx context.Context, path, name string) (Ref, error) {
	f, err := os.Open(path)
	if err != nil {
		return Ref{}, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return Ref{}, err
	}
	if !info.Mode().IsRegular() || info.Size() > MaxAttachmentBytes || len(name) > 1024 || strings.ContainsAny(name, "\r\n\x00") {
		return Ref{}, errors.New("invalid attachment file")
	}
	r := bufio.NewReader(f)
	prefix, err := r.Peek(512)
	if err != nil && !errors.Is(err, io.EOF) {
		return Ref{}, err
	}
	media := DetectMediaType(prefix)
	hash, n, err := l.Put(ctx, io.LimitReader(r, info.Size()+1))
	if err != nil {
		return Ref{}, err
	}
	ref := Ref{Hash: hash, Bytes: n, Name: name, MediaType: media, ReferenceOnly: true}
	if n != info.Size() || !ValidAttachmentRef(ref) {
		return Ref{}, errors.New("invalid or changed attachment")
	}
	return ref, nil
}
