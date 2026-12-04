package main

import (
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDesktopImageDownload(t *testing.T) {
	base, _ := url.Parse("http://127.0.0.1:5187")
	const token = "local-token"
	const image = "/api/sessions/abc/messages/123/images/0"
	for _, tc := range []struct {
		origin, key, path string
		valid             bool
	}{
		{base.String(), token, image, true},
		{base.String(), token, "/profiles/12345678-1234-1234-1234-1234567890ab" + image, true},
		{base.String(), token, "/workspaces/12345678-1234-1234-1234-1234567890ab" + image, true},
		{base.String(), token, "/api/sessions/abc/resources/" + strings.Repeat("a", 64), true},
		{base.String(), token, "/api/status", false},
		{base.String(), token, "//other.example/image", false},
		{base.String(), token, "/api/sessions/../messages/123/images/0", false},
		{base.String(), "wrong", image, false},
		{"http://127.0.0.1:5188", token, image, false},
	} {
		command, _ := url.Parse(tc.origin + imageDownloadPath + tc.key + "?path=" + url.QueryEscape(tc.path))
		got, ok := desktopDownloadSource(base, command, token)
		if ok != tc.valid || ok && (got.Path != tc.path || got.Host != base.Host || got.RawQuery != "") {
			t.Fatalf("%+v: %v / %v", tc, got, ok)
		}
	}
	dest := filepath.Join(t.TempDir(), "picture.png")
	if err := saveImageFile(dest, []byte("original image bytes")); err != nil {
		t.Fatal(err)
	}
	if body, err := os.ReadFile(dest); err != nil || string(body) != "original image bytes" {
		t.Fatalf("save: %q %v", body, err)
	}
}
