package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

func (d *desktop) platformOptions(options *application.Options) error {
	if os.Getenv("DISPLAY") == "" && os.Getenv("WAYLAND_DISPLAY") == "" && os.Getenv("WAYLAND_SOCKET") == "" {
		return errors.New("no graphical session; use vista serve to run without a desktop")
	}
	options.Linux.ApplicationID = desktopID
	return nil
}

func (d *desktop) setup(executable string, status serviceStatus) {
	d.setupTray(executable, status)
	if d.tray.created {
		ctx, cancel := context.WithCancel(context.Background())
		d.app.OnShutdown(cancel)
		d.app.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(_ *application.ApplicationEvent) {
			go d.monitorLinuxTray(ctx)
		})
	}
	d.app.Event.OnApplicationEvent(events.Linux.SystemThemeChanged, func(_ *application.ApplicationEvent) {
		application.InvokeAsync(d.syncSystemAppearance)
	})
}

type desktopState struct{ appearanceInitialized bool }

func startupError(error) {}

func (d *desktop) open(address string) *application.WebviewWindow {
	options := d.presentationOptions()
	options.URL, options.Hidden = "about:blank", true
	options.EnableFileDrop = true
	w := d.app.Window.NewWithOptions(options)
	owner := &linuxView{desktop: d}
	if d.linuxResource(address) {
		// One URL serves both previews and attachments. Let WebKit make that
		// distinction with the real response, without showing a blank window.
		owner.pending = w
	}
	d.recordWindowEvents(w)
	w.OnWindowEvent(events.Common.WindowFilesDropped, func(event *application.WindowEvent) {
		paths := make([]string, 0, len(event.Context().DroppedFiles()))
		for _, path := range event.Context().DroppedFiles() {
			if filepath.IsAbs(path) {
				paths = append(paths, path)
			}
		}
		if len(paths) == 0 {
			return
		}
		application.InvokeAsync(func() {
			if d.base == nil {
				return
			}
			origin, _ := json.Marshal(d.base.Scheme + "://" + d.base.Host)
			files, _ := json.Marshal(paths)
			// Deliver path strings to the current Vista document only. Never open files here.
			w.ExecHostJS(`if(location.origin===` + string(origin) + `)window.dispatchEvent(new CustomEvent("vista:paths-dropped",{detail:` + string(files) + `}));`)
		})
	})
	w.RegisterHook(events.Common.WindowClosing, func(event *application.WindowEvent) { d.hideOnClose(w, event) })
	var once sync.Once
	var hasTitlebar bool // Native UI thread only.
	w.OnWindowEvent(events.Linux.WindowLoadFinished, func(_ *application.WindowEvent) {
		once.Do(func() {
			application.InvokeSync(func() {
				// Attach before loading the service, not after any site can run.
				if !attachNavigation(w.NativeWindow(), owner) {
					d.err = errors.New("could not attach the WebView navigation policy")
					d.app.Quit()
					return
				}
				if !d.appearanceInitialized {
					d.syncSystemAppearance()
				}
				if w == d.home && owner.pending == nil {
					g, _ := linuxGTK() // attachNavigation already loaded GTK.
					hasTitlebar = g.installTitlebar(w.NativeWindow(), d.app.Env.IsDarkMode())
					if hasTitlebar {
						d.setChromeAppearance = func(dark bool, depth int, moving bool) {
							if window := w.NativeWindow(); window != nil {
								g.titlebar.updateAppearance(window, dark, depth)
								g.titlebar.updateLoading(moving)
							}
						}
					}
				}
				w.SetURL(address)
				if owner.pending == nil && (w != d.home || !d.startInTray) {
					w.Show()
				}
			})
		})
		application.InvokeSync(func() {
			if !hasTitlebar || d.base == nil {
				return
			}
			origin, _ := json.Marshal(d.base.Scheme + "://" + d.base.Host)
			w.ExecHostJS(`if(location.origin===` + string(origin) + `){document.documentElement.setAttribute('data-vista-quiet-titlebar','activity');window.dispatchEvent(new Event('vista:quiet-titlebar-ready'));}`)
		})
	})
	return w
}
