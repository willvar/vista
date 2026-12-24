package server

import (
	"bytes"
	"crypto/sha256"
	"embed"
	"fmt"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strconv"
	"time"
)

// This is also a complete static site: index.html and its hashed assets.
//
//go:embed assets
var webAssets embed.FS

func (a *App) serveFrontendFile(w http.ResponseWriter, r *http.Request, name string, immutable bool) {
	w.Header().Set("Cache-Control", "no-store")
	if !fs.ValidPath(name) {
		http.NotFound(w, r)
		return
	}
	file := "assets/" + name
	info, err := fs.Stat(webAssets, file)
	if err != nil || info.IsDir() {
		http.NotFound(w, r)
		return
	}
	if contentType := mime.TypeByExtension(path.Ext(name)); contentType != "" {
		w.Header().Set("Content-Type", contentType)
	}
	if immutable {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		w.Header().Set("Cache-Control", "no-cache")
	}
	data, err := webAssets.ReadFile(file)
	if err != nil {
		http.Error(w, "asset unavailable", http.StatusInternalServerError)
		return
	}
	if name == "index.html" {
		if a.appHost != "" {
			// Describe the server hosting the page before the native bridge runs.
			data = bytes.Replace(data, []byte(`data-vista-host="service"`), []byte(`data-vista-host="`+a.appHost+`"`), 1)
		} else if origin := replyFrameOrigin(r); origin != "" {
			policy := origin + replyFramePath
			data = bytes.Replace(data, []byte(`content="frame-src 'none'"`), []byte(`content="frame-src `+policy+replyFrameStatic+` `+policy+replyFrameInteractive+`"`), 1)
		}
	}
	w.Header().Set("ETag", fmt.Sprintf(`"%x"`, sha256.Sum256(data)))
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(data))
}
