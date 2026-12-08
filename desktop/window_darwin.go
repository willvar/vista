package main

import (
	"errors"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
	"vista/web"
)

type desktopState struct{}

func startupError(err error) { showMacStartupError(err.Error()) }

func (d *desktop) platformOptions(options *application.Options) error {
	// Keep the Dock as a recovery path even when the menu bar is crowded.
	options.Mac.ApplicationShouldTerminateAfterLastWindowClosed = true
	return nil
}

func (d *desktop) setup(executable string, status serviceStatus) {
	d.setupTray(executable, status)
	if d.tray.created {
		d.app.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(_ *application.ApplicationEvent) {
			application.InvokeAsync(func() { d.trayAvailability(true) })
		})
	}
	d.app.Event.OnApplicationEvent(events.Mac.ApplicationShouldHandleReopen, func(_ *application.ApplicationEvent) {
		application.InvokeAsync(d.showHome)
	})
}

func (d *desktop) open(address string) *application.WebviewWindow {
	options := d.presentationOptions()
	options.URL, options.Hidden = "about:blank", true
	// AppKit still owns the window and traffic lights. The main WebView
	// paints behind its transparent toolbar instead of adding a second row.
	caption := false
	if d.home == nil && d.base != nil {
		if style, err := web.WindowCaptionStyle(); err == nil {
			options.Mac.TitleBar = application.MacTitleBarHiddenInsetUnified
			options.Mac.InvisibleTitleBarHeight = style.Button + 2*style.PaddingBlock + 1
			caption = true
		}
	}
	w := d.app.Window.NewWithOptions(options)
	d.recordWindowEvents(w)
	w.RegisterHook(events.Mac.WindowShouldClose, func(event *application.WindowEvent) { d.hideOnClose(w, event) })
	var attached bool
	w.OnWindowEvent(events.Mac.WebViewDidFinishNavigation, func(_ *application.WindowEvent) {
		application.InvokeSync(func() {
			if !attached {
				if !attachMacNavigation(w.NativeWindow(), d) {
					d.err = errors.New("could not attach the WKWebView navigation policy")
					d.app.Quit()
					return
				}
				attached = true
				w.SetURL(address)
				if w != d.home || !d.startInTray {
					w.Show()
				}
				return
			}
			if caption && d.base != nil && w.NativeWindow() != nil {
				w.ExecHostJS(macCaptionScript(w.NativeWindow(), d.base.Scheme+"://"+d.base.Host))
			}
		})
	})
	return w
}
