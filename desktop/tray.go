package main

import (
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"runtime"
	"sync"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

// Native windows use the bare mark, not the circular launcher badge.
//
//go:embed vista-mark.png
var vistaIcon []byte

//go:embed vista-tray.png
var vistaTrayIcon []byte

//go:embed vista-tray-dark.png
var vistaTrayDarkIcon []byte

type trayState struct {
	ready, created, quitting, controlling, disconnected bool
	dark                                                bool
	companion                                           string
	menu                                                *application.Menu
	controls                                            [2]*application.MenuItem
	labels                                              [4]*application.MenuItem
	icon                                                *application.SystemTray
}

// Do not create a second icon when a separately installed (possibly older)
// service is already running. Still open its WebUI, without owning its lifecycle.
func (d *desktop) setupTray(executable string, status serviceStatus) {
	if d.dir == "" || !matchesExecutable(executable, status.BinaryHash) {
		return
	}
	d.tray.created = true
	d.tray.companion = status.BinaryHash
	menu := d.app.NewMenu()
	item := func(label string, fn func()) *application.MenuItem {
		return menu.Add(label).OnClick(func(*application.Context) { application.InvokeAsync(fn) })
	}
	t := d.labels()
	d.tray.labels[0] = item(t.open, d.showHome)
	d.tray.labels[1] = item(t.status, d.showStatus)
	d.tray.menu = menu
	d.tray.controls = [2]*application.MenuItem{
		item(t.restart, func() { d.confirmControl("restart") }).SetEnabled(d.dir != ""),
		item(t.stop, func() { d.confirmControl("stop") }).SetEnabled(d.dir != ""),
	}
	d.tray.labels[2], d.tray.labels[3] = d.tray.controls[0], d.tray.controls[1]
	d.tray.dark = d.presentation.TrayMode == "dark"
	d.showTrayIcon()
	ctx, cancel := context.WithCancel(context.Background())
	d.app.OnShutdown(cancel)
	// Keep System mode working even when the tray starts without a WebView.
	// Serialize host reads and only apply them if no explicit choice is active.
	var appearance sync.Mutex
	refresh := func(_ *application.ApplicationEvent) {
		appearance.Lock()
		defer appearance.Unlock()
		if ctx.Err() != nil {
			return
		}
		dark := d.app.Env.IsDarkMode()
		application.InvokeAsync(func() {
			if ctx.Err() == nil && d.presentation.TrayMode != "light" && d.presentation.TrayMode != "dark" {
				d.setTrayDark(dark)
			}
		})
	}
	d.app.Event.OnApplicationEvent(events.Common.ApplicationStarted, refresh)
	d.app.Event.OnApplicationEvent(events.Common.ThemeChanged, refresh)
	base, dir := d.base, d.dir
	d.app.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(_ *application.ApplicationEvent) {
		go d.monitorService(ctx, dir, base, status)
	})
}

func (d *desktop) showTrayIcon() {
	if d.tray.icon != nil {
		d.tray.icon.Show()
		return
	}
	// With one Wails image, both Windows taskbar modes use the chosen art.
	tray := d.app.SystemTray.New().SetIcon(trayArtwork(d.tray.dark)).SetMenu(d.tray.menu)
	d.tray.icon = tray
	tray.SetTooltip("Vista")
	tray.OnClick(func() { application.InvokeAsync(d.showHome) })
	tray.OnDoubleClick(func() { application.InvokeAsync(d.showHome) })
}

func (d *desktop) setTrayDark(dark bool) {
	if d.tray.dark == dark {
		return
	}
	d.tray.dark = dark
	if d.tray.icon != nil {
		d.tray.icon.SetIcon(trayArtwork(dark))
	}
}

func trayArtwork(dark bool) []byte {
	if dark {
		return vistaTrayDarkIcon
	}
	return vistaTrayIcon
}

func (d *desktop) hideTrayIcon() {
	if d.tray.icon == nil {
		return
	}
	if runtime.GOOS == "linux" {
		// Wails Show/Hide are no-ops for StatusNotifierItem. Destroy to
		// unregister it while the service is absent; recreate on recovery.
		d.tray.icon.Destroy()
		d.tray.icon = nil
	} else {
		d.tray.icon.Hide()
	}
}

func matchesExecutable(path, want string) bool {
	if len(want) != sha256.Size*2 {
		return false
	}
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return false
	}
	return hex.EncodeToString(h.Sum(nil)) == want
}

