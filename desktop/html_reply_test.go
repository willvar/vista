package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
	"vista/internal/instance"
)

const nativeReplyChild = "VISTA_TEST_HTML_REPLY_CHILD"

func TestNativeDesktopHTMLReplies(t *testing.T) {
	binary := os.Getenv("VISTA_TEST_DESKTOP")
	if binary == "" {
		t.Skip("requires the native desktop test session and packaged server")
	}
	root := nativeWebViewTestHome(t)
	t.Setenv("HOME", root)
	t.Setenv("XDG_CONFIG_HOME", root)
	t.Setenv("APPDATA", root)
	t.Setenv("VISTA_HOST", "127.0.0.1")
	t.Setenv("VISTA_NO_BROWSER", "1")
	if runtime.GOOS == "linux" {
		t.Setenv("GDK_BACKEND", "wayland")
	}
	config, err := os.UserConfigDir()
	if err != nil {
		t.Fatal(err)
	}
	config = filepath.Join(config, "vista")
	if err := os.MkdirAll(config, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(config, "model-catalog-status.json"), []byte(`{"nextCheckAt":"2099-01-01T00:00:00Z"}`), 0600); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := "http://" + listener.Addr().String()
	t.Setenv("VISTA_PORT", instance.Port(address))
	listener.Close()
	invoke := func(arg string) ([]byte, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()
		return exec.CommandContext(ctx, binary, arg).CombinedOutput()
	}
	out, err := invoke("start")
	if err == nil {
		t.Cleanup(func() {
			if out, err := invoke("stop"); err != nil {
				t.Errorf("stop isolated server: %v: %s", err, out)
			}
		})
	}
	if err != nil || strings.TrimRight(strings.TrimSpace(string(out)), "/") != address {
		t.Fatalf("start isolated server at %s: %v: %s", address, err, out)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 22*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe)
	cmd.Env = append(os.Environ(), nativeReplyChild+"="+address)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("native HTML reply viewers: %v: %s", err, out)
	}
}

// Run inside the native test subprocess to keep Wails on the main OS thread.
// The fixture forwards only the packaged server's viewer documents; it does
// not need any model requests, live accounts, or changes to browser policies.
func checkNativeDesktopHTMLReplies(address string) error {
	proof := make(chan string, 1)
	viewerError := make(chan error, 1)
	local := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = io.WriteString(w, desktopReplyTestPage)
		case "/proof":
			select {
			case proof <- r.URL.Query().Get("value"):
			default:
			}
			w.WriteHeader(http.StatusNoContent)
		case "/assets/html-reply/static", "/assets/html-reply/interactive":
			response, err := serviceHTTP.Get(address + r.URL.RequestURI())
			if err != nil {
				select {
				case viewerError <- err:
				default:
				}
				http.Error(w, "unavailable viewer", http.StatusBadGateway)
				return
			}
			defer response.Body.Close()
			for _, key := range []string{"Content-Type", "Content-Security-Policy", "Referrer-Policy"} {
				w.Header().Set(key, response.Header.Get(key))
			}
			w.WriteHeader(response.StatusCode)
			_, _ = io.Copy(w, response.Body)
		default:
			http.NotFound(w, r)
		}
	}))
	defer local.Close()
	base, err := url.Parse(local.URL)
	if err != nil {
		return err
	}
	d := &desktop{base: base, flags: map[string]any{}}
	options := application.Options{Name: "Vista native HTML reply test", Flags: d.flags}
	if err := d.platformOptions(&options); err != nil {
		return err
	}
	d.app = application.New(options)
	d.home = d.open(base.String())
	done := make(chan error, 1)
	d.app.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(*application.ApplicationEvent) {
		go func() {
			defer d.app.Quit()
			select {
			case value := <-proof:
				if value != "true,true,true,true" {
					done <- fmt.Errorf("rendering, isolation, and controls: got %q", value)
					return
				}
				done <- nil
			case err := <-viewerError:
				done <- err
			case <-time.After(14 * time.Second):
				done <- errors.New("native window did not render both sandboxed replies")
			}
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
		return errors.New("native window closed before HTML reply verification")
	}
}

const desktopReplyTestPage = `<!doctype html><meta charset="utf-8"><script>
  addEventListener('DOMContentLoaded', () => {
    const resources = '/api/sessions/22222222-2222-4222-8222-222222222222/resources/';
    async function viewer(mode, render) {
      const frame = document.createElement('iframe');
      frame.sandbox = 'allow-scripts';
      frame.src = '/assets/html-reply/' + mode + '?resources=' + encodeURIComponent(resources);
      const load = new Promise(resolve => frame.addEventListener('load', resolve, {once:true}));
      document.body.append(frame);
      await load;
      const channel = new MessageChannel();
      const proof = new Promise(resolve => {
        channel.port1.onmessage = event => render(event.data, channel.port1, frame, resolve);
      });
      frame.contentWindow.postMessage(mode === 'static' ? 'vista-reply-connect' : 'vista-interactive-connect', '*', [channel.port2]);
      return proof;
    }
    Promise.all([
      viewer('static', (event, port, frame, resolve) => {
        if (event.kind === 'ready') port.postMessage({kind:'view', revision:1, appearance:'light', language:'en',
          html:'<svg width="100" height="190" role="img" aria-label="Sample"><rect width="50" height="50" /></svg>' +
            '<script>document.querySelector("svg").setAttribute("height","10");</'+'script>'});
        if (event.kind === 'height' && event.height >= 190) {
          port.close(); resolve([true, frame.contentDocument === null]);
        }
      }),
      viewer('interactive', (event, port, frame, resolve) => {
        if (event.kind !== 'ready') return;
        function confirm(e) {
          if (e.source !== frame.contentWindow || e.origin !== 'null' || e.data?.kind !== 'fixture-proof') return;
          removeEventListener('message', confirm);
          resolve([e.data.value === '1', frame.contentDocument === null && e.data.noBridge]);
        }
        addEventListener('message', confirm);
        port.postMessage({kind:'initialize', proof:'', language:'en', appearance:'light',
          markup:'<button id="control">0</button><script>' +
          'const b=document.querySelector("button");b.onclick=()=>b.textContent="1";b.click();' +
          'const noBridge=!window.webkit?.messageHandlers?.external && !window._wails?.flags;' +
          'parent.postMessage({kind:"fixture-proof",value:b.textContent,noBridge},new URL(location.href).origin);</'+'script>'});
        port.close();
      }),
    ]).then(result => fetch('/proof?value=' + encodeURIComponent(result.flat().join(','))));
  });
</script>`
