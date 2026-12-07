package server

import (
	"bufio"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestAppLoopbackAuthenticatesBeforeCORS(t *testing.T) {
	const host = "127.0.0.1:43567"
	const token = "synthetic-app-test-token"
	for _, tc := range []struct {
		name, host, origin, site, cookie string
		status                           int
	}{
		{"navigation", host, "", "none", token, 204},
		{"same origin", host, "http://" + host, "same-origin", token, 204},
		{"missing cookie", host, "", "", "", 403},
		{"wrong cookie", host, "", "", "wrong", 403},
		{"foreign origin", host, "https://example.invalid", "", token, 403},
		{"same host other port", host, "", "same-site", token, 403},
		{"wrong host", "localhost:43567", "", "", token, 403},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, "http://"+tc.host+"/api/status", nil)
			r.Header.Set("Origin", tc.origin)
			r.Header.Set("Sec-Fetch-Site", tc.site)
			if tc.cookie != "" {
				r.AddCookie(&http.Cookie{Name: "vista_app", Value: tc.cookie})
			}
			w := httptest.NewRecorder()
			handler := protectAppLoopback(host, func() string { return token }, cors(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusNoContent)
			})))
			handler.ServeHTTP(w, r)
			if w.Code != tc.status {
				t.Fatalf("status %d, want %d", w.Code, tc.status)
			}
			if tc.status == http.StatusForbidden && w.Header().Get("Access-Control-Allow-Origin") != "" {
				t.Fatal("denied request entered the normal CORS handler")
			}
		})
	}
}

func TestLocalAppResumesWithFreshTransportOnTheSameOrigin(t *testing.T) {
	socket, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	l := newAppListener(socket)
	address, oldToken := l.Addr().String(), l.Token()
	s := &http.Server{Handler: protectAppLoopback(address, l.Token, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/events" {
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, "data: ready\n\n")
			w.(http.Flusher).Flush()
			<-r.Context().Done()
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))}
	done := make(chan error, 1)
	go func() { done <- s.Serve(&runtimeListener{listener: l}) }()
	t.Cleanup(func() {
		_ = s.Close()
		_ = l.Close()
	})
	transport := &http.Transport{}
	t.Cleanup(transport.CloseIdleConnections)
	client := &http.Client{Transport: transport, Timeout: 2 * time.Second}
	get := func(path, token string) *http.Response {
		t.Helper()
		r, err := http.NewRequest(http.MethodGet, "http://"+address+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		r.AddCookie(&http.Cookie{Name: "vista_app", Value: token})
		response, err := client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = response.Body.Close() })
		return response
	}
	stream := get("/api/events", oldToken)
	reader := bufio.NewReader(stream.Body)
	if line, err := reader.ReadString('\n'); err != nil || line != "data: ready\n" {
		t.Fatalf("old stream not established: %q %v", line, err)
	}
	if _, err := reader.ReadString('\n'); err != nil {
		t.Fatal(err)
	}
	l.Pause()
	if c, err := net.DialTimeout("tcp4", address, 300*time.Millisecond); err == nil {
		_ = c.Close()
		t.Fatal("backgrounded listener still accepts connections")
	}
	if _, err := reader.ReadByte(); err == nil {
		t.Fatal("old stream survived suspension")
	}
	if l.Token() != "" {
		t.Fatal("backgrounded app still has a valid cookie")
	}
	occupied, err := net.Listen("tcp4", address)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = occupied.Close() })
	if err := l.Resume(); err == nil || l.Addr().String() != address || l.Token() != "" {
		t.Fatal("an occupied port must not change the origin or issue a cookie")
	}
	if err := occupied.Close(); err != nil {
		t.Fatal(err)
	}
	if err := l.Resume(); err != nil {
		t.Fatal(err)
	}
	if token := l.Token(); l.Addr().String() != address || token == "" || token == oldToken {
		t.Fatal("resume did not restore the same origin with a fresh cookie")
	}
	if status := get("/api/status", oldToken).StatusCode; status != http.StatusForbidden {
		t.Fatalf("old cookie: got HTTP %d", status)
	}
	if status := get("/api/status", l.Token()).StatusCode; status != http.StatusNoContent {
		t.Fatalf("new cookie: got HTTP %d", status)
	}
	select {
	case err := <-done:
		t.Fatalf("releasing sockets stopped the server: %v", err)
	default:
	}
}
