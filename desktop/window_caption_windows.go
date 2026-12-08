package main

import (
	"crypto/rand"
	"encoding/json"
	"net/url"
	"strconv"
	"strings"
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
	"github.com/wailsapp/wails/v3/pkg/w32"
	"golang.org/x/sys/windows"
)

const windowsCaptionPath = "/__vista_desktop_caption/"

type windowsCaption struct {
	origin string
	token  string
	active bool // Native UI thread only.
}

func (c *windowsCaption) followOrigin(base *url.URL) {
	origin := base.Scheme + "://" + base.Host
	if c.origin != origin {
		c.origin, c.token = origin, rand.Text()
	}
}

func (c *windowsCaption) bootstrap(maximized bool) string {
	return desktopCaptionScript("_vistaWindowsCaption", c.origin, map[string]any{"token": c.token, "maximized": maximized})
}

func captionRectangles(raw string) (drag, maximize [4]int, ok bool) {
	fields := strings.Split(raw, ",")
	if len(fields) != 8 {
		return drag, maximize, false
	}
	var n [8]int
	for i, field := range fields {
		v, err := strconv.Atoi(field)
		if err != nil || v < 0 || v > 65535 || strconv.Itoa(v) != field {
			return drag, maximize, false
		}
		n[i] = v
	}
	copy(drag[:], n[:4])
	copy(maximize[:], n[4:])
	// Only the top strip can be draggable, and only the small maximize
	// button to its right can become a native non-client target.
	return drag, maximize, drag[0] == 0 && drag[1] == 0 && drag[2] > 0 && drag[3] > 0 && drag[3] <= 512 &&
		maximize[0] >= drag[2] && maximize[2] > maximize[0] && maximize[2]-maximize[0] <= 256 &&
		maximize[3] > maximize[1] && maximize[3]-maximize[1] <= 256 && maximize[3] <= drag[3]
}

// The caller rejects navigation for this entire private prefix, including
// invalid reports. No command is exposed to a frame, popup or other origin.
func (c *windowsCaption) handle(w *application.WebviewWindow, target *url.URL, popup, mainFrame bool) {
	if w == nil || popup || !mainFrame || target.User != nil || target.RawPath != "" ||
		target.RawQuery != "" || target.ForceQuery || target.Fragment != "" || target.Scheme+"://"+target.Host != c.origin {
		return
	}
	token, command, ok := strings.Cut(strings.TrimPrefix(target.Path, windowsCaptionPath), "/")
	if !ok || token != c.token {
		return
	}
	if raw, layout := strings.CutPrefix(command, "layout/"); layout {
		drag, maximize, valid := captionRectangles(raw)
		if !valid {
			return
		}
		application.InvokeAsync(func() {
			if c.token != token {
				return
			}
			w.SetVistaCaptionRegions(drag, maximize)
			if !c.active {
				c.active = true
				w.SetFrameless(true)
				c.sync(w)
			}
		})
		return
	}
	switch command {
	case "minimize", "maximize", "close":
		application.InvokeAsync(func() {
			if !c.active || token != c.token {
				return
			}
			switch command {
			case "minimize":
				w.Minimise()
			case "maximize":
				if w.IsMaximised() {
					w.UnMaximise()
				} else {
					w.Maximise()
				}
			case "close":
				w.Close()
			}
		})
	}
}

func (c *windowsCaption) reset(w *application.WebviewWindow) {
	if w == nil || !c.active {
		return
	}
	// Keep the system controls until a replacement document proves it has
	// mounted its caption. This also covers an older or unreachable WebUI.
	c.active = false
	application.InvokeAsync(func() {
		if c.active {
			return
		}
		w.SetVistaCaptionRegions([4]int{}, [4]int{})
		w.SetFrameless(false)
	})
}

var getCaptionMenuString = windows.NewLazySystemDLL("user32.dll").NewProc("GetMenuStringW")

func captionLabel(menu w32.HMENU, command uintptr, fallback string) string {
	var buf [128]uint16
	if n, _, _ := getCaptionMenuString.Call(uintptr(menu), command, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)), 0); n != 0 {
		text, _, _ := strings.Cut(windows.UTF16ToString(buf[:]), "\t")
		if text = strings.ReplaceAll(text, "&", ""); text != "" {
			return text
		}
	}
	return fallback
}

func (c *windowsCaption) sync(w *application.WebviewWindow) {
	if !c.active || w.NativeWindow() == nil {
		return
	}
	menu := w32.GetSystemMenu(w32.HWND(uintptr(w.NativeWindow())), false)
	state, _ := json.Marshal(map[string]any{
		"maximized": w.IsMaximised(),
		"minimize":  captionLabel(menu, 0xf020, "Minimize"),
		"maximize":  captionLabel(menu, 0xf030, "Maximize"),
		"restore":   captionLabel(menu, 0xf120, "Restore"),
	})
	origin, _ := json.Marshal(c.origin)
	w.ExecHostJS(`if(location.origin===` + string(origin) + `&&window._vistaWindowsCaption){Object.assign(window._vistaWindowsCaption,` + string(state) + `);window.dispatchEvent(new Event('vista:windows-caption'))}`)
}

func (c *windowsCaption) watchState(w *application.WebviewWindow) {
	for _, event := range []events.WindowEventType{events.Windows.WindowMaximise, events.Windows.WindowUnMaximise} {
		w.OnWindowEvent(event, func(*application.WindowEvent) { application.InvokeAsync(func() { c.sync(w) }) })
	}
}
