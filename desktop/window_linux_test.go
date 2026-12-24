package main

import (
	"context"
	"debug/buildinfo"
	"debug/elf"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
	"unsafe"

	"github.com/ebitengine/purego"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
	"vista/web"
)

const windowRecoveryChild = "VISTA_TEST_WINDOW_RECOVERY_CHILD"

// Wails/GTK must run on the process's main OS thread, not a testing goroutine.
func nativeWebViewTestHome(t *testing.T) string { return t.TempDir() }

func TestMain(m *testing.M) {
	if address := os.Getenv(nativeReplyChild); address != "" {
		if err := checkNativeDesktopHTMLReplies(address); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	if os.Getenv(windowRecoveryChild) == "1" {
		if err := checkGTKWindowRecovery(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	os.Exit(m.Run())
}

func TestNativeLinuxWindowRecovery(t *testing.T) {
	testGTKWindowRecovery(t, "wayland", "WAYLAND_DISPLAY")
}

func TestNativeLinuxX11Titlebar(t *testing.T) {
	testGTKWindowRecovery(t, "x11", "DISPLAY")
}

func testGTKWindowRecovery(t *testing.T, backend, displayVar string) {
	t.Helper()
	if os.Getenv("VISTA_TEST_DESKTOP") == "" {
		t.Skip("requires the isolated native desktop check")
	}
	if xdisplay := os.Getenv("VISTA_TEST_X11_DISPLAY"); backend == "x11" && xdisplay != "" {
		t.Setenv("DISPLAY", xdisplay)
		t.Setenv("XAUTHORITY", os.Getenv("VISTA_TEST_X11_XAUTHORITY"))
	}
	if os.Getenv(displayVar) == "" {
		t.Fatalf("requires an isolated %s display (%s)", backend, displayVar)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", root)
	if err := os.WriteFile(filepath.Join(root, "user-dirs.dirs"), []byte("XDG_DOWNLOAD_DIR=\"$HOME\"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 28*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe)
	cmd.Env = append(os.Environ(), windowRecoveryChild+"=1", "HOME="+root, "GDK_BACKEND="+backend)
	if backend == "x11" {
		// The Vista caption is explicit, even when ordinary GTK windows use SSD.
		cmd.Env = append(cmd.Env, "GTK_CSD=0")
	}
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("GTK %s window: %v\n%s", backend, err, out)
	}
}

// The packaged executable must dispatch its CLI even if WebKitGTK cannot load.
func TestNativeLinuxDesktopNoCGO(t *testing.T) {
	binary := os.Getenv("VISTA_TEST_DESKTOP")
	if binary == "" {
		t.Skip("requires the isolated native desktop check")
	}
	info, err := buildinfo.ReadFile(binary)
	if err != nil {
		t.Fatal(err)
	}
	cgo := ""
	for _, setting := range info.Settings {
		if setting.Key == "CGO_ENABLED" {
			cgo = setting.Value
			break
		}
	}
	if cgo != "0" {
		t.Fatalf("desktop CGO_ENABLED=%q, want 0", cgo)
	}
	image, err := elf.Open(binary)
	if err != nil {
		t.Fatal(err)
	}
	libs, err := image.ImportedLibraries()
	image.Close()
	if err != nil {
		t.Fatal(err)
	}
	for _, lib := range libs {
		if strings.Contains(lib, "gtk") || strings.Contains(lib, "webkit") {
			t.Fatalf("desktop directly links a graphical library: %s", lib)
		}
	}
	root := t.TempDir()
	// Shadow the soname for this process only so the check is meaningful
	// even on a desktop test host where the real library is installed.
	if err := os.WriteFile(filepath.Join(root, "libwebkit2gtk-4.1.so.0"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, "status")
	cmd.Env = append(os.Environ(), "HOME="+root, "XDG_CONFIG_HOME="+root, "LD_LIBRARY_PATH="+root,
		"DISPLAY=", "WAYLAND_DISPLAY=", "WAYLAND_SOCKET=", "DBUS_SESSION_BUS_ADDRESS=")
	if out, err := cmd.CombinedOutput(); err != nil || strings.TrimSpace(string(out)) != "Vista is stopped" {
		t.Fatalf("no-WebKit CLI: %v, %s", err, out)
	}
}

// Use an actual GTK window but inject availability so that testing the loss
// of a panel does not require stopping the user's desktop environment.
func checkGTKWindowRecovery() error {
	flags := map[string]any{"vistaLoginToken": "native-test", "vistaLoginEnabled": false}
	// Keep the normal window inside the CI work area even with its GTK frame.
	d := &desktop{flags: flags, loginExecutable: "/tmp/vista-test", presentation: presentation{Width: 820, Height: 540}}
	options := application.Options{Name: "Vista window recovery test", Flags: flags}
	if err := d.platformOptions(&options); err != nil {
		return err
	}
	d.app = application.New(options)
	loaded := make(chan string, 1)
	loginFeedback := make(chan string, 1)
	local := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if nativeDownloadFixture(w, r) {
			return
		}
		if r.URL.Path == "/login-feedback" {
			select {
			case loginFeedback <- r.URL.RawQuery:
			default:
			}
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.URL.Path == "/ready" {
			select {
			case loaded <- r.URL.RawQuery:
			default:
			}
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, `<!doctype html><script>
let requested = false;
function update() {
  const flags = window._wails?.flags;
  if (!flags || flags.vistaLoginToken !== 'native-test' || !document.documentElement.hasAttribute('data-vista-quiet-titlebar')) return;
  const bridge = Boolean(window.webkit?.messageHandlers?.external);
  if (flags.vistaLoginEnabled === true) {
    fetch('/login-feedback?enabled=true&bridge='+bridge).then(()=>location.assign('/__vista_desktop_locale/zh-CN?appearance=dark'));
  } else if (!requested) {
    requested = true;
    fetch('/ready?bridge='+bridge+'&dark='+matchMedia('(prefers-color-scheme:dark)').matches).then(()=>location.assign('/__vista_desktop_login/native-test/enable'));
  }
}
window.addEventListener('wails:runtime-config-ready', update);
window.addEventListener('vista:quiet-titlebar-ready', update);
update();
</script>`)
	}))
	defer local.Close()
	intruded := make(chan struct{}, 1)
	foreign := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		select {
		case intruded <- struct{}{}:
		default:
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer foreign.Close()
	d.base, _ = url.Parse(local.URL)
	d.home = d.open(local.URL)
	done := make(chan error, 1)
	d.app.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(_ *application.ApplicationEvent) {
		go func() {
			err := verifyGTKWindowFrame(d.home, true)
			if err == nil {
				err = verifyGTKNavigation(d, loaded, loginFeedback, foreign.URL, intruded)
			}
			if err == nil {
				err = exerciseGTKWindow(d)
			}
			if err == nil {
				err = verifyGTKDownloads(d)
			}
			done <- err
			d.app.Quit()
		}()
	})
	if err := d.app.Run(); err != nil {
		return err
	}
	select {
	case err := <-done:
		return err
	default:
		return errors.New("native window checks did not finish")
	}
}

func verifyGTKNavigation(d *desktop, loaded, loginFeedback <-chan string, foreign string, intruded <-chan struct{}) error {
	select {
	case query := <-loaded:
		values, _ := url.ParseQuery(query)
		dark := false
		application.InvokeSync(func() { dark = d.app.Env.IsDarkMode() })
		if values.Get("bridge") != "false" || values.Get("dark") != strconv.FormatBool(dark) {
			return fmt.Errorf("unexpected WebView theme or native bridge state: %q, wanted dark=%t", query, dark)
		}
	case <-time.After(5 * time.Second):
		return errors.New("the protected Linux WebView did not load")
	}
	select {
	case query := <-loginFeedback:
		if query != "enabled=true&bridge=false" {
			return fmt.Errorf("unexpected login feedback: %s", query)
		}
		if enabled, err := loginEnabled(""); err != nil || !enabled {
			return fmt.Errorf("login entry not saved: %v", err)
		}
	case <-time.After(5 * time.Second):
		enabled, err := loginEnabled("")
		return fmt.Errorf("the protected Linux WebView did not receive saved login state (entry present=%t, error=%v)", enabled, err)
	}
	for end := time.Now().Add(3 * time.Second); ; time.Sleep(25 * time.Millisecond) {
		var label string
		application.InvokeSync(func() { label = d.labels().open })
		if label == "打开 Vista" {
			break
		}
		if time.Now().After(end) {
			return errors.New("native WebView did not deliver its locale")
		}
	}
	g, err := linuxGTK()
	if err != nil {
		return err
	}
	blocked := make(chan struct{}, 1)
	var ignore func(unsafe.Pointer)
	application.InvokeSync(func() {
		ignore = g.ignore
		// Observe the actual native WebKit decision before testing its effect.
		// The wrapper still calls the real C function on the GTK thread.
		g.ignore = func(decision unsafe.Pointer) {
			request := g.request(g.policyAction(decision))
			match := request != nil && g.uri(request) == foreign+"/"
			ignore(decision)
			if match {
				select {
				case blocked <- struct{}{}:
				default:
				}
			}
		}
		d.home.SetURL(foreign + "/")
	})
	defer application.InvokeSync(func() { g.ignore = ignore })
	select {
	case <-blocked:
		return nil
	case <-intruded:
		return errors.New("the Linux WebView reached a disallowed origin")
	case <-time.After(3 * time.Second):
		return errors.New("the navigation policy did not reject the foreign origin")
	}
}

// Check both GTK's client titlebar and the frame the X11 window manager adds.
// A visible Vista header alone would also pass with a second, server-side bar.
func verifyGTKWindowFrame(w application.Window, custom bool) error {
	lib, err := purego.Dlopen("libgtk-3.so.0", purego.RTLD_NOW|purego.RTLD_LOCAL)
	if err != nil {
		return err
	}
	defer purego.Dlclose(lib)
	var display, gdkWindow, titlebar, style func(unsafe.Pointer) unsafe.Pointer
	var typeName func(unsafe.Pointer) string
	var decorated, mapped func(unsafe.Pointer) int32
	var hasClass func(unsafe.Pointer, string) int32
	var getDecorations func(unsafe.Pointer, *uint32) int32
	var getFrame func(unsafe.Pointer, *[4]int32)
	var getOrigin func(unsafe.Pointer, *int32, *int32) int32
	var getGeometry func(unsafe.Pointer, *int32, *int32, *int32, *int32)
	for name, fn := range map[string]any{
		"gtk_widget_get_display": &display, "g_type_name_from_instance": &typeName,
		"gtk_widget_get_window": &gdkWindow, "gtk_widget_get_mapped": &mapped,
		"gtk_window_get_decorated": &decorated, "gtk_window_get_titlebar": &titlebar,
		"gtk_widget_get_style_context": &style, "gtk_style_context_has_class": &hasClass,
		"gdk_window_get_decorations": &getDecorations, "gdk_window_get_frame_extents": &getFrame,
		"gdk_window_get_origin": &getOrigin, "gdk_window_get_geometry": &getGeometry,
	} {
		purego.RegisterLibFunc(fn, lib, name)
	}
	backend := os.Getenv("GDK_BACKEND")
	want := map[string]string{"wayland": "GdkWaylandDisplay", "x11": "GdkX11Display"}[backend]
	for end := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		err := application.InvokeSyncWithResult(func() error {
			window := w.NativeWindow()
			if window == nil || mapped(window) == 0 {
				return errors.New("GTK window did not map")
			}
			bar := titlebar(window)
			hasCaption := bar != nil && hasClass(style(bar), "vista-titlebar") != 0
			if nativeType, hasDecorations := typeName(display(window)), decorated(window) != 0; nativeType != want || !hasDecorations || hasCaption != custom {
				return fmt.Errorf("GTK window: backend=%s decorated=%t Vista caption=%t; want %s, decorated, Vista caption=%t",
					nativeType, hasDecorations, hasCaption, want, custom)
			}
			if backend != "x11" {
				return nil
			}
			view := gdkWindow(window)
			var hints uint32
			noFrameHint := getDecorations(view, &hints) != 0 && hints == 0
			var frame, client [4]int32 // x, y, width, height, in root coordinates
			getOrigin(view, &client[0], &client[1])
			getGeometry(view, nil, nil, &client[2], &client[3])
			// KWin can omit _NET_FRAME_EXTENTS for CSD. GDK falls back to
			// reading the X server's actual frame via the window hierarchy.
			getFrame(view, &frame)
			if (custom && noFrameHint && frame == client) || (!custom && !noFrameHint && frame[1] < client[1]) {
				return nil
			}
			return fmt.Errorf("X11 Vista caption=%t: no-frame hint=%t, WM frame=%v, client=%v", custom, noFrameHint, frame, client)
		})
		if err == nil || time.Now().After(end) {
			return err
		}
	}
}

// Exercise GTK's actual caption buttons on both display backends.
func gtkTitlebarActions(d *desktop) (func(string) bool, func(), error) {
	lib, err := purego.Dlopen("libgtk-3.so.0", purego.RTLD_NOW|purego.RTLD_LOCAL)
	if err != nil {
		return nil, nil, err
	}
	release := func() { _ = purego.Dlclose(lib) }
	g, err := linuxGTK()
	if err != nil {
		release()
		return nil, nil, err
	}
	var titlebar, child, style func(unsafe.Pointer) unsafe.Pointer
	var height func(unsafe.Pointer) int32
	var allocation func(unsafe.Pointer, *[4]int32)
	var margin func(unsafe.Pointer, uint32, *[4]int16)
	var hasClass func(unsafe.Pointer, string) int32
	var hasInputWindow, focusOnClick, canFocus func(unsafe.Pointer) int32
	var overlayPassThrough func(unsafe.Pointer, unsafe.Pointer) int32
	var each func(unsafe.Pointer, uintptr, unsafe.Pointer)
	var click func(unsafe.Pointer)
	var imageType func() uintptr
	var imagePixbuf func(unsafe.Pointer) unsafe.Pointer
	var pixbufWidth, pixbufHeight func(unsafe.Pointer) int32
	for name, fn := range map[string]any{
		"gtk_window_get_titlebar": &titlebar, "gtk_widget_get_style_context": &style,
		"gtk_bin_get_child": &child, "gtk_style_context_get_margin": &margin,
		"gtk_widget_get_allocated_height": &height, "gtk_style_context_has_class": &hasClass,
		"gtk_container_forall": &each, "gtk_button_clicked": &click,
		"gtk_widget_get_allocation": &allocation,
		"gtk_widget_get_has_window": &hasInputWindow, "gtk_overlay_get_overlay_pass_through": &overlayPassThrough,
		"gtk_widget_get_focus_on_click": &focusOnClick, "gtk_widget_get_can_focus": &canFocus,
		"gtk_image_get_type": &imageType, "gtk_image_get_pixbuf": &imagePixbuf,
		"gdk_pixbuf_get_width": &pixbufWidth, "gdk_pixbuf_get_height": &pixbufHeight,
	} {
		purego.RegisterLibFunc(fn, lib, name)
	}
	var bar unsafe.Pointer
	var barHeight int32
	var headerMargin [4]int16 // GtkBorder: left, right, top, bottom
	var dark bool
	application.InvokeSync(func() {
		bar = titlebar(d.home.NativeWindow())
		if bar != nil && hasClass(style(bar), "vista-titlebar") != 0 {
			barHeight = height(bar)
			dark = hasClass(style(bar), "vista-dark") != 0
			if header := child(bar); header != nil {
				margin(style(header), g.titlebar.styleState(style(header)), &headerMargin)
			}
		}
	})
	tokens, err := web.WindowCaptionStyle()
	if err != nil {
		release()
		return nil, nil, err
	}
	// GTK's solid CSD theme can overlap the header with its own outer border.
	wantHeight := int32(tokens.Button+2*tokens.PaddingBlock+1) + int32(headerMargin[2]) + int32(headerMargin[3])
	if barHeight != wantHeight || !dark {
		release()
		return nil, nil, fmt.Errorf("expected a %dpx Modal-height titlebar with the WebView's dark appearance, got height=%d dark=%t", wantHeight, barHeight, dark)
	}
	if err := verifyGTKTitlebarScrims(d, lib, bar); err != nil {
		release()
		return nil, nil, err
	}
	if err := verifyGTKTitlebarMotion(d, lib, g.titlebar); err != nil {
		release()
		return nil, nil, err
	}
	var buttons map[string]unsafe.Pointer
	var mark [2]int32
	var scrim unsafe.Pointer
	var visit uintptr
	visit = purego.NewCallback(func(widget, _ unsafe.Pointer) {
		ctx := style(widget)
		if hasClass(ctx, "vista-titlebar-scrim") != 0 {
			scrim = widget
		} else if hasClass(ctx, "vista-caption") != 0 {
			buttons[g.titlebar.widgetName(widget)] = widget
		} else if g.isA(widget, imageType()) != 0 {
			if pixbuf := imagePixbuf(widget); pixbuf != nil {
				mark = [2]int32{pixbufWidth(pixbuf), pixbufHeight(pixbuf)}
			}
		} else if g.isA(widget, g.containerType()) != 0 {
			each(widget, visit, nil)
		}
	})
	var clickThrough bool
	var unexpectedFocus string
	application.InvokeSync(func() {
		buttons = make(map[string]unsafe.Pointer)
		each(bar, visit, nil)
		clickThrough = scrim != nil && hasInputWindow(scrim) == 0 && overlayPassThrough(bar, scrim) != 0
		for name, button := range buttons {
			if focusOnClick(button) != 0 || canFocus(button) == 0 {
				unexpectedFocus = name
				break
			}
		}
	})
	if unexpectedFocus != "" {
		release()
		return nil, nil, fmt.Errorf("caption %s must support keyboard focus without grabbing focus on pointer clicks", unexpectedFocus)
	}
	if !clickThrough {
		release()
		return nil, nil, errors.New("the titlebar scrim must be windowless and pass pointer input to the controls below")
	}
	if mark != [2]int32{18, 15} {
		release()
		return nil, nil, fmt.Errorf("expected a tight, proportional Vista mark with longest edge 18, got %v", mark)
	}
	press := func(name string) (found bool) {
		application.InvokeSync(func() {
			buttons = make(map[string]unsafe.Pointer)
			each(bar, visit, nil)
			if len(buttons) != 3 || buttons[name] == nil {
				return
			}
			var previous [4]int32
			for i, key := range []string{"minimize", "maximize", "close"} {
				var box [4]int32
				if buttons[key] == nil {
					return
				}
				allocation(buttons[key], &box)
				if box[2] != 32 || box[3] != 32 || i > 0 && (box[0]-previous[0] != 36 || box[1] != previous[1]) {
					return
				}
				previous = box
			}
			found = true
			click(buttons[name])
		})
		return
	}
	return press, release, nil
}

// Sample the real GTK titlebar, including its child layers, after WebKit's
// protected presentation navigation. A class assertion alone cannot prove dimming.
func verifyGTKTitlebarScrims(d *desktop, lib uintptr, bar unsafe.Pointer) error {
	var surface func(int32, int32, int32) unsafe.Pointer
	var context func(unsafe.Pointer) unsafe.Pointer
	var draw func(unsafe.Pointer, unsafe.Pointer)
	var translate func(unsafe.Pointer, float64, float64)
	var flush, destroy, destroySurface func(unsafe.Pointer)
	var data func(unsafe.Pointer) *uint32
	for name, fn := range map[string]any{
		"cairo_image_surface_create": &surface, "cairo_create": &context,
		"gtk_widget_draw": &draw, "cairo_translate": &translate,
		"cairo_surface_flush": &flush, "cairo_destroy": &destroy,
		"cairo_surface_destroy": &destroySurface, "cairo_image_surface_get_data": &data,
	} {
		purego.RegisterLibFunc(fn, lib, name)
	}
	g, err := linuxGTK()
	if err != nil {
		return err
	}
	sample := func() (pixel uint32) {
		application.InvokeSync(func() {
			s := surface(0, 1, 1) // CAIRO_FORMAT_ARGB32
			defer destroySurface(s)
			cr := context(s)
			defer destroy(cr)
			translate(cr, -float64(g.titlebar.width(bar)/2), -float64(g.titlebar.height(bar)/2))
			draw(bar, cr)
			flush(s)
			pixel = *data(s)
		})
		return pixel
	}
	near := func(got, want uint32) bool {
		for shift := 0; shift < 32; shift += 8 {
			diff := int(got>>shift&255) - int(want>>shift&255)
			if diff < -1 || diff > 1 {
				return false
			}
		}
		return true
	}
	for _, frame := range []struct {
		theme string
		depth int
		color uint32
	}{
		{"dark", 0, 0xff2c2c2e}, {"dark", 1, 0xff1d1d1e}, {"dark", 2, 0xff131313},
		{"dark", 1, 0xff1d1d1e}, {"dark", 0, 0xff2c2c2e},
		{"light", 1, 0xffcfd5dd}, {"dark", 0, 0xff2c2c2e},
	} {
		path := fmt.Sprintf("%szh-CN?appearance=%s&scrims=%d", localePath, frame.theme, frame.depth)
		d.home.ExecHostJS(fmt.Sprintf("location.assign(%q)", path))
		for until := time.Now().Add(2 * time.Second); ; time.Sleep(20 * time.Millisecond) {
			got := sample()
			if near(got, frame.color) {
				break
			}
			if time.Now().After(until) {
				return fmt.Errorf("native %s titlebar at scrim depth %d: pixel %08x, want %08x", frame.theme, frame.depth, got, frame.color)
			}
		}
	}
	return nil
}

func verifyGTKTitlebarMotion(d *desktop, lib uintptr, caption *linuxTitlebar) error {
	var selected func(unsafe.Pointer) unsafe.Pointer
	purego.RegisterLibFunc(&selected, lib, "gtk_stack_get_visible_child")
	for _, moving := range []bool{true, false} {
		path := fmt.Sprintf("%szh-CN?appearance=dark&scrims=0&working=%d", localePath, map[bool]int{false: 0, true: 1}[moving])
		d.home.ExecHostJS(fmt.Sprintf("location.assign(%q)", path))
		for until := time.Now().Add(2 * time.Second); ; time.Sleep(20 * time.Millisecond) {
			var correct bool
			application.InvokeSync(func() {
				child := selected(caption.markStack)
				if moving {
					correct = child == caption.markMotion && caption.markTick != 0 && caption.markFrame > 0 && caption.motion.period == 3_360_000
				} else {
					correct = child == caption.markIdle && caption.markTick == 0
				}
			})
			if correct {
				break
			}
			if time.Now().After(until) {
				return fmt.Errorf("native loading mark did not reach moving=%t", moving)
			}
		}
	}
	return nil
}

func exerciseGTKWindow(d *desktop) error {
	var xID string
	if os.Getenv("GDK_BACKEND") == "x11" {
		lib, err := purego.Dlopen("libgtk-3.so.0", purego.RTLD_NOW|purego.RTLD_LOCAL)
		if err != nil {
			return err
		}
		defer purego.Dlclose(lib)
		var gdkWindow func(unsafe.Pointer) unsafe.Pointer
		var xid func(unsafe.Pointer) uintptr
		purego.RegisterLibFunc(&gdkWindow, lib, "gtk_widget_get_window")
		purego.RegisterLibFunc(&xid, lib, "gdk_x11_window_get_xid")
		xID = application.InvokeSyncWithResult(func() string {
			return strconv.FormatUint(uint64(xid(gdkWindow(d.home.NativeWindow()))), 10)
		})
	}
	visible := func(want bool) bool {
		for end := time.Now().Add(2 * time.Second); time.Now().Before(end); time.Sleep(25 * time.Millisecond) {
			if d.home.IsVisible() != want {
				continue
			}
			if xID == "" {
				return true
			}
			// GTK marks the widget visible before the X11 WM manages it. Wait
			// for the WM to finish mapping or withdrawing it before the next action.
			ctx, cancel := context.WithDeadline(context.Background(), end)
			out, err := exec.CommandContext(ctx, "xprop", "-id", xID, "WM_STATE").Output()
			cancel()
			if err == nil && strings.Contains(string(out), "window state: Normal") == want {
				return true
			}
		}
		return false
	}
	application.InvokeSync(d.showHome)
	if !visible(true) {
		return errors.New("the desktop window did not show")
	}
	press, release, err := gtkTitlebarActions(d)
	if err != nil {
		return err
	}
	defer release()
	application.InvokeSync(func() { d.trayAvailability(true) })
	if !press("close") {
		return errors.New("the Vista titlebar did not provide all three window controls")
	}
	if !visible(false) {
		return errors.New("closing with a tray did not hide the desktop window")
	}
	application.InvokeSync(d.showHome)
	if !visible(true) {
		return errors.New("tray activation did not restore the desktop window")
	}
	d.home.Close()
	if !visible(false) {
		return errors.New("the restored window was not hidden a second time")
	}
	application.InvokeSync(func() { d.trayAvailability(false) })
	if !visible(true) {
		return errors.New("losing the tray left the desktop window hidden")
	}
	var width, height int
	application.InvokeSync(func() {
		d.recordWindow(d.home)
		width, height = d.presentation.Width, d.presentation.Height
	})
	if !press("maximize") {
		return errors.New("the Vista maximize control did not survive reopening")
	}
	for end := time.Now().Add(3 * time.Second); ; time.Sleep(25 * time.Millisecond) {
		var state presentation
		application.InvokeSync(func() { d.recordWindow(d.home); state = d.presentation })
		if state.Maximised {
			if width < 320 || state.Width != width || state.Height != height {
				return fmt.Errorf("maximizing replaced the remembered normal size: %dx%d -> %dx%d", width, height, state.Width, state.Height)
			}
			break
		}
		if time.Now().After(end) {
			return errors.New("native maximization was not recorded")
		}
	}
	if !press("maximize") {
		return errors.New("the Vista restore control is missing")
	}
	for end := time.Now().Add(3 * time.Second); d.home.IsMaximised(); time.Sleep(25 * time.Millisecond) {
		if time.Now().After(end) {
			return errors.New("the Vista restore control did not unmaximize the window")
		}
	}
	// X11 exposes iconification via the WM. Wayland does not report minimized
	// state to the client, so it cannot use this state assertion.
	if os.Getenv("GDK_BACKEND") == "x11" {
		if !press("minimize") {
			return errors.New("the Vista minimize control is missing")
		}
		for end := time.Now().Add(3 * time.Second); !d.home.IsMinimised(); time.Sleep(25 * time.Millisecond) {
			if time.Now().After(end) {
				return errors.New("the Vista minimize control did not iconify the X11 window")
			}
		}
		application.InvokeSync(d.showHome)
		for end := time.Now().Add(3 * time.Second); d.home.IsMinimised(); time.Sleep(25 * time.Millisecond) {
			if time.Now().After(end) {
				return errors.New("the X11 window did not restore after minimizing")
			}
		}
	}
	return nil
}
