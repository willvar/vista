package resources

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/url"
	"path"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/minio/minio-go/v7"
	"github.com/willvar/dofs"
)

var errObjectInventory = errors.New("incomplete or invalid resource object inventory")

func (b *objectBackend) physicalKey(key string) string {
	if b.config.Prefix == "" {
		return key
	}
	return b.config.Prefix + "/" + key
}

func validListedKey(key, prefix string) bool {
	return strings.HasPrefix(key, prefix) && utf8.ValidString(key) && path.Clean(key) == key && !strings.ContainsAny(key, "\\\x00\r\n")
}

func (b *objectBackend) untrackedFiles(ctx context.Context, known map[string]bool) ([]File, error) {
	root, err := dofs.ObjectRoot(b.config.ID)
	if err != nil {
		return nil, err
	}
	prefix := b.physicalKey(root)
	var out []File
	add := func(physical, kind, token string, size int64, written time.Time) error {
		key := strings.TrimPrefix(physical, b.physicalKey(""))
		if known[key] {
			return nil
		}
		parsed, ok := b.managedKey(key)
		if !ok {
			return nil // foreign, even though it shares the namespace prefix
		}
		// An object predating this namespace may belong to lost metadata.
		if parsed.inode != 0 && written.Before(b.backend.Namespace().CreatedAt.Truncate(time.Second)) {
			return nil
		}
		free, err := b.untracked(ctx, parsed)
		if err != nil || !free {
			return err
		}
		if parsed.inode != 0 && kind == "object" {
			// A well-formed name alone is insufficient for an unjournaled PUT.
			if size < dofs.EncryptedHeaderSize {
				return nil
			}
			r, err := b.objects.GetRange(ctx, key, 0, dofs.EncryptedHeaderSize-1)
			if err != nil {
				return err
			}
			var header [dofs.EncryptedHeaderSize]byte
			_, err = io.ReadFull(r, header[:])
			if err = errors.Join(err, r.Close()); err != nil {
				return err
			}
			if chunk, err := dofs.ReadHeader(bytes.NewReader(header[:])); err != nil || chunk != dofs.DefaultChunkSize {
				return nil
			}
		}
		if token == "" {
			return errObjectInventory
		}
		out = append(out, File{Bytes: size, BackendID: b.config.ID, ID: kind + ":" + key + ":" + token, ObjectKey: key, Pending: true})
		return nil
	}
	seen := make(map[string]bool)
	for o := range b.client.ListObjectsIter(ctx, b.config.Bucket, minio.ListObjectsOptions{Prefix: prefix, Recursive: true}) {
		if o.Err != nil {
			return nil, o.Err
		}
		if !validListedKey(o.Key, prefix) || o.Size < 0 || seen[o.Key] {
			return nil, errObjectInventory
		}
		seen[o.Key] = true
		if err = add(o.Key, "object", o.ETag, o.Size, o.LastModified); err != nil {
			return nil, err
		}
	}
	uploads, err := b.multipart(ctx, prefix)
	if err != nil {
		return nil, err
	}
	for _, u := range uploads {
		if !seen[u.Key] {
			if err = add(u.Key, "multipart", u.UploadID, u.Size, u.Initiated); err != nil {
				return nil, err
			}
		}
	}
	return out, ctx.Err()
}

// ListMultipartUploads returns one page. Collect and validate all pages before
// acting: an absent ID on a truncated first page is not a deletion proof.
func (b *objectBackend) multipart(ctx context.Context, prefix string) ([]minio.ObjectMultipartInfo, error) {
	core := minio.Core{Client: b.client}
	var result []minio.ObjectMultipartInfo
	var marker [2]string
	seen := make(map[[2]string]bool)
	for {
		page, err := core.ListMultipartUploads(ctx, b.config.Bucket, prefix, marker[0], marker[1], "", 1000)
		if err != nil {
			return nil, err
		}
		if page.EncodingType == "url" && page.Prefix != prefix {
			page.Prefix, err = url.QueryUnescape(page.Prefix)
		}
		if err != nil || page.Bucket != b.config.Bucket || page.Prefix != "" && page.Prefix != prefix || len(page.CommonPrefixes) != 0 {
			return nil, errObjectInventory
		}
		for _, u := range page.Uploads {
			if !validListedKey(u.Key, prefix) || u.UploadID == "" || u.Size < 0 {
				return nil, errObjectInventory
			}
			result = append(result, u)
		}
		if !page.IsTruncated {
			return result, ctx.Err()
		}
		marker = [2]string{page.NextKeyMarker, page.NextUploadIDMarker}
		if len(page.Uploads) == 0 || !validListedKey(marker[0], prefix) || marker[1] == "" || seen[marker] {
			return nil, errObjectInventory
		}
		seen[marker] = true
	}
}

// An orphan multipart candidate owns one S3 upload ID. A DOFS reservation or
// intent owns all attempts for its unique immutable key, not prefix siblings.
func (b *objectBackend) abortMultipart(ctx context.Context, key, id string) error {
	physical := b.physicalKey(key)
	core := minio.Core{Client: b.client}
	for _, confirm := range []bool{false, true} {
		uploads, err := b.multipart(ctx, physical)
		if err != nil {
			return err
		}
		attempted := false
		for _, u := range uploads {
			if u.Key != physical || id != "" && u.UploadID != id {
				continue
			}
			if confirm {
				return errors.New("incomplete upload deletion is pending")
			}
			attempted = true
			if err := core.AbortMultipartUpload(ctx, b.config.Bucket, physical, u.UploadID); err != nil && minio.ToErrorResponse(err).Code != minio.NoSuchUpload {
				return err
			}
		}
		if !attempted {
			break
		}
	}
	return ctx.Err()
}
