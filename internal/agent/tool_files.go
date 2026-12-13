package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"vista/internal/instance"
	"vista/internal/provider"
	"vista/internal/resources"
	"vista/internal/tools"
)

const defaultReadFileLines = 200

var readFileSchema = map[string]any{"type": "function", "function": map[string]any{
	"name":        "read_file",
	"description": "Read numbered UTF-8 lines at an absolute path or by an exact resource hash owned by the current Session. Provide exactly one of path or hash. Use 1-based line numbers from search. For exact unnumbered resource text instead, use hash and byteOffset (start at 0, continue with nextOffset until complete). Defaults to line 1 and 200 lines. Returns the actual line range and nextLine; set startLine to nextLine to continue. Large pages stop between complete lines; a single oversized line is saved for read_tool_output. SHA-256 covers the entire original file for optimistic writes; line-number prefixes are not file contents. Example: {\"path\":\"/project/file.ts\",\"startLine\":280,\"lineCount\":80}.",
	"parameters": map[string]any{
		"type": "object",
		"properties": map[string]any{
			"path":       map[string]any{"type": "string"},
			"hash":       map[string]any{"type": "string"},
			"byteOffset": map[string]any{"type": "integer", "minimum": 0, "description": "UTF-8 byte position, for hash only; omit line arguments."},
			"startLine":  map[string]any{"type": "integer", "minimum": 1, "description": "First line to read (1-based, default 1)."},
			"lineCount":  map[string]any{"type": "integer", "minimum": 1, "description": "Maximum number of lines to read (default 200)."},
		},
	},
}}

type fileReadPage struct {
	Path       string `json:"path"`
	SHA256     string `json:"sha256"`
	Content    string `json:"content"`
	StartLine  int    `json:"startLine"`
	EndLine    int    `json:"endLine"`
	LineCount  int    `json:"lineCount"`
	TotalLines int    `json:"totalLines"`
	NextLine   int    `json:"nextLine,omitempty"`
	Bytes      int    `json:"bytes"`
	Truncated  bool   `json:"truncated"`
}

func (r *toolRuntime) readFile(ctx context.Context, call provider.ToolCall) (string, error) {
	var input struct {
		Path       string `json:"path"`
		Hash       string `json:"hash"`
		StartLine  *int   `json:"startLine"`
		ByteOffset *int64 `json:"byteOffset"`
		LineCount  *int   `json:"lineCount"`
	}
	if err := decodeArguments(call.Function.Arguments, &input); err != nil {
		return "", err
	}
	if input.ByteOffset != nil && (input.Hash == "" || input.StartLine != nil || input.LineCount != nil || *input.ByteOffset < 0) {
		return "", errors.New("byteOffset requires a resource hash, a nonnegative offset, and no line arguments")
	}
	start, count := 1, defaultReadFileLines
	if input.StartLine != nil {
		start = *input.StartLine
	}
	if input.LineCount != nil {
		count = *input.LineCount
	}
	if start < 1 || count < 1 {
		return "", errors.New("startLine and lineCount must be positive integers; line numbers start at 1")
	}
	stateDir, err := instance.DirFor(ctx)
	if err != nil {
		return "", err
	}
	dir := filepath.Join(stateDir, "outputs")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	selected, err := os.CreateTemp(dir, "lines-*")
	if err != nil {
		return "", err
	}
	defer selected.Close()
	defer os.Remove(selected.Name())
	// Leave room for JSON escaping and metadata without splitting source lines.
	if (input.Path == "") == (input.Hash == "") || input.Hash != "" && !resources.ValidHash(input.Hash) {
		return "", errors.New("provide exactly one absolute path or exact resource hash")
	}
	var file tools.LinePage
	if input.Hash != "" {
		db, openErr := r.resourceStore(ctx)
		if openErr != nil {
			return "", openErr
		}
		defer db.Close()
		ref, refErr := db.SessionResource(ctx, r.parent.SessionID, input.Hash)
		if refErr != nil {
			return "", fmt.Errorf("resource is not available in this Session: %w", refErr)
		}
		library := resources.Library{StateDir: stateDir}
		unlock, lockErr := library.Lock(ctx)
		if lockErr != nil {
			return "", lockErr
		}
		defer unlock()
		original, origErr := library.Open(ctx, ref)
		if origErr != nil {
			return "", origErr
		}
		defer original.Close()
		if input.ByteOffset != nil {
			return readResourceTextPage(ctx, original, ref, *input.ByteOffset)
		}
		file, err = tools.ReadLinesFrom(ctx, original, "resource:"+ref.Hash, start, min(count, maxToolResultLines-2), maxToolResult-2048, selected)
	} else {
		file, err = tools.ReadLines(ctx, input.Path, start, min(count, maxToolResultLines-2), maxToolResult-2048, selected)
	}
	if err != nil {
		return "", err
	}
	page := fileReadPage{Path: file.Path, SHA256: file.SHA256, StartLine: start, EndLine: file.EndLine,
		LineCount: file.EndLine - start + 1, TotalLines: file.TotalLines, Bytes: int(file.Bytes), Truncated: file.EndLine < file.TotalLines}
	if page.Truncated {
		page.NextLine = page.EndLine + 1
	}
	if _, err = selected.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	if !file.Oversized {
		text, err := io.ReadAll(selected)
		if err != nil {
			return "", err
		}
		page.Content = string(text)
		return marshalResult(page)
	}
	// A first line larger than a page is retained in an artifact. JSON is
	// escaped in bounded chunks instead of materializing the line in RAM.
	reference, err := recordToolOutputStream(ctx, r.parent.RunID, call.ID, func(output io.Writer) error {
		envelope, err := json.Marshal(page)
		if err != nil {
			return err
		}
		prefix, suffix, _ := strings.Cut(string(envelope), `"content":""`)
		if _, err = io.WriteString(output, prefix+`"content":`); err != nil {
			return err
		}
		if err = streamJSONString(ctx, output, selected); err != nil {
			return err
		}
		_, err = io.WriteString(output, suffix)
		return err
	}, r.emit)
	if err != nil {
		return "", err
	}
	if _, err = selected.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	preview, err := io.ReadAll(io.LimitReader(selected, maxToolResult/8))
	if err != nil {
		return "", err
	}
	page.Content = textPrefix(string(preview), len(preview))
	output, err := marshalResult(page)
	if err != nil {
		return "", err
	}
	return modelToolPreview(output, reference), nil
}