// An unavailable tray must never be the only way back to a hidden window.
func (d *desktop) trayAvailability(ready bool) {
	lost := d.tray.ready && !ready
	d.tray.ready = ready
	d.originChanged()
	if lost && !d.tray.disconnected && d.home != nil && !d.home.IsVisible() {
		d.showHome()
	}
}

func (d *desktop) hideOnClose(w *application.WebviewWindow, event *application.WindowEvent) {
	application.InvokeSync(func() {
		d.recordWindow(w)
		if w == d.home && d.tray.ready && !d.tray.quitting {
			event.Cancel()
			w.Hide()
		}
	})
}

func (d *desktop) showHome() {
	d.startInTray = false
	if d.tray.quitting || d.tray.disconnected {
		return
	}
	if d.home == nil {
		d.home = d.open(d.base.String())
		return
	}
	d.home.Show()
	d.home.UnMinimise()
	d.home.Focus()
}

func (d *desktop) quitDesktop() {
	d.recordWindow(d.home)
	d.tray.quitting = true
	d.app.Quit()
}

// Only the window that can actually use the locally registered tray loses the
// WebUI restart button. Browser clients see no extra server state or requests.
func (d *desktop) originChanged() {
	origin := ""
	if d.tray.ready && d.dir != "" && d.base != nil {
		origin = d.base.Scheme + "://" + d.base.Host
	}
	localeOrigin := d.base.Scheme + "://" + d.base.Host
	if d.flags["vistaRestartTrayOrigin"] == origin && d.flags["vistaDesktopLocaleOrigin"] == localeOrigin {
		return
	}
	d.flags["vistaRestartTrayOrigin"] = origin
	d.flags["vistaDesktopLocaleOrigin"] = localeOrigin
	encodedLocale, _ := json.Marshal(localeOrigin)
	encoded, _ := json.Marshal(origin)
	script := `if(window._wails?.flags){window._wails.flags.vistaRestartTrayOrigin=` + string(encoded) + `;window._wails.flags.vistaDesktopLocaleOrigin=` + string(encodedLocale) + `;window.dispatchEvent(new Event("wails:runtime-config-ready"));}`
	for _, view := range d.app.Window.GetAll() {
		view.ExecJS(script)
	}
}

func (d *desktop) showStatus() {
	base, title, text := d.base, "Vista "+d.labels().status, d.dialogText()
	go func() {
		status, err := readStatus(base)
		if err != nil {
			d.app.Dialog.Warning().SetTitle(title).SetMessage(text.readFailed + "\n\n" + err.Error()).Show()
			return
		}
		d.app.Dialog.Info().SetTitle(title).SetMessage(text.status(base, status)).Show()
	}()
}

func (d *desktop) confirmControl(action string) {
	if d.dir == "" || d.tray.controlling || d.tray.quitting {
		return
	}
	t := d.labels()
	label, message := t.restart, t.restartQuestion
	if action == "stop" {
		label, message = t.stop, t.stopQuestion
	}
	title := label
	if action == "restart" {
		title += " Vista"
	}
	question := d.app.Dialog.Question().SetTitle(title).SetMessage(message)
	// Yes/No preserves the safe default in the native MessageBox fallback too.
	question.AddButton(t.no).SetAsCancel().SetAsDefault()
	question.AddButton(t.yes).OnClick(func() { application.InvokeAsync(func() { d.control(action) }) })
	question.Show()
}

func (d *desktop) setControlling(busy bool) {
	d.tray.controlling = busy
	for _, item := range d.tray.controls {
		item.SetEnabled(!busy && d.dir != "")
	}
	d.tray.menu.Update()
}

func (d *desktop) control(action string) {
	if d.dir == "" || d.tray.controlling || d.tray.quitting {
		return
	}
	d.setControlling(true)
	base, dir, expected := d.base, d.dir, d.tray.companion
	go func() {
		err := lifecycle(base, dir, expected, action)
		application.InvokeAsync(func() {
			d.setControlling(false)
			if d.tray.quitting {
				return
			}
			if err != nil {
				d.app.Dialog.Error().SetTitle("Vista").SetMessage(d.dialogText().actionFailed + "\n\n" + err.Error()).Show()
			} else if action == "stop" {
				d.quitDesktop()
				// Restart keeps the same workspace and lets its normal SSE recovery run.
			}
		})
	}()
}
