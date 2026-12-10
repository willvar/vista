//go:build darwin || windows

package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"runtime"
	"testing"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
	"vista/internal/instance"
)

const captionOriginProbe = "VISTA_TEST_CAPTION_ORIGIN_CHILD"

func TestNativeDesktopCaptionOriginHop(t *testing.T) {
	if os.Getenv("VISTA_TEST_DESKTOP") == "" {
		t.Skip("requires the native desktop test session")
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	root := nativeWebViewTestHome(t)
	ctx, cancel := context.WithTimeout(t.Context(), 24*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe)
	cmd.Env = append(os.Environ(), captionOriginProbe+"=1", "HOME="+root, "APPDATA="+root)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("native caption handoff: %v: %s", err, out)
	}
}

func checkDesktopCaptionOriginHop() error {
	type proof struct{ page, caption string }
	seen := make(chan proof, 4)
	property := "_vistaMacCaption"
	if runtime.GOOS == "windows" {
		property = "_vistaWindowsCaption"
	}
	serve := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/caption-proof" {
			select {
			case seen <- proof{"http://" + r.Host, r.URL.Query().Get("origin")}:
			default:
			}
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		fmt.Fprintf(w, `<!doctype html><script>
			let sent = false;
			function report() {
				const value = window[%q];
				if (sent || !value) return;
				sent = true;
				fetch('/caption-proof?origin=' + encodeURIComponent(value.origin));
			}
			window.addEventListener('vista:desktop-caption-ready', report);
			report();
		</script>`, property)
	})
	first, next := httptest.NewServer(serve), httptest.NewServer(serve)
	defer first.Close()
	defer next.Close()
	dir, err := instance.Dir()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	if err := instance.Write(dir, instance.Info{Address: first.URL, PID: os.Getpid()}); err != nil {
		return err
	}
	base, _ := url.Parse(first.URL)
	d := &desktop{base: base, dir: dir, flags: map[string]any{}}
	options := application.Options{Name: "Vista caption address test", Flags: d.flags}
	if err := d.platformOptions(&options); err != nil {
		return err
	}
	d.app = application.New(options)
	d.home = d.open(first.URL)
	done := make(chan error, 1)
	d.app.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(*application.ApplicationEvent) {
		go func() {
			defer d.app.Quit()
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			expect := func(origin string) error {
				select {
				case got := <-seen:
					if got.page != origin || got.caption != origin {
						return fmt.Errorf("caption proof: page %q, caption %q, want %q", got.page, got.caption, origin)
					}
					return nil
				case <-ctx.Done():
					return fmt.Errorf("no caption on %s: %w", origin, ctx.Err())
				}
			}
			if err := expect(first.URL); err != nil {
				done <- err
				return
			}
			// Match the registry handoff used by Reset; only this replacement
			// origin is trusted by the current native window.
			if err := instance.Write(dir, instance.Info{Address: next.URL, PID: os.Getpid()}); err != nil {
				done <- err
				return
			}
			d.home.ExecHostJS(fmt.Sprintf("window.location.replace(%q)", next.URL+"/"))
			if err := expect(next.URL); err != nil {
				done <- err
				return
			}
			d.home.ExecHostJS("window.location.reload()")
			done <- expect(next.URL)
		}()
	})
	if err := d.app.Run(); err != nil {
		return err
	}
	if d.err != nil {
		return d.err
	}
	select {
	case err := <-done:
		return err
	default:
		return errors.New("native window closed before caption handoff completed")
	}
}
