package server

import (
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"strings"

	"vista/web"
)

const (
	replyFramePath        = "/assets/html-reply/"
	replyFrameStatic      = "static"
	replyFrameInteractive = "interactive"
)

// Browsers only need the inline viewer. Native windows already connect to a
// numeric local HTTP address; scope the hosted preview to that origin and not
// to arbitrary frame navigations. Never reflect arbitrary Host text in CSP.
func replyFrameOrigin(r *http.Request) string {
	address, err := netip.ParseAddrPort(r.Host)
	if err != nil || address.Addr().Zone() != "" || address.Port() == 0 || r.TLS != nil {
		return ""
	}
	return "http://" + address.String()
}

// desktopReplyFrame serves only Vista's fixed viewer. Model HTML stays in the
// WebView and is passed to its opaque frame after the viewer acknowledges it.
func desktopReplyFrame(w http.ResponseWriter, r *http.Request) {
	frame := web.StaticReplyFrame
	switch r.PathValue("mode") {
	case replyFrameStatic:
	case replyFrameInteractive:
		frame = web.InteractiveReplyFrame
	default:
		http.NotFound(w, r)
		return
	}

	w.Header().Set("Cache-Control", "no-store")
	origin := replyFrameOrigin(r)
	resources, ok := strings.CutPrefix(r.URL.RawQuery, "resources=")
	path, err := url.QueryUnescape(resources)
	if origin == "" || !ok || err != nil || !replyResourcePath(path) {
		http.Error(w, "invalid reply preview scope", http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; "+frame.Scripts+
		"; style-src 'unsafe-inline'; img-src data: "+origin+path+
		"; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-scripts")
	if r.Method != http.MethodHead {
		_, _ = io.WriteString(w, frame.Document)
	}
}

func replyResourcePath(path string) bool {
	if scoped, ok := strings.CutPrefix(path, workspacePrefix); ok {
		workspace, suffix, _ := strings.Cut(scoped, "/")
		if !validWorkspaceID(workspace) {
			return false
		}
		path = "/" + suffix
	}
	id, ok := strings.CutPrefix(path, "/api/sessions/")
	if !ok {
		return false
	}
	id, ok = strings.CutSuffix(id, "/resources/")
	return ok && validWorkspaceID(id)
}
