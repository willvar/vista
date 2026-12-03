package agent

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"vista/internal/workerproto"

	"vista/internal/instance"
	"vista/internal/provider"
	"vista/internal/resources"
	"vista/internal/store"
	"vista/internal/tools"
)

var listResourcesSchema = map[string]any{"type": "function", "function": map[string]any{"name": "list_resources", "description": "List retained outputs produced in this Session. User inputs and temporary reads are not outputs. Returns stable hashes, names, media types, sizes and browser URLs. To display an image in a reply, use ![description](url) with the returned url, never a filesystem path or file: URL. Use read_resource to see an image, and nextAfter to continue listing.", "parameters": map[string]any{"type": "object", "properties": map[string]any{"after": map[string]any{"type": "string"}}}}}
var readResourceSchema = map[string]any{"type": "function", "function": map[string]any{"name": "read_resource", "description": "Send an original to the next model request by exactly one selector: an accessible absolute local path or a resource hash held by this Session. Availability depends on the current model and adapter. This does not publish a local file as a session output or extract text or frames. For plain text use read_file; for external file processors use stage_resource with a Session hash.", "parameters": map[string]any{"type": "object", "properties": map[string]any{"path": map[string]any{"type": "string"}, "hash": map[string]any{"type": "string"}}}}}

var publishResourceSchema = map[string]any{"type": "function", "function": map[string]any{"name": "publish_resource", "description": "Deliver a finished local file such as a report as an output of this Session. Stores an immutable copy and returns its download URL. Use only for files intended for delivery to the user, not temporary files or user input.", "parameters": map[string]any{"type": "object", "properties": map[string]any{"path": map[string]any{"type": "string"}}, "required": []string{"path"}}}}
var stageResourceSchema = map[string]any{"type": "function", "function": map[string]any{"name": "stage_resource", "description": "Materialize a Session-owned file hash to a private tool artifact for OCR, transcription or other tools that accept a local path. Does not send the original to the model or publish a Session output.", "parameters": map[string]any{"type": "object", "properties": map[string]any{"hash": map[string]any{"type": "string"}}, "required": []string{"hash"}}}}

// URLs are tool presentation data; canonical references retain only identity
// and ownership metadata and remain independent of the HTTP route.
type resourceLink struct {
	resources.Ref
	URL string `json:"url"`
}

func (r *toolRuntime) resourceLink(ref resources.Ref) resourceLink {
	return resourceLink{Ref: ref, URL: "/api/sessions/" + url.PathEscape(r.parent.SessionID) + "/resources/" + ref.Hash}
}

func (r *toolRuntime) resourceStore(ctx context.Context) (*store.Store, error) {
	if r.parent.SessionID == "" {
		return nil, errors.New("Session resources are unavailable")
	}
	dir, err := instance.DirFor(ctx)
	if err != nil {
		return nil, err
	}
	return store.OpenReadOnly(filepath.Join(dir, "vista.db"))
}

func (r *toolRuntime) listResources(ctx context.Context, call provider.ToolCall) (string, error) {
	var input struct {
		After string `json:"after"`
	}
	if err := decodeArguments(call.Function.Arguments, &input); err != nil {
		return "", err
	}
	if input.After != "" && !resources.ValidHash(input.After) {
		return "", errors.New("invalid resource cursor")
	}
	db, err := r.resourceStore(ctx)
	if err != nil {
		return "", err
	}
	defer db.Close()
	refs, err := db.SessionOutputs(ctx, r.parent.SessionID, input.After, 17)
	if err != nil {
		return "", err
	}
	more := len(refs) > 16
	if more {
		refs = refs[:16]
	}
	next := ""
	if more {
		next = refs[len(refs)-1].Hash
	}
	links := make([]resourceLink, len(refs))
	for i, ref := range refs {
		links[i] = r.resourceLink(ref)
	}
	return marshalResult(map[string]any{"resources": links, "nextAfter": next, "hasMore": more})
}

