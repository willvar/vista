package server

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"net"
	"net/http"
)

func appContentPolicy() string {
	// Ajv compiles dynamic forms at runtime. Trust only local scripts and the
	// hashed theme bootstrap from the embedded index, not arbitrary inline JS.
	scripts := "script-src 'self' 'unsafe-eval'"
	if page, err := webAssets.ReadFile("assets/index.html"); err == nil {
		if _, rest, ok := bytes.Cut(page, []byte("<script>")); ok {
			if bootstrap, _, ok := bytes.Cut(rest, []byte("</script>")); ok {
				digest := sha256.Sum256(bootstrap)
				scripts += " 'sha256-" + base64.StdEncoding.EncodeToString(digest[:]) + "'"
			}
		}
	}
	return "default-src 'self'; " + scripts + "; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob: data:; worker-src 'self' blob:; frame-src 'none'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'"
}

func localAppAddress(listener net.Listener) (string, bool) {
	if listener != nil {
		if address, ok := listener.Addr().(*net.TCPAddr); ok && address.IP.Equal(net.IPv4(127, 0, 0, 1)) && address.Port > 0 {
			return address.String(), true
		}
	}
	return "", false
}

// The loopback interface is not an authentication boundary. Only the native
// WebView gets the session cookie, and foreign origins cannot use it.
func protectAppLoopback(address string, token func() string, next http.Handler) http.Handler {
	origin := "http://" + address
	policy := appContentPolicy()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		secret := token()
		cookie, err := r.Cookie("vista_app")
		requestOrigin, site := r.Header.Get("Origin"), r.Header.Get("Sec-Fetch-Site")
		w.Header().Set("Referrer-Policy", "no-referrer")
		if secret == "" || err != nil || subtle.ConstantTimeCompare([]byte(cookie.Value), []byte(secret)) != 1 || r.Host != address ||
			(requestOrigin != "" && requestOrigin != origin) || (site != "" && site != "none" && site != "same-origin") {
			w.Header().Set("Cache-Control", "no-store")
			http.Error(w, "Vista is available only in its local app", http.StatusForbidden)
			return
		}
		// Cookie scope ignores ports. Restrict page resources to the app origin.
		w.Header().Set("Content-Security-Policy", policy)
		next.ServeHTTP(w, r)
	})
}
