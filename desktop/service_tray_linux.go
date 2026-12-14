package main

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/godbus/dbus/v5"
)

func serviceTrayEnvironment() []string {
	address := os.Getenv("DBUS_SESSION_BUS_ADDRESS")
	if address == "" {
		// A headless or isolated service does not opt into a login bus.
		return nil
	}
	root, err := os.UserConfigDir()
	if err != nil || !filepath.IsAbs(root) {
		return nil
	}
	// Allow the old companion's shutdown grace, off the HTTP readiness path.
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	bus, err := dbus.Connect(address, dbus.WithContext(ctx))
	if err != nil {
		return nil
	}
	defer bus.Close()
	env := os.Environ()
	if os.Getenv("DISPLAY") == "" && os.Getenv("WAYLAND_DISPLAY") == "" && os.Getenv("WAYLAND_SOCKET") == "" {
		display := loginTrayDisplay(ctx, bus)
		if len(display) == 0 {
			return nil
		}
		// libwayland treats even an empty WAYLAND_SOCKET as a supplied fd
		// and won't connect to the recovered socket in WAYLAND_DISPLAY.
		env = slices.DeleteFunc(env, func(entry string) bool { return entry == "WAYLAND_SOCKET=" })
		env = append(env, display...)
	}
	// Wails claims this name for desktopInstanceID's single-instance lock.
	if !waitForTrayHandoff(ctx, bus, desktopInstanceID(root, "linux")+".SingleInstance") {
		return nil
	}
	return env
}

func loginTrayDisplay(ctx context.Context, bus *dbus.Conn) []string {
	if !linuxTrayHostReady(ctx, bus) {
		return nil
	}
	manager := bus.Object("org.freedesktop.systemd1", "/org/freedesktop/systemd1")
	var property dbus.Variant
	if manager.CallWithContext(ctx, dbusGetProperty, dbus.FlagNoAutoStart, "org.freedesktop.systemd1.Manager", "Environment").Store(&property) != nil {
		return nil
	}
	entries, _ := property.Value().([]string)
	var display, authority, wayland, runtimeDir, sessionType string
	for _, entry := range entries {
		key, val, _ := strings.Cut(entry, "=")
		switch key {
		case "DISPLAY":
			display = val
		case "XAUTHORITY":
			authority = val
		case "WAYLAND_DISPLAY":
			wayland = val
		case "XDG_RUNTIME_DIR":
			runtimeDir = val
		case "XDG_SESSION_TYPE":
			sessionType = val
		}
	}
	var env []string
	if wayland != "" && (filepath.IsAbs(wayland) || filepath.IsAbs(runtimeDir)) {
		socket := wayland
		if !filepath.IsAbs(socket) {
			socket = filepath.Join(runtimeDir, socket)
		}
		if isDisplaySocket(socket) {
			env = append(env, "WAYLAND_DISPLAY="+wayland)
			if filepath.IsAbs(runtimeDir) {
				env = append(env, "XDG_RUNTIME_DIR="+runtimeDir)
			}
		}
	}
	if local, ok := strings.CutPrefix(strings.TrimPrefix(display, "unix"), ":"); ok {
		number, _, _ := strings.Cut(local, ".")
		if n, err := strconv.ParseUint(number, 10, 16); err == nil && isDisplaySocket("/tmp/.X11-unix/X"+strconv.FormatUint(n, 10)) {
			env = append(env, "DISPLAY="+display)
			if authority != "" {
				env = append(env, "XAUTHORITY="+authority)
			}
		}
	}
	if len(env) != 0 && (sessionType == "wayland" || sessionType == "x11") {
		env = append(env, "XDG_SESSION_TYPE="+sessionType)
	}
	return env
}

func isDisplaySocket(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode()&os.ModeSocket != 0
}

func waitForTrayHandoff(ctx context.Context, bus *dbus.Conn, name string) bool {
	signals := make(chan *dbus.Signal, 4)
	bus.Signal(signals)
	defer bus.RemoveSignal(signals)
	if err := bus.AddMatchSignalContext(ctx, dbus.WithMatchSender("org.freedesktop.DBus"), dbus.WithMatchInterface("org.freedesktop.DBus"), dbus.WithMatchMember("NameOwnerChanged"), dbus.WithMatchArg(0, name)); err != nil {
		return false
	}
	self, selfErr := os.Stat("/proc/self/exe")
	for {
		var owned bool
		if bus.BusObject().CallWithContext(ctx, "org.freedesktop.DBus.NameHasOwner", 0, name).Store(&owned) != nil {
			return false
		}
		if !owned {
			return true
		}
		var pid uint32
		if bus.BusObject().CallWithContext(ctx, "org.freedesktop.DBus.GetConnectionUnixProcessID", 0, name).Store(&pid) == nil {
			if owner, err := os.Stat("/proc/" + strconv.FormatUint(uint64(pid), 10) + "/exe"); err == nil && selfErr == nil && os.SameFile(owner, self) {
				return false // The same installed image can reattach without launching another companion.
			}
		}
		select {
		case <-ctx.Done():
			return false
		case _, ok := <-signals:
			if !ok {
				return false
			}
		}
	}
}