var searchSchema = map[string]any{"type": "function", "function": map[string]any{"name": "search", "description": "Search UTF-8 file contents under an absolute root, respecting .gitignore. Start with the known project directory and narrow include globs. Use literal for plain text, contextLines for nearby numbered lines, and mode content/files/count. Results group numbered matches by file; join each relative path to root for read_file. Files mode returns paths whose CONTENT matches; use find_files to match names. Inaccessible subtrees are skipped with warnings and truncated=true.", "parameters": map[string]any{"type": "object", "properties": map[string]any{
	"root": map[string]any{"type": "string"}, "pattern": map[string]any{"type": "string"},
	"include": map[string]any{"type": "array", "items": map[string]any{"type": "string"}}, "exclude": map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
	"literal": map[string]any{"type": "boolean"}, "ignoreCase": map[string]any{"type": "boolean"},
	"contextLines": map[string]any{"type": "integer", "minimum": 0, "maximum": tools.MaxToolResultLines}, "mode": map[string]any{"type": "string", "enum": []string{"content", "files", "count"}},
}, "required": []string{"root", "pattern"}}}}

func (r *toolRuntime) search(ctx context.Context, call provider.ToolCall) (string, error) {
	var input tools.SearchOptions
	if err := decodeArguments(call.Function.Arguments, &input); err != nil {
		return "", err
	}
	result, err := tools.SearchFiles(ctx, input)
	if err != nil {
		return "", err
	}
	return marshalSearchOutput(input.Root, result)
}

var findFilesSchema = map[string]any{"type": "function", "function": map[string]any{"name": "find_files", "description": "Find names by glob under an absolute root without reading file contents. Start in the known workspace/project rather than scanning the whole home directory. A basename glob like * or *.go matches at every depth; use a path prefix like src/**/*.go to narrow the tree. Join returned relative paths to root. Respects ancestor/nested .gitignore; skips .git, node_modules and symlinks. Results are sorted by traversal path and bounded; narrow pattern/root when truncated. Inaccessible subtrees are skipped with warnings and truncated=true.", "parameters": map[string]any{"type": "object", "properties": map[string]any{
	"root": map[string]any{"type": "string"}, "pattern": map[string]any{"type": "string"}, "exclude": map[string]any{"type": "array", "items": map[string]any{"type": "string"}}, "limit": map[string]any{"type": "integer", "minimum": 1, "maximum": tools.MaxToolResultLines},
}, "required": []string{"root", "pattern"}}}}

func (r *toolRuntime) findFiles(ctx context.Context, call provider.ToolCall) (string, error) {
	var input struct {
		Root    string
		Pattern string
		Exclude []string
		Limit   int
	}
	if err := decodeArguments(call.Function.Arguments, &input); err != nil {
		return "", err
	}
	result, err := tools.FindFiles(ctx, input.Root, input.Pattern, input.Exclude, input.Limit)
	if err != nil {
		return "", err
	}
	return marshalFindFilesOutput(input.Root, result)
}