func (r *toolRuntime) readResource(ctx context.Context, call provider.ToolCall) (string, error) {
	var input struct {
		Hash string `json:"hash"`
		Path string `json:"path"`
	}
	if err := decodeArguments(call.Function.Arguments, &input); err != nil {
		return "", err
	}
	if (input.Path == "") == (input.Hash == "") || input.Hash != "" && !resources.ValidHash(input.Hash) || input.Path != "" && !filepath.IsAbs(input.Path) {
		return "", errors.New("provide exactly one absolute path or exact resource hash")
	}
	if r.emit != nil {
		if err := r.emit(workerproto.Result{RunID: r.parent.RunID, Kind: "media_admission"}); err != nil {
			return "", err
		}
	}
	var ref resources.Ref
	var inputBytes []byte
	var err error
	if input.Path != "" {
		info, statErr := os.Stat(input.Path)
		if statErr != nil {
			return "", statErr
		}
		if !info.Mode().IsRegular() || info.Size() < 1 || info.Size() > resources.MaxImageBytes {
			return "", errors.New("original must be a regular file of 1 byte to 50 MiB")
		}
		f, openErr := os.Open(input.Path)
		if openErr != nil {
			return "", openErr
		}
		defer f.Close()
		inputBytes, err = io.ReadAll(io.LimitReader(f, resources.MaxImageBytes+1))
		ref = resources.Ref{Name: filepath.Base(input.Path), Bytes: int64(len(inputBytes)), MediaType: provider.DetectResourceMedia(inputBytes)}
	} else {
		db, openErr := r.resourceStore(ctx)
		if openErr != nil {
			return "", openErr
		}
		defer db.Close()
		ref, err = db.SessionResource(ctx, r.parent.SessionID, input.Hash)
		if err != nil {
			return "", fmt.Errorf("resource is not available in this Session: %w", err)
		}
		modality := provider.ResourceModality(ref.MediaType)
		if modality == "" {
			return "", fmt.Errorf("original format %q is not supported as model input; use a file tool instead", ref.MediaType)
		}
		if err := provider.ResourceInputError(r.parent.Model, modality); err != nil {
			return "", err
		}
		limit := int64(provider.MaxInlineResourceBytes)
		if modality == "image" {
			limit = resources.MaxImageBytes
		}
		if ref.Bytes < 1 || ref.Bytes > limit {
			return "", fmt.Errorf("original exceeds %d-byte input limit", limit)
		}
		dir, dirErr := instance.DirFor(ctx)
		if dirErr != nil {
			return "", dirErr
		}
		library := resources.Library{StateDir: dir}
		unlock, lockErr := library.Lock(ctx)
		if lockErr != nil {
			return "", lockErr
		}
		defer unlock()
		inputBytes, err = library.ReadContext(ctx, ref)
	}
	if err != nil {
		return "", err
	}
	if err = ctx.Err(); err != nil {
		return "", err
	}
	media := provider.Image{MediaType: ref.MediaType, Data: inputBytes}
	if err := provider.ValidateResourceInput(r.parent.Model, media); err != nil {
		return "", err
	}
	r.resourceInput = &media
	result := map[string]any{"resource": ref, "activation": "next_request", "visualInput": provider.ResourceModality(ref.MediaType) == "image"}
	if ref.Hash != "" {
		result["resource"] = r.resourceLink(ref)
	}
	return marshalResult(result)
}

func (r *toolRuntime) publishResource(ctx context.Context, call provider.ToolCall) (string, error) {
	var input struct {
		Path string `json:"path"`
	}
	if err := decodeArguments(call.Function.Arguments, &input); err != nil {
		return "", err
	}
	if !filepath.IsAbs(input.Path) || r.parent.SessionID == "" || r.emit == nil {
		return "", errors.New("publishing requires an absolute path and an active Session")
	}
	info, err := os.Stat(input.Path)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() || info.Size() > resources.MaxAttachmentBytes {
		return "", errors.New("output must be a regular file of at most 50 MiB")
	}
	dir, err := instance.DirFor(ctx)
	if err != nil {
		return "", err
	}
	library := resources.Library{StateDir: dir}
	unlock, err := library.Lock(ctx)
	if err != nil {
		return "", err
	}
	defer unlock()
	stamp, err := library.Stamp(ctx)
	if err != nil {
		return "", err
	}
	ref, err := library.ImportAttachment(ctx, input.Path, filepath.Base(input.Path))
	if err != nil {
		return "", err
	}
	if err = r.emit(workerproto.Result{RunID: r.parent.RunID, Kind: "resource_import", Resource: &ref, ResourceStorage: &stamp, ResourceOutput: true}); err != nil {
		return "", err
	}
	return marshalResult(map[string]any{"resource": r.resourceLink(ref)})
}

func (r *toolRuntime) stageResource(ctx context.Context, call provider.ToolCall) (string, error) {
	var input struct {
		Hash string `json:"hash"`
	}
	if err := decodeArguments(call.Function.Arguments, &input); err != nil {
		return "", err
	}
	if !resources.ValidHash(input.Hash) || r.emit == nil {
		return "", errors.New("provide an exact Session resource hash")
	}
	db, err := r.resourceStore(ctx)
	if err != nil {
		return "", err
	}
	defer db.Close()
	ref, err := db.SessionResource(ctx, r.parent.SessionID, input.Hash)
	if err != nil {
		return "", err
	}
	dir, err := instance.DirFor(ctx)
	if err != nil {
		return "", err
	}
	library := resources.Library{StateDir: dir}
	unlock, err := library.Lock(ctx)
	if err != nil {
		return "", err
	}
	defer unlock()
	original, err := library.Open(ctx, ref)
	if err != nil {
		return "", err
	}
	defer original.Close()
	out, err := recordArtifactStream(ctx, r.parent.RunID, call.ID, tools.StagedOutputPrefix+"*", func(w io.Writer) error { _, err := io.Copy(w, original); return err }, r.emit)
	if err != nil {
		return "", err
	}
	return marshalResult(map[string]any{"path": out.OutputPath, "name": ref.Name, "mediaType": ref.MediaType, "bytes": out.Bytes, "hash": ref.Hash})
}
