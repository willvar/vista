package server

import (
	"context"
	"errors"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"vista/internal/resources"
	"vista/internal/store"
	"vista/internal/workerproto"
)

func (a *App) uploadResource(w http.ResponseWriter, r *http.Request, sessionID string) {
	attachment := r.URL.Query().Get("attachment") == "1"
	name := r.URL.Query().Get("name")
	if len(name) > 1024 || strings.ContainsAny(name, "\r\n\x00") || !attachment && !resources.ValidImageType(r.Header.Get("Content-Type")) {
		http.Error(w, "upload requires an image content type and a name of at most 1024 bytes", http.StatusBadRequest)
		return
	}
	item, err := a.store.Get(r.Context(), sessionID)
	if err != nil || !item.Open {
		http.Error(w, "open conversation required", http.StatusConflict)
		return
	}
	if err = a.admitHeavy(); err != nil {
		http.Error(w, err.Error(), http.StatusServiceUnavailable)
		return
	}
	a.mu.Lock()
	worker := a.workers[sessionID]
	ready := workerCanReceive(worker)
	a.mu.Unlock()
	if !ready {
		http.Error(w, "Worker is unavailable", 503)
		return
	}
	id, done, ok := a.reserveRawUpload(w, r, attachment)
	if !ok {
		return
	}
	defer done()
	var file *os.File
	if r.ContentLength < 0 {
		// reserveRawUpload has already staged the entire unknown-length body.
		file = r.Body.(*os.File)
	} else {
		dir := filepath.Join(a.dir, "inputs")
		if err = os.MkdirAll(dir, 0700); err != nil {
			http.Error(w, "could not stage upload", 500)
			return
		}
		file, err = os.CreateTemp(dir, "image-*")
		if err != nil {
			http.Error(w, "could not stage upload", 500)
			return
		}
		defer os.Remove(file.Name())
		defer file.Close()
		if _, err = io.Copy(file, r.Body); err != nil {
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				http.Error(w, "upload exceeds its input limit", http.StatusRequestEntityTooLarge)
			} else if capacityError(err) {
				a.storagePressure(r.Context(), err)
				writeStorageError(w, err)
			} else {
				http.Error(w, "could not stage upload", http.StatusInternalServerError)
			}
			return
		}
	}
	if err = file.Close(); err != nil {
		http.Error(w, "could not save upload", 500)
		return
	}
	ctx := r.Context()
	if !attachment {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, time.Minute)
		defer cancel()
	}
	result, err := worker.rpc(ctx, workerproto.Command{Action: "import_resource", SessionID: sessionID, ResourcePath: file.Name(), ResourceReservation: id, ResourceName: name, ResourceReferenceOnly: attachment, ResourceType: r.Header.Get("Content-Type")})
	if err != nil {
		// IPC returns bounded diagnostic strings, never a browser-visible path.
		if err.Error() == resources.ErrQuotaExceeded.Error() || err.Error() == resources.ErrPoolFull.Error() {
			writeStorageError(w, resources.ErrQuotaExceeded)
			return
		}
		http.Error(w, "could not import attachment", 400)
		return
	}
	jsonOut(w, result.Resource)
}

// Resource responses use bounded hashing/copying. Holding the library lock
// protects files from manual cleanup while a response is in progress.
func (a *App) serveResource(w http.ResponseWriter, r *http.Request, ref resources.Ref) {
	query := r.URL.Query()
	if query.Get("metadata") == "1" {
		// The route already checked ownership. Choose a preview without
		// opening or hashing the original solely to read metadata.
		w.Header().Set("Cache-Control", "no-store")
		jsonOut(w, ref)
		return
	}
	library := resources.Library{StateDir: a.dir}
	unlock, err := library.Lock(r.Context())
	if err != nil {
		http.Error(w, "resource unavailable", 404)
		return
	}
	defer unlock()
	file, err := library.Open(r.Context(), ref)
	if err != nil {
		http.Error(w, "resource unavailable", 404)
		return
	}
	defer file.Close()
	if query.Get("download") == "1" ||
		!resources.ValidImageType(ref.MediaType) && ref.MediaType != "video/mp4" && ref.MediaType != "video/webm" {
		w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": ref.Name}))
	}
	w.Header().Set("Content-Type", ref.MediaType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, ref.Name, time.Time{}, file)
}

func (c *workerResultConsumer) importResource(result workerproto.Result) error {
	if result.Resource == nil || result.ResourceStorage == nil || result.AckID == "" {
		return store.ErrNotFound
	}
	var source *workerproto.Result
	if result.RPCID == "" {
		source = &result
	}
	err := c.store.AttachResource(c.ctx, c.sessionID, *result.Resource, source, *result.ResourceStorage)
	if err == nil && c.changed != nil {
		c.changed("resource_changed")
	}
	ack := workerproto.Command{Action: "ack", RunID: result.RunID, AckID: result.AckID}
	if err != nil {
		ack.Error = err.Error()
	}
	return c.send(ack)
}
