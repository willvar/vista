package main

import (
	"context"
	"errors"
	"net/url"
	"os"
	"os/exec"
	"runtime"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"vista/internal/instance"
	"vista/internal/platform"
)

const companionEnv = "VISTA_INTERNAL_SERVICE_TRAY"

// A service launched in a graphical session starts a windowless companion.
// Wails keeps one desktop per user configuration; a manual launch focuses it.
func startServiceTray() {
	if runtime.GOOS == "linux" && (os.Getenv("DBUS_SESSION_BUS_ADDRESS") == "" || (os.Getenv("DISPLAY") == "" && os.Getenv("WAYLAND_DISPLAY") == "" && os.Getenv("WAYLAND_SOCKET") == "")) {
		return
	}
	if runtime.GOOS == "windows" && os.Getenv("SESSIONNAME") == "Services" {
		return
	}
	exe, err := os.Executable()
	if err != nil {
		return
	}
	cmd := exec.Command(exe, "--service-companion")
	cmd.Env = append(os.Environ(), companionEnv+"=1")
	// The companion can outlive the service during restart. Keep its standard
	// streams detached so it cannot retain the service's log file handles.
	platform.Detach(cmd)
	if cmd.Start() == nil {
		go func() { _ = cmd.Wait() }()
	}
}

func connectRegistered() (*url.URL, string, serviceStatus, error) {
	dir, err := instance.Dir()
	if err != nil {
		return nil, "", serviceStatus{}, err
	}
	entry, err := instance.Read(dir)
	if err != nil || !instance.IsLocalAddress(entry.Address) {
		return nil, "", serviceStatus{}, errors.New("no registered local Vista service")
	}
	base, err := url.Parse(entry.Address)
	if err != nil {
		return nil, "", serviceStatus{}, err
	}
	base.Path = "/"
	for deadline := time.Now().Add(8 * time.Second); time.Now().Before(deadline) && registered(dir, base, entry.PID); {
		if status, err := readStatus(base); err == nil && status.PID == entry.PID {
			return base, dir, status, nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	return nil, "", serviceStatus{}, errors.New("registered Vista service did not become ready")
}

// Only read the local registry/process while stable. Confirm a replacement
// through HTTP once its identity changes; never restart an absent service.
func (d *desktop) monitorService(ctx context.Context, dir string, base *url.URL, first serviceStatus) {
	ticker := time.NewTicker(300 * time.Millisecond)
	defer ticker.Stop()
	unavailable := time.Time{}
	hidden := false
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		if !registered(dir, base, first.PID) {
			if !hidden {
				hidden = true
				unavailable = time.Now()
				application.InvokeAsync(func() {
					if ctx.Err() == nil {
						d.tray.disconnected = true
						d.hideTrayIcon()
					}
				})
			}
			if info, err := instance.Read(dir); err == nil && instance.IsAlive(info.PID) && instance.IsLocalAddress(info.Address) {
				next, err := url.Parse(info.Address)
				if err == nil {
					next.Path = "/"
					if status, err := readStatus(next); err == nil && registered(dir, next, status.PID) {
						if status.BinaryHash != first.BinaryHash {
							application.InvokeAsync(d.quitDesktop)
							return
						}
						base, first = next, status
					}
				}
			}
			if !registered(dir, base, first.PID) {
				if time.Since(unavailable) > 4*time.Second {
					application.InvokeAsync(d.quitDesktop)
					return
				}
				continue
			}
		}
		if hidden {
			hidden = false
			next := base
			application.InvokeAsync(func() {
				if ctx.Err() == nil && !d.tray.quitting {
					d.base = next
					d.originChanged()
					d.tray.disconnected = false
					d.showTrayIcon()
				}
			})
		}
	}
}
