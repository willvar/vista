package server

import (
	"crypto/sha256"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestDesktopReplyFramePolicy(t *testing.T) {
	const origin = "http://127.0.0.1:5186"
	const resources = "/workspaces/11111111-1111-4111-8111-111111111111/api/sessions/22222222-2222-4222-8222-222222222222/resources/"
	for _, mode := range []string{"static", "interactive"} {
		t.Run(mode, func(t *testing.T) {
			path := "/assets/html-reply/" + mode + "?resources=" + url.QueryEscape(resources)
			response := frontendRequest(t, http.MethodGet, path, nil)
			policy := response.Header().Get("Content-Security-Policy")
			if response.Code != http.StatusOK || response.Header().Get("Cache-Control") != "no-store" || response.Header().Get("Referrer-Policy") != "no-referrer" {
				t.Fatalf("unexpected reply shell response: %d %v", response.Code, response.Header())
			}
			for _, rule := range []string{"default-src 'none'", "img-src data: " + origin + resources, "connect-src 'none'", "frame-src 'none'", "frame-ancestors 'self'", "form-action 'none'", "base-uri 'none'", "sandbox allow-scripts"} {
				if !strings.Contains(policy, rule) {
					t.Fatalf("reply shell policy is missing %q: %s", rule, policy)
				}
			}
			if strings.Contains(policy, "allow-same-origin") || strings.Contains(policy, "allow-popups") {
				t.Fatalf("the viewer must stay opaque and unable to open popups: %s", policy)
			}
			_, script, start := strings.Cut(response.Body.String(), "<script>")
			script, _, end := strings.Cut(script, "</script>")
			if !start || !end || strings.Contains(response.Body.String(), resources) || !strings.Contains(response.Body.String(), `<main id="vista-reply-content"></main>`) {
				t.Fatal("hosted reply viewer includes unexpected content or no bridge")
			}
			if mode == "static" {
				digest := sha256.Sum256([]byte(script))
				if !strings.Contains(policy, "script-src 'sha256-"+base64.StdEncoding.EncodeToString(digest[:])+"'; script-src-attr 'none'") {
					t.Fatalf("static frame is not pinned to its exact bridge: %s", policy)
				}
			} else if !strings.Contains(policy, "script-src 'unsafe-inline';") {
				t.Fatalf("interactive frame did not allow inline controls: %s", policy)
			}
			head := frontendRequest(t, http.MethodHead, path, nil)
			if head.Code != http.StatusOK || head.Body.Len() != 0 || head.Header().Get("Content-Security-Policy") != policy {
				t.Fatalf("invalid shell HEAD response: %d %v", head.Code, head.Header())
			}
		})
	}
	for _, input := range []string{"", "https://foreign.invalid/", "/api/sessions/", resources + " ", resources + ";connect-src *", resources + "../"} {
		response := frontendRequest(t, http.MethodGet, "/assets/html-reply/static?resources="+url.QueryEscape(input), nil)
		if response.Code != http.StatusBadRequest {
			t.Fatalf("accepted invalid resource scope %q: %d", input, response.Code)
		}
	}
	for _, query := range []string{"", "?resources=%2F&resources=" + url.QueryEscape(resources), "?resources=" + url.QueryEscape(resources) + "&html=hello"} {
		if code := frontendRequest(t, http.MethodGet, "/assets/html-reply/interactive"+query, nil).Code; code != http.StatusBadRequest {
			t.Fatalf("accepted unexpected query %q: %d", query, code)
		}
	}
	if code := frontendRequest(t, http.MethodGet, "/assets/html-reply/unlisted?resources="+url.QueryEscape(resources), nil).Code; code != http.StatusNotFound {
		t.Fatalf("unexpected preview mode returned %d", code)
	}
}

func TestDesktopReplyFrameIndexAllowsOnlyTheHostedViewers(t *testing.T) {
	index := frontendRequest(t, http.MethodGet, "/", nil)
	const allow = `content="frame-src http://127.0.0.1:5186/assets/html-reply/static http://127.0.0.1:5186/assets/html-reply/interactive"`
	if index.Code != http.StatusOK || !strings.Contains(index.Body.String(), allow) {
		t.Fatalf("the localhost index does not allow the two fixed viewers: %d", index.Code)
	}
	for _, entry := range []struct{ address, host string }{
		{"https://vista.example", ""},
		{"http://vista.example:5186", ""},
		{"http://127.0.0.1:5186", "android-app"},
		{"http://127.0.0.1:5186", "ios-app"},
	} {
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodGet, entry.address+"/", nil)
		(&App{appHost: entry.host}).handler().ServeHTTP(w, r)
		if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `content="frame-src 'none'"`) {
			t.Fatalf("unexpected frame policy for %s (%q): %d", entry.address, entry.host, w.Code)
		}
	}
}