var writeFileSchema = map[string]any{"type": "function", "function": map[string]any{"name": "write_file", "description": "Atomically write UTF-8 content at an absolute path only if its SHA-256 matches the value from read_file, or expectedSha256 is 'missing' for a new file.", "parameters": map[string]any{"type": "object", "properties": map[string]any{"path": map[string]any{"type": "string"}, "expectedSha256": map[string]any{"type": "string"}, "content": map[string]any{"type": "string"}}, "required": []string{"path", "expectedSha256", "content"}}}}

func (r *toolRuntime) writeFile(ctx context.Context, call provider.ToolCall) (string, error) {
	var input struct {
		Path           string `json:"path"`
		ExpectedSHA256 string `json:"expectedSha256"`
		Content        string `json:"content"`
	}
	if err := decodeArguments(call.Function.Arguments, &input); err != nil {
		return "", err
	}
	stateDir, err := instance.DirFor(ctx)
	if err != nil {
		return "", err
	}
	result, err := tools.WriteFileWithDiff(ctx, stateDir, input.Path, input.ExpectedSHA256, input.Content)
	if err != nil {
		return "", err
	}
	return r.fileWriteResult(ctx, call, result)
}

func (r *toolRuntime) fileWriteResult(ctx context.Context, call provider.ToolCall, result tools.FileWrite) (string, error) {
	// Persist the diff independently of the bounded model/event summary. A
	// presentation failure must not turn an already committed write into a
	// retryable tool error (which could repeat the side effect).
	if r.emit != nil {
		ref, saveErr := recordToolOutputStream(ctx, r.parent.RunID, call.ID, func(w io.Writer) error {
			return json.NewEncoder(w).Encode(result)
		}, r.emit)
		if saveErr == nil {
			return marshalResult(map[string]any{"path": result.Path, "sha256": result.SHA256, "artifactId": ref.ArtifactID, "bytes": ref.Bytes})
		}
	}
	result.Diff.Unified, result.Diff.Omitted = "", "unavailable"
	return marshalResult(result)
}

// streamJSONString preserves the source exactly while bounding each escaped chunk.
func streamJSONString(ctx context.Context, w io.Writer, r io.Reader) error {
	if _, err := io.WriteString(w, `"`); err != nil {
		return err
	}
	buffer := make([]byte, (32<<10)+utf8.UTFMax)
	pending := 0
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		n, err := r.Read(buffer[pending : 32<<10])
		n += pending
		cut := n
		if err != io.EOF {
			for cut > 0 && !utf8.Valid(buffer[:cut]) && n-cut < utf8.UTFMax {
				cut--
			}
		}
		if !utf8.Valid(buffer[:cut]) {
			return errors.New("file changed to invalid UTF-8")
		}
		escaped, encodeErr := json.Marshal(string(buffer[:cut]))
		if encodeErr != nil {
			return encodeErr
		}
		if _, writeErr := w.Write(escaped[1 : len(escaped)-1]); writeErr != nil {
			return writeErr
		}
		pending = copy(buffer, buffer[cut:n])
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
	}
	_, err := io.WriteString(w, `"`)
	return err
}

// Resource text pages are lossless even for a single very long line, CRLF,
// JSON escapes or embedded NUL. Fit the encoded tool budget, not just the
// source bytes, so the continuation cursor always reaches the model directly.
func readResourceTextPage(ctx context.Context, source io.ReaderAt, ref resources.Ref, offset int64) (string, error) {
	if offset < 0 || offset > ref.Bytes {
		return "", errors.New("invalid resource offset")
	}
	data := make([]byte, min(ref.Bytes-offset, 32<<10))
	if _, err := source.ReadAt(data, offset); err != nil {
		return "", err
	}
	for {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		if offset+int64(len(data)) < ref.Bytes {
			for i := 0; i < utf8.UTFMax-1 && len(data) > 0 && !utf8.Valid(data); i++ {
				data = data[:len(data)-1]
			}
		}
		if !utf8.Valid(data) || len(data) == 0 && offset != ref.Bytes {
			return "", errors.New("expected UTF-8 resource text at a character boundary")
		}
		next := offset + int64(len(data))
		page := map[string]any{"hash": ref.Hash, "bytes": ref.Bytes, "offset": offset, "content": string(data), "complete": next == ref.Bytes}
		if next < ref.Bytes {
			page["nextOffset"] = next
		}
		result, err := marshalResult(page)
		if err != nil || !exceedsToolBudget(result) {
			return result, err
		}
		data = data[:len(data)/2]
	}
}
