package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/godbus/dbus/v5"
	"vista/internal/instance"
)

func waitDesktop(t *testing.T, what string, check func() bool) {
	t.Helper()
	for until := time.Now().Add(25 * time.Second); time.Now().Before(until); time.Sleep(100 * time.Millisecond) {
		if check() {
			return
		}
	}
	t.Fatalf("timed out: %s", what)
}

func TestNativeLinuxTray(t *testing.T) {
	binary := os.Getenv("VISTA_TEST_DESKTOP")
	if binary == "" {
		t.Skip("VISTA_TEST_DESKTOP must point at an unpacked native archive")
	}
	if os.Getenv("WAYLAND_DISPLAY") == "" {
		t.Fatal("test requires an isolated Wayland desktop with a tray panel")
	}
	for _, mode := range []string{"desktop-first", "web-first", "tray-at-launch", "service-before-login"} {
		t.Run(mode, func(t *testing.T) { testNativeLinuxTray(t, binary, mode) })
	}
	t.Run("binary-replacement", func(t *testing.T) { testNativeTrayReplacement(t, binary) })
}

func testNativeLinuxTray(t *testing.T, binary, mode string) {
	bus, err := dbus.ConnectSessionBus()
	if err != nil {
		t.Fatal(err)
	}
	defer bus.Close()
	root := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", root)
	t.Setenv("VISTA_HOST", "127.0.0.1")
	t.Setenv("VISTA_NO_BROWSER", "1")
	config := filepath.Join(root, "vista")
	if err := os.Mkdir(config, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(config, "model-catalog-status.json"), []byte(`{"nextCheckAt":"2099-01-01T00:00:00Z"}`), 0600); err != nil {
		t.Fatal(err)
	}
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := l.Addr().(*net.TCPAddr).Port
	l.Close()
	t.Setenv("VISTA_PORT", strconv.Itoa(port))
	base, _ := url.Parse(fmt.Sprintf("http://127.0.0.1:%d/", port))
	t.Cleanup(func() {
		if _, err := os.Stat(filepath.Join(config, "state", "instance.json")); err == nil {
			ctx, cancel := context.WithTimeout(context.Background(), 7*time.Second)
			defer cancel()
			if out, err := exec.CommandContext(ctx, binary, "stop").CombinedOutput(); err != nil {
				t.Errorf("cleanup isolated service: %s: %v", out, err)
			}
		}
	})
	browserURL := filepath.Join(root, "browser-url")
	// Observe the handoff without opening a browser on the developer's display.
	if mode != "tray-at-launch" {
		if err := os.WriteFile(filepath.Join(root, "xdg-open"), []byte(`#!/bin/sh
printf '%s\n' "$1" > "$VISTA_TEST_BROWSER_URL"
`), 0700); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PATH", root+string(os.PathListSeparator)+os.Getenv("PATH"))
	}
	openWeb := func() serviceStatus {
		t.Helper()
		if err := os.Remove(browserURL); err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, binary, "web")
		cmd.Env = append(os.Environ(), "VISTA_NO_BROWSER=0", "VISTA_TEST_BROWSER_URL="+browserURL)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("web entry point: %s: %v", out, err)
		}
		waitDesktop(t, "web hands the expected URL to the browser", func() bool {
			data, e := os.ReadFile(browserURL)
			return e == nil && strings.TrimSpace(string(data)) == base.String()
		})
		s, err := readStatus(base)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	hostDark := linuxTrayHostDark(t, bus)
	launchDark := hostDark
	presentationPath := filepath.Join(root, "vista-desktop", "presentation.json")
	if mode == "tray-at-launch" {
		// A tray-only launch must use the saved app choice, even when the
		// desktop reports the opposite appearance and no WebView is open.
		launchDark = !hostDark
		choice := "light"
		if launchDark {
			choice = "dark"
		}
		if err := writePresentation(presentationPath, presentation{TrayMode: choice}); err != nil {
			t.Fatal(err)
		}
	}
	var firstService serviceStatus
	if mode == "web-first" {
		firstService = openWeb()
		if firstService.EventStreams != 0 {
			t.Fatal("web started a desktop window")
		}
	}
	logPath := filepath.Join(root, "desktop.log")
	log, err := os.Create(logPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		log.Close()
		if t.Failed() {
			data, _ := os.ReadFile(logPath)
			t.Logf("desktop output: %s", data)
		}
	})
	if mode != "web-first" {
		var args []string
		switch mode {
		case "tray-at-launch":
			args = []string{"--tray"}
		case "service-before-login":
			args = []string{"serve"}
			// Start the real service without the graphical environment. The
			// private KDE tray and compositor are already ready for recovery.
			exportTrayTestLoginEnvironment(t, bus, "XDG_SESSION_TYPE=wayland")
		}
		cmd := exec.Command(binary, args...)
		if mode == "service-before-login" {
			cmd.Env = trayTestBeforeLogin(cmd.Environ())
		}
		cmd.Stdout, cmd.Stderr = log, log
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		done := make(chan struct{})
		go func() { _ = cmd.Wait(); close(done) }()
		t.Cleanup(func() {
			select {
			case <-done:
			default:
				_ = cmd.Process.Kill()
				<-done
			}
		})
	}
	itemList := func() []string {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		return linuxTrayItems(ctx, bus, 0) // The CI wrapper supplies a private tray bus.
	}
	waitDesktop(t, "the packaged desktop registers one item", func() bool { return len(itemList()) == 1 })
	first := itemList()
	service, path, _ := strings.Cut(first[0], "/")
	ownerCtx, cancelOwner := context.WithTimeout(context.Background(), time.Second)
	var firstOwner uint32
	err = bus.BusObject().CallWithContext(ownerCtx, "org.freedesktop.DBus.GetConnectionUnixProcessID", 0, service).Store(&firstOwner)
	cancelOwner()
	if err != nil {
		t.Fatal(err)
	}
	if mode == "service-before-login" {
		data, err := os.ReadFile(fmt.Sprintf("/proc/%d/environ", firstOwner))
		if err != nil {
			t.Fatal(err)
		}
		entries := strings.Split(string(data), "\x00")
		if !slices.Contains(entries, "WAYLAND_DISPLAY="+os.Getenv("WAYLAND_DISPLAY")) ||
			!slices.Contains(entries, "XDG_SESSION_TYPE=wayland") || slices.Contains(entries, "GDK_BACKEND=x11") {
			t.Fatal("tray did not inherit the login's Wayland session or was forced to X11")
		}
	}
	item := bus.Object(service, dbus.ObjectPath("/"+path))
	assertLinuxTrayArtwork(t, item, launchDark)
	menu := bus.Object(service, "/StatusNotifierMenu")
	type menuEntry struct {
		ID         int32
		Properties map[string]dbus.Variant
		Children   []dbus.Variant
	}
	readMenu := func() map[string]int32 {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		var revision uint32
		var top menuEntry
		if err := menu.CallWithContext(ctx, "com.canonical.dbusmenu.GetLayout", 0, int32(0), int32(1), []string{"label"}).Store(&revision, &top); err != nil {
			t.Fatal(err)
		}
		labels := map[string]int32{}
		for _, variant := range top.Children {
			var entry menuEntry
			if err := dbus.Store([]any{variant.Value()}, &entry); err != nil {
				t.Fatal(err)
			}
			if label, ok := entry.Properties["label"]; ok {
				if s, ok := label.Value().(string); ok {
					labels[s] = entry.ID
				}
			}
		}
		return labels
	}
	click := func(label string) {
		t.Helper()
		id, ok := readMenu()[label]
		if !ok {
			t.Fatalf("missing tray action %s", label)
		}
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		if err := menu.CallWithContext(ctx, "com.canonical.dbusmenu.Event", 0, id, "clicked", dbus.MakeVariant(int32(0)), uint32(0)).Err; err != nil {
			t.Fatal(err)
		}
	}
	for _, label := range []string{"Open Vista", "Status", "Restart", "Stop Vista Service"} {
		if _, ok := readMenu()[label]; !ok {
			t.Fatalf("missing tray action %s", label)
		}
	}
	labels := readMenu()
	for _, removed := range []string{"Launch at login", "Quit desktop"} {
		if _, ok := labels[removed]; ok {
			t.Fatalf("unexpected tray item %q", removed)
		}
	}
	if mode != "desktop-first" {
		if s, err := readStatus(base); err != nil || s.EventStreams != 0 {
			t.Fatalf("opened a WebView before request: %+v: %v", s, err)
		}
		click("Open Vista")
	}
	waitDesktop(t, "WebUI establishes an event stream", func() bool { s, e := readStatus(base); return e == nil && s.EventStreams >= 1 })
	if mode == "tray-at-launch" {
		// The fresh WebView has no stored override. Its actual System choice
		// replaces the startup cache and updates the existing tray item.
		waitDesktop(t, "the WebView reports its appearance choice", func() bool {
			return loadPresentation(presentationPath).TrayMode == "system"
		})
		assertLinuxTrayArtwork(t, item, hostDark)
		if got := itemList(); len(got) != 1 || got[0] != first[0] {
			t.Fatalf("an appearance report replaced the tray item: %v", got)
		}
	}
	initial, err := readStatus(base)
	if err != nil {
		t.Fatal(err)
	}
	if mode == "web-first" && (initial.PID != firstService.PID || initial.InstanceID != firstService.InstanceID) {
		t.Fatal("the desktop did not reuse the web-started service")
	}
	if mode != "tray-at-launch" {
		if s := openWeb(); s.PID != initial.PID || s.InstanceID != initial.InstanceID {
			t.Fatal("web did not reuse the service open in the desktop")
		}
		ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
		out, err := exec.CommandContext(ctx, binary, "status").Output()
		cancel()
		var status serviceStatus
		if err != nil || json.Unmarshal(out, &status) != nil || status.PID != initial.PID || status.InstanceID != initial.InstanceID {
			t.Fatalf("status did not report the shared service: %s: %v", out, err)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	out, err := exec.CommandContext(ctx, binary).CombinedOutput()
	cancel()
	if err != nil {
		t.Fatalf("repeat launch: %s: %v", out, err)
	}
	if got := itemList(); len(got) != 1 || got[0] != first[0] {
		t.Fatalf("unexpected tray registrations %v", got)
	}
	click("Open Vista")
	dir, err := instance.Dir()
	if err != nil {
		t.Fatal(err)
	}
	// The shared native control logic uses the same guarded lifecycle POST on
	// all platforms. Exercise it against the actual packaged service.
	if err := lifecycle(base, dir, initial.BinaryHash, "restart"); err != nil {
		t.Fatal(err)
	}
	var restarted serviceStatus
	waitDesktop(t, "WebUI reconnects after the native lifecycle restart", func() bool {
		s, e := readStatus(base)
		if e != nil || s.EventStreams != 1 || s.InstanceID == initial.InstanceID {
			return false
		}
		restarted = s
		return true
	})
	waitDesktop(t, "same-image restart retains one tray in the original companion", func() bool {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		return len(linuxTrayItems(ctx, bus, firstOwner)) == 1 && len(itemList()) == 1
	})
	if mode == "tray-at-launch" {
		process, err := os.FindProcess(restarted.PID)
		if err != nil {
			t.Fatal(err)
		}
		if err := process.Kill(); err != nil {
			t.Fatal(err)
		}
	} else if err := lifecycle(base, dir, restarted.BinaryHash, "stop"); err != nil {
		t.Fatal(err)
	}
	waitDesktop(t, "tray disappears when the service exits", func() bool { return len(itemList()) == 0 })
	if _, err := readStatus(base); err == nil {
		t.Fatal("service was restarted by the tray")
	}
}

// Supply only the user-manager property on the private KDE session bus. The
// service, old and new companions, compositor, and tray registrations are real.
type trayTestLoginEnvironment struct {
	entries []string
	read    chan struct{}
}

func (v *trayTestLoginEnvironment) Get(iface, property string) (dbus.Variant, *dbus.Error) {
	if iface != "org.freedesktop.systemd1.Manager" || property != "Environment" {
		return dbus.Variant{}, dbus.MakeFailedError(fmt.Errorf("unexpected property request"))
	}
	select {
	case v.read <- struct{}{}:
	default:
	}
	return dbus.MakeVariant(v.entries), nil
}

func trayTestRuntimeDir(t *testing.T) string {
	t.Helper()
	runtimeDir := os.Getenv("XDG_RUNTIME_DIR")
	if os.Getenv("WAYLAND_DISPLAY") != "vista-test" || !strings.HasPrefix(filepath.Base(runtimeDir), "vista-wl.") {
		t.Fatal("login environment fixture must use the private CI desktop session")
	}
	return runtimeDir
}

func exportTrayTestLoginEnvironment(t *testing.T, bus *dbus.Conn, extra ...string) *trayTestLoginEnvironment {
	t.Helper()
	entries := append([]string{"WAYLAND_DISPLAY=vista-test", "XDG_RUNTIME_DIR=" + trayTestRuntimeDir(t)}, extra...)
	manager := &trayTestLoginEnvironment{entries: entries, read: make(chan struct{}, 1)}
	if err := bus.Export(manager, "/org/freedesktop/systemd1", "org.freedesktop.DBus.Properties"); err != nil {
		t.Fatal(err)
	}
	name, err := bus.RequestName("org.freedesktop.systemd1", dbus.NameFlagDoNotQueue)
	if err != nil || name != dbus.RequestNameReplyPrimaryOwner {
		t.Fatalf("cannot provide the login-manager fixture on the private bus: %v %v", name, err)
	}
	return manager
}

func trayTestBeforeLogin(env []string) []string {
	return slices.DeleteFunc(env, func(entry string) bool {
		key, _, _ := strings.Cut(entry, "=")
		switch key {
		case "DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "WAYLAND_SOCKET", "XDG_SESSION_TYPE", "GDK_BACKEND":
			return true
		}
		return false
	})
}

func testNativeTrayReplacement(t *testing.T, binary string) {
	trayTestRuntimeDir(t)
	bus, err := dbus.ConnectSessionBus()
	if err != nil {
		t.Fatal(err)
	}
	defer bus.Close()
	items := func() []string {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		return linuxTrayItems(ctx, bus, 0)
	}
	waitDesktop(t, "private tray is empty before the upgrade", func() bool { return len(items()) == 0 })
	// These two executable images belong on disk, not in the Go test tmpfs.
	if err := os.MkdirAll(".vista/ci", 0700); err != nil {
		t.Fatal(err)
	}
	binaries, err := os.MkdirTemp(".vista/ci", "tray-upgrade-")
	if err == nil {
		binaries, err = filepath.Abs(binaries)
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(binaries) })
	makeImage := func(name, marker string) string {
		t.Helper()
		path := filepath.Join(binaries, name)
		in, err := os.Open(binary)
		if err != nil {
			t.Fatal(err)
		}
		defer in.Close()
		out, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0700)
		if err != nil {
			t.Fatal(err)
		}
		_, copyErr := io.Copy(out, in)
		_, markErr := io.WriteString(out, marker)
		closeErr := out.Close()
		if copyErr != nil || markErr != nil || closeErr != nil {
			t.Fatalf("prepare executable: %v %v %v", copyErr, markErr, closeErr)
		}
		return path
	}
	installed := makeImage("vista", "")
	// An ignored ELF suffix changes the binary hash without changing its code.
	upgrade := makeImage("vista-next", "test replacement image")
	root := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", root)
	t.Setenv("VISTA_HOST", "127.0.0.1")
	t.Setenv("VISTA_NO_BROWSER", "1")
	config := filepath.Join(root, "vista")
	if err := os.Mkdir(config, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(config, "model-catalog-status.json"), []byte(`{"nextCheckAt":"2099-01-01T00:00:00Z"}`), 0600); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := strconv.Itoa(listener.Addr().(*net.TCPAddr).Port)
	listener.Close()
	t.Setenv("VISTA_PORT", port)
	base, _ := url.Parse("http://127.0.0.1:" + port + "/")
	dir, err := instance.Dir()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := instance.Read(dir); err == nil {
			ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
			defer cancel()
			if out, err := exec.CommandContext(ctx, installed, "stop").CombinedOutput(); err != nil {
				t.Errorf("cleanup upgrade fixture: %s: %v", out, err)
			}
		}
	})
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	start := exec.CommandContext(ctx, installed, "start")
	start.Env = append(trayTestBeforeLogin(start.Environ()), "WAYLAND_SOCKET=")
	out, err := start.CombinedOutput()
	cancel()
	if err != nil {
		t.Fatalf("start service without display: %s: %v", out, err)
	}
	before, err := readStatus(base)
	if err != nil {
		t.Fatal(err)
	}
	old := exec.Command(installed, "--service-companion")
	old.Env = append(os.Environ(), companionEnv+"=1")
	if err := old.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { _ = old.Wait(); close(done) }()
	t.Cleanup(func() {
		select {
		case <-done:
		default:
			_ = old.Process.Kill()
			<-done
		}
	})
	waitDesktop(t, "the previous companion owns the tray", func() bool {
		return len(items()) == 1 && len(linuxTrayItems(context.Background(), bus, uint32(old.Process.Pid))) == 1
	})
	manager := exportTrayTestLoginEnvironment(t, bus)
	// Deliberately keep the old image's single-instance name held while the
	// replacement starts. This is our own fixture child, not a running desktop.
	if err := old.Process.Signal(syscall.SIGSTOP); err != nil {
		t.Fatal(err)
	}
	defer old.Process.Signal(syscall.SIGCONT)
	if err := os.Rename(upgrade, installed); err != nil {
		t.Fatal(err)
	}
	// Upgrade through the service API: the ordinary tray restart control
	// intentionally waits only for a service with its own binary hash.
	req, err := http.NewRequest(http.MethodPost, base.JoinPath("api/restart").String(), strings.NewReader(`{"confirm":"restart"}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := serviceHTTP.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("cross-binary restart rejected: %s", resp.Status)
	}
	var after serviceStatus
	waitDesktop(t, "the updated service is ready despite the held old tray name", func() bool {
		var err error
		after, err = readStatus(base)
		return err == nil && after.PID != before.PID && after.BinaryHash != before.BinaryHash && matchesExecutable(installed, after.BinaryHash)
	})
	select {
	case <-manager.read:
	case <-time.After(7 * time.Second):
		t.Fatal("replacement service did not recover the login display")
	}
	if oldItems := linuxTrayItems(context.Background(), bus, uint32(old.Process.Pid)); len(oldItems) != 1 {
		t.Fatal("the old tray did not still hold its registration during handoff")
	}
	if err := old.Process.Signal(syscall.SIGCONT); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(8 * time.Second):
		t.Fatal("the old tray retained ownership of the updated service")
	}
	waitDesktop(t, "the new binary registers exactly one tray without a menu launch", func() bool {
		list := items()
		if len(list) != 1 {
			return false
		}
		owner, _, _ := strings.Cut(list[0], "/")
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		var pid uint32
		return bus.BusObject().CallWithContext(ctx, "org.freedesktop.DBus.GetConnectionUnixProcessID", 0, owner).Store(&pid) == nil &&
			pid != uint32(old.Process.Pid) && matchesExecutable("/proc/"+strconv.FormatUint(uint64(pid), 10)+"/exe", after.BinaryHash)
	})
	if s, err := readStatus(base); err != nil || s.PID != after.PID || s.EventStreams != 0 {
		t.Fatalf("tray handoff replaced the service or opened a window: %+v %v", s, err)
	}
	if err := lifecycle(base, dir, after.BinaryHash, "stop"); err != nil {
		t.Fatal(err)
	}
	waitDesktop(t, "upgraded tray goes away when the service stops", func() bool { return len(items()) == 0 })
}

func linuxTrayHostDark(t *testing.T, bus *dbus.Conn) bool {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	var preference dbus.Variant
	portal := bus.Object("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop")
	if portal.CallWithContext(ctx, "org.freedesktop.portal.Settings.Read", 0, "org.freedesktop.appearance", "color-scheme").Store(&preference) == nil {
		if inner, wrapped := preference.Value().(dbus.Variant); wrapped {
			preference = inner
		}
	}
	// Unknown and unspecified preferences use the light-background asset.
	return preference.Value() == uint32(1)
}

func assertLinuxTrayArtwork(t *testing.T, item dbus.BusObject, dark bool) {
	t.Helper()
	want := vistaTrayIcon
	if dark {
		want = vistaTrayDarkIcon
	}
	decoded, err := png.Decode(bytes.NewReader(want))
	if err != nil {
		t.Fatal(err)
	}
	waitDesktop(t, fmt.Sprintf("the registered Vista tray pixels match the expected appearance (dark=%t)", dark), func() bool {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		var property dbus.Variant
		const sni = "org.kde.StatusNotifierItem"
		if item.CallWithContext(ctx, "org.freedesktop.DBus.Properties.Get", 0, sni, "IconPixmap").Store(&property) != nil {
			return false
		}
		var pixmaps []struct {
			Width, Height int32
			Pixels        []byte
		}
		if property.Store(&pixmaps) != nil {
			return false
		}
		for _, pixmap := range pixmaps {
			if pixmap.Width == int32(decoded.Bounds().Dx()) && pixmap.Height == int32(decoded.Bounds().Dy()) && trayPixmapMatches(decoded, pixmap.Pixels) {
				return true
			}
		}
		return false
	})
}

func trayPixmapMatches(expected image.Image, argb []byte) bool {
	bounds := expected.Bounds()
	if len(argb) != bounds.Dx()*bounds.Dy()*4 {
		return false
	}
	index := 0
	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			r, g, b, a := expected.At(x, y).RGBA()
			if argb[index] != byte(a>>8) || a == 0xffff && (argb[index+1] != byte(r>>8) || argb[index+2] != byte(g>>8) || argb[index+3] != byte(b>>8)) {
				return false
			}
			index += 4
		}
	}
	return true
}
