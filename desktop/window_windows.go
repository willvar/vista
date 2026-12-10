package main

import (
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
	"golang.org/x/sys/windows"
)

type desktopState struct{}

func (d *desktop) platformOptions(options *application.Options) error {
	root, err := os.UserConfigDir()
	if err != nil {
		return err
	}
	options.Icon = vistaIcon
	options.Windows.WebviewUserDataPath = filepath.Join(root, "vista-desktop", "webview2")
	options.Windows.TrayAvailabilityChanged = d.trayAvailability
	options.Assets = application.AssetOptions{} // No bound methods or custom asset transport.
	return nil
}

func (d *desktop) open(address string) *application.WebviewWindow {
	options := d.presentationOptions()
	options.URL, options.Hidden = address, d.home == nil && d.startInTray
	var w *application.WebviewWindow
	var caption *windowsCaption
	if d.home == nil && d.base != nil {
		caption = &windowsCaption{}
		options.Windows.WebView2CompositionHosting = true
		options.Windows.NonClientRegionSupport = true
	}
	options.Windows.NavigationPolicy = func(raw string, popup, clicked, mainFrame bool) bool {
		target, err := url.Parse(raw)
		if err == nil && strings.HasPrefix(target.Path, windowsCaptionPath) {
			if caption != nil && d.base != nil && target.Scheme == d.base.Scheme && target.Host == d.base.Host {
				caption.handle(w, target, popup, mainFrame)
			}
			return false
		}
		allowed := d.navigate(raw, popup, clicked)
		if allowed && caption != nil && mainFrame && d.base != nil {
			caption.followOrigin(d.base)
			caption.reset(w)
		}
		return allowed
	}
	options.Permissions[application.PermissionGeolocation] = application.PermissionDeny
	options.Permissions[application.PermissionNotifications] = application.PermissionDeny
	w = d.app.Window.NewWithOptions(options)
	if caption != nil {
		// A visible WebView2 workspace is not necessarily the foreground window.
		// Request focus once for the explicit open, after navigation and show.
		pendingOpen, navigated := !options.Hidden, false
		activateOpen := func() {
			if !pendingOpen || w != d.home || !w.IsVisible() {
				return
			}
			if w.IsFocused() {
				pendingOpen = false // Do not take focus back if the user switches away.
				return
			}
			if !navigated {
				return
			}
			pendingOpen = false
			if !d.tray.quitting && !d.tray.disconnected && !w.IsMinimised() {
				w.Focus() // Windows still decides whether activation is permitted.
			}
		}
		w.OnWindowEvent(events.Windows.WindowShow, func(*application.WindowEvent) {
			application.InvokeAsync(activateOpen)
		})

		w.OnWindowEvent(events.Windows.WebViewNavigationCompleted, func(*application.WindowEvent) {
			application.InvokeAsync(func() {
				if d.base == nil || w.NativeWindow() == nil {
					return
				}
				navigated = true
				activateOpen()
				caption.followOrigin(d.base)
				w.ExecHostJS(caption.bootstrap(w.IsMaximised()))
			})
		})
		caption.watchState(w)
	}
	d.recordWindowEvents(w)
	w.RegisterHook(events.Windows.WindowClosing, func(event *application.WindowEvent) { d.hideOnClose(w, event) })
	return w
}

func (d *desktop) setup(executable string, status serviceStatus) { d.setupTray(executable, status) }

func startupError(err error) {
	text, _ := windows.UTF16PtrFromString(err.Error())
	title, _ := windows.UTF16PtrFromString("Vista Desktop")
	_, _ = windows.MessageBox(0, text, title, windows.MB_OK|windows.MB_ICONERROR)
}
