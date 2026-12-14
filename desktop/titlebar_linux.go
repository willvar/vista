package main

import (
	"bytes"
	"fmt"
	"image"
	"image/png"
	"math"
	"slices"
	"strconv"
	"strings"
	"sync"
	"unsafe"

	"github.com/ebitengine/purego"
	"vista/web"
)

// Vista paints the caption buttons. GTK owns the titlebar's drag region and
// compositor gestures, so no WebView-to-host window-control channel is needed.
const quietTitlebar = `<interface>
  <object class="GtkOverlay" id="chrome">
    <property name="visible">True</property>
    <style><class name="vista-titlebar"/></style>
    <child>
  <object class="GtkHeaderBar" id="bar">
    <property name="visible">True</property>
    <property name="has-subtitle">False</property>
    <property name="spacing">0</property>
    <child>
      <object class="GtkBox">
        <property name="visible">True</property>
        <property name="spacing">8</property>
        <child>
          <object class="GtkStack" id="mark-stack">
            <property name="visible">True</property>
            <property name="valign">center</property>
            <child><object class="GtkImage" id="mark"><property name="visible">True</property></object></child>
            <child><object class="GtkDrawingArea" id="mark-motion">
              <property name="visible">True</property>
              <property name="width-request">%[4]d</property><property name="height-request">%[4]d</property>
            </object></child>
          </object>
        </child>
        <child>
          <object class="GtkLabel">
            <property name="visible">True</property>
            <property name="label">Vista</property>
            <style><class name="vista-wordmark"/></style>
          </object>
        </child>
      </object>
    </child>
    <child>
      <object class="GtkBox">
        <property name="visible">True</property>
        <property name="valign">center</property>
        <property name="spacing">4</property>
        %[1]s%[2]s%[3]s
      </object>
      <packing><property name="pack-type">end</property></packing>
    </child>
  </object>
    </child>
    <child type="overlay">
      <!-- Keep the scrim windowless: pass-through applies to the overlay's window, not to child input windows. -->
      <object class="GtkBox" id="scrim">
        <property name="visible">True</property>
        <style><class name="vista-titlebar-scrim"/></style>
      </object>
      <packing><property name="pass-through">True</property></packing>
    </child>
  </object>
</interface>`

const quietButton = `<child>
  <object class="GtkButton" id="%[1]s">
    <property name="visible">True</property>
    <property name="name">%[1]s</property>
    <property name="focus-on-click">False</property>
    <style><class name="vista-caption"/></style>
    <child><object class="GtkDrawingArea" id="%[1]s-icon">
      <property name="visible">True</property>
      <property name="width-request">%[2]d</property><property name="height-request">%[2]d</property>
      <property name="halign">center</property><property name="valign">center</property>
    </object></child>
  </object>
</child>`

func quietTitlebarCSS(style web.CaptionStyle) string {
	return fmt.Sprintf(`
.vista-titlebar { padding: 0; border: 0; background: transparent; box-shadow: none; }
.vista-titlebar headerbar, .vista-titlebar headerbar:backdrop {
  font-size: %[1]dpx;
  min-height: 0;
  padding: %[12]dpx %[13]dpx;
  border: 0;
  border-bottom: 1px solid %[15]s;
  border-radius: 8px 8px 0 0;
  box-shadow: none;
  background: %[16]s;
  color: %[4]s;
}
.vista-titlebar.vista-dark headerbar, .vista-titlebar.vista-dark headerbar:backdrop {
  background: %[18]s;
  border-bottom-color: %[17]s;
  color: %[8]s;
}
.vista-titlebar headerbar .vista-wordmark { font-size: inherit; font-weight: %[14]d; }
.vista-titlebar headerbar button.vista-caption, .vista-titlebar headerbar button.vista-caption:backdrop {
  min-width: %[2]dpx;
  min-height: %[2]dpx;
  margin: 0;
  padding: 0;
  border: 1px solid transparent;
  border-radius: %[3]dpx;
  box-shadow: none;
  background: transparent;
  color: %[5]s;
  /* GtkButton draws the outline only for visible keyboard focus. */
  outline: 1px solid %[7]s;
  outline-offset: -1px;
}
.vista-titlebar headerbar button.vista-caption:hover, .vista-titlebar headerbar button.vista-caption:active {
  background: %[6]s;
  color: %[4]s;
}
.vista-titlebar.vista-dark headerbar button.vista-caption { color: %[9]s; outline-color: %[11]s; }
.vista-titlebar.vista-dark headerbar button.vista-caption:hover, .vista-titlebar.vista-dark headerbar button.vista-caption:active {
  background: %[10]s;
  color: %[8]s;
}
`, style.TitleSize, style.Button-2, style.Radius,
		style.Light.Text, style.Light.Muted, style.Light.Hover, style.Light.Accent,
		style.Dark.Text, style.Dark.Muted, style.Dark.Hover, style.Dark.Accent,
		style.PaddingBlock, style.PaddingInline, style.TitleWeight,
		gtkCaptionColor(style.Light.BorderSubtle), style.Light.Surface,
		gtkCaptionColor(style.Dark.BorderSubtle), style.Dark.Surface) + chromeScrimCSS(style)
}

func gtkCaptionColor(hex string) string {
	if len(hex) != 9 {
		return hex
	}
	rgba, _ := strconv.ParseUint(hex[1:], 16, 32) // Validated by WindowCaptionStyle.
	return fmt.Sprintf("rgba(%d,%d,%d,%.6f)", rgba>>24, rgba>>16&255, rgba>>8&255, float64(rgba&255)/255)
}

// Compose the shared WebUI scrim over the whole native titlebar, including its
// children. Stacked masks multiply transparency rather than adding opacities.
func chromeScrimCSS(style web.CaptionStyle) string {
	var css strings.Builder
	css.WriteString(`
.vista-titlebar .vista-titlebar-scrim {
  border: 0;
  border-radius: 8px 8px 0 0;
  background-color: transparent;
  transition: background-color 140ms ease;
}
.vista-titlebar.vista-scrim-enter .vista-titlebar-scrim { transition-duration: 180ms; }
`)
	for _, theme := range []struct{ selector, color string }{
		{"", style.Light.Scrim}, {".vista-dark", style.Dark.Scrim},
	} {
		rgba, _ := strconv.ParseUint(theme.color[1:], 16, 32) // Validated by WindowCaptionStyle.
		r, g, b := rgba>>24, (rgba>>16)&255, (rgba>>8)&255
		transparency := 1 - float64(rgba&255)/255
		for depth := 1; depth <= maxChromeScrims; depth++ {
			alpha := 1 - math.Pow(transparency, float64(depth))
			fmt.Fprintf(&css, ".vista-titlebar%s.vista-scrims-%d .vista-titlebar-scrim { background-color: rgba(%d,%d,%d,%.6f); }\n",
				theme.selector, depth, r, g, b, alpha)
		}
	}
	return css.String()
}

type linuxTitlebar struct {
	markStack, markIdle, markMotion unsafe.Pointer
	motion                          *captionMotion
	markStart                       int64
	markFrame                       int
	markTick                        uint32
	tickMark, drawMark              uintptr
	showMark                        func(unsafe.Pointer, unsafe.Pointer)
	addTick                         func(unsafe.Pointer, uintptr, unsafe.Pointer, uintptr) uint32
	removeTick                      func(unsafe.Pointer, uint32)
	frameTime                       func(unsafe.Pointer) int64
	curveTo                         func(unsafe.Pointer, float64, float64, float64, float64, float64, float64)
	closePath, fill                 func(unsafe.Pointer)

	displayTypes      []func() uintptr
	display, screen   func(unsafe.Pointer) unsafe.Pointer
	builder           func(string, int) unsafe.Pointer
	object            func(unsafe.Pointer, string) unsafe.Pointer
	getTitlebar       func(unsafe.Pointer) unsafe.Pointer
	setTitlebar       func(unsafe.Pointer, unsafe.Pointer)
	cssProvider       func() unsafe.Pointer
	loadCSS           func(unsafe.Pointer, string, int, unsafe.Pointer) int32
	applyCSS          func(unsafe.Pointer, unsafe.Pointer, uint32)
	stream            func(*byte, int, uintptr) unsafe.Pointer
	pixbuf            func(unsafe.Pointer, int32, int32, int32, unsafe.Pointer, unsafe.Pointer) unsafe.Pointer
	image             func(unsafe.Pointer, unsafe.Pointer)
	unref             func(unsafe.Pointer)
	style, toplevel   func(unsafe.Pointer) unsafe.Pointer
	width, height     func(unsafe.Pointer) int32
	renderBackground  func(unsafe.Pointer, unsafe.Pointer, float64, float64, float64, float64)
	addClass          func(unsafe.Pointer, string)
	removeClass       func(unsafe.Pointer, string)
	widgetName        func(unsafe.Pointer) string
	styleState        func(unsafe.Pointer) uint32
	styleColor        func(unsafe.Pointer, uint32, *[4]float64)
	accessible        func(unsafe.Pointer) unsafe.Pointer
	setName           func(unsafe.Pointer, string)
	setTooltip        func(unsafe.Pointer, string)
	setFocusVisible   func(unsafe.Pointer, int32)
	translate         func(string, string) string
	queueDraw         func(unsafe.Pointer)
	minimize          func(unsafe.Pointer)
	maximize          func(unsafe.Pointer)
	restore           func(unsafe.Pointer)
	close             func(unsafe.Pointer)
	maximized         func(unsafe.Pointer) int32
	sourceRGBA        func(unsafe.Pointer, float64, float64, float64, float64)
	lineWidth         func(unsafe.Pointer, float64)
	lineCap, lineJoin func(unsafe.Pointer, int32)
	moveTo, lineTo    func(unsafe.Pointer, float64, float64)
	rectangle         func(unsafe.Pointer, float64, float64, float64, float64)
	stroke            func(unsafe.Pointer)

	glyphSize, scrimDepth                          int
	callbacks                                      sync.Once
	clicked, pressed, draw, drawScrim, stateChange uintptr
}

func bindLinuxTitlebar(lib uintptr) *linuxTitlebar {
	t := new(linuxTitlebar)
	for name, dest := range map[string]any{
		"gtk_widget_get_display":                    &t.display,
		"gtk_widget_get_screen":                     &t.screen,
		"gtk_builder_new_from_string":               &t.builder,
		"gtk_builder_get_object":                    &t.object,
		"gtk_window_get_titlebar":                   &t.getTitlebar,
		"gtk_window_set_titlebar":                   &t.setTitlebar,
		"gtk_css_provider_new":                      &t.cssProvider,
		"gtk_css_provider_load_from_data":           &t.loadCSS,
		"gtk_style_context_add_provider_for_screen": &t.applyCSS,
		"g_memory_input_stream_new_from_data":       &t.stream,
		"gtk_stack_set_visible_child":               &t.showMark,
		"gtk_widget_add_tick_callback":              &t.addTick,
		"gtk_widget_remove_tick_callback":           &t.removeTick,
		"gdk_frame_clock_get_frame_time":            &t.frameTime,
		"cairo_curve_to":                            &t.curveTo, "cairo_close_path": &t.closePath, "cairo_fill": &t.fill,
		"gdk_pixbuf_new_from_stream_at_scale": &t.pixbuf,
		"gtk_image_set_from_pixbuf":           &t.image,
		"g_object_unref":                      &t.unref,
		"gtk_widget_get_style_context":        &t.style,
		"gtk_widget_get_allocated_width":      &t.width,
		"gtk_widget_get_allocated_height":     &t.height,
		"gtk_render_background":               &t.renderBackground,
		"gtk_widget_get_toplevel":             &t.toplevel,
		"gtk_style_context_add_class":         &t.addClass,
		"gtk_style_context_remove_class":      &t.removeClass,
		"gtk_widget_get_name":                 &t.widgetName,
		"gtk_style_context_get_state":         &t.styleState,
		"gtk_style_context_get_color":         &t.styleColor,
		"gtk_widget_get_accessible":           &t.accessible,
		"atk_object_set_name":                 &t.setName,
		"gtk_widget_set_tooltip_text":         &t.setTooltip,
		"gtk_window_set_focus_visible":        &t.setFocusVisible,
		"g_dgettext":                          &t.translate,
		"gtk_widget_queue_draw":               &t.queueDraw,
		"gtk_window_iconify":                  &t.minimize,
		"gtk_window_maximize":                 &t.maximize,
		"gtk_window_unmaximize":               &t.restore,
		"gtk_window_close":                    &t.close,
		"gtk_window_is_maximized":             &t.maximized,
		"cairo_set_source_rgba":               &t.sourceRGBA,
		"cairo_set_line_width":                &t.lineWidth,
		"cairo_set_line_cap":                  &t.lineCap,
		"cairo_set_line_join":                 &t.lineJoin,
		"cairo_move_to":                       &t.moveTo,
		"cairo_line_to":                       &t.lineTo,
		"cairo_rectangle":                     &t.rectangle,
		"cairo_stroke":                        &t.stroke,
	} {
		symbol, err := purego.Dlsym(lib, name)
		if err != nil {
			return nil // Keep system decorations if native support is missing.
		}
		purego.RegisterFunc(dest, symbol)
	}
	// GDK can be built without either backend. Do not require both symbols
	// just to install the caption on the backend that is actually in use.
	for _, name := range []string{"gdk_wayland_display_get_type", "gdk_x11_display_get_type"} {
		if symbol, err := purego.Dlsym(lib, name); err == nil {
			var displayType func() uintptr
			purego.RegisterFunc(&displayType, symbol)
			t.displayTypes = append(t.displayTypes, displayType)
		}
	}

	return t
}

func (t *linuxTitlebar) captionLabel(button unsafe.Pointer, label string) {
	text := t.translate("gtk30", label)
	t.setTooltip(button, text)
	t.setName(t.accessible(button), text)
}

func (t *linuxTitlebar) drawCaption(_, cr, button unsafe.Pointer) int32 {
	ctx := t.style(button)
	var color [4]float64
	t.styleColor(ctx, t.styleState(ctx), &color)
	t.sourceRGBA(cr, color[0], color[1], color[2], color[3])
	// Match the modal's Tabler-style 24-unit view box and 2-unit stroke.
	u := float64(t.glyphSize) / 24
	move := func(x, y float64) { t.moveTo(cr, u*x, u*y) }
	line := func(x, y float64) { t.lineTo(cr, u*x, u*y) }
	rect := func(x, y, size float64) { t.rectangle(cr, u*x, u*y, u*size, u*size) }
	t.lineWidth(cr, 2*u)
	t.lineCap(cr, 1)  // CAIRO_LINE_CAP_ROUND
	t.lineJoin(cr, 1) // CAIRO_LINE_JOIN_ROUND
	switch t.widgetName(button) {
	case "minimize":
		move(5, 12)
		line(19, 12)
	case "maximize":
		if t.maximized(t.toplevel(button)) != 0 {
			rect(5, 8, 10)
			move(9, 5)
			line(19, 5)
			line(19, 15)
		} else {
			rect(6, 6, 12)
		}
	case "close":
		move(18, 6)
		line(6, 18)
		move(6, 6)
		line(18, 18)
	}
	t.stroke(cr)
	return 1
}

func (t *linuxTitlebar) initCallbacks() {
	// GtkButton emits pressed from its pointer gesture. Keyboard activation
	// goes straight to clicked, leaving GTK's visible keyboard focus intact.
	t.pressed = purego.NewCallback(func(_, window unsafe.Pointer) {
		t.setFocusVisible(window, 0)
		t.queueDraw(t.getTitlebar(window))
	})
	t.clicked = purego.NewCallback(func(button, window unsafe.Pointer) {
		switch t.widgetName(button) {
		case "minimize":
			t.minimize(window)
		case "maximize":
			if t.maximized(window) != 0 {
				t.restore(window)
			} else {
				t.maximize(window)
			}
		case "close":
			t.close(window) // Emits the same close event consumed by the tray hook.
		}
	})
	t.draw = purego.NewCallback(t.drawCaption)
	t.tickMark = purego.NewCallback(t.advanceMark)
	t.drawMark = purego.NewCallback(t.drawLoadingMark)
	t.drawScrim = purego.NewCallback(func(widget, cr, _ unsafe.Pointer) int32 {
		t.renderBackground(t.style(widget), cr, 0, 0, float64(t.width(widget)), float64(t.height(widget)))
		return 1
	})
	t.stateChange = purego.NewCallback(func(window, _ unsafe.Pointer, button unsafe.Pointer) int32 {
		label := "Maximize"
		if t.maximized(window) != 0 {
			label = "Restore"
		}
		t.captionLabel(button, label)
		t.queueDraw(button)
		return 0
	})
}

// Scale the visible mark without its transparent padding.
var captionMarkPNG = sync.OnceValue(func() []byte {
	icon, err := png.Decode(bytes.NewReader(vistaIcon))
	if err != nil {
		return vistaIcon
	}
	var visible image.Rectangle
	for y := icon.Bounds().Min.Y; y < icon.Bounds().Max.Y; y++ {
		for x := icon.Bounds().Min.X; x < icon.Bounds().Max.X; x++ {
			if _, _, _, alpha := icon.At(x, y).RGBA(); alpha != 0 {
				visible = visible.Union(image.Rect(x, y, x+1, y+1))
			}
		}
	}
	crop, ok := icon.(interface {
		SubImage(image.Rectangle) image.Image
	})
	if !ok || visible.Empty() || visible == icon.Bounds() {
		return vistaIcon
	}
	var out bytes.Buffer
	if err := png.Encode(&out, crop.SubImage(visible)); err != nil {
		return vistaIcon
	}
	return out.Bytes()
})

func (g *linuxGTKAPI) installTitlebar(window unsafe.Pointer, dark bool) bool {
	t := g.titlebar
	if t == nil || window == nil {
		return false
	}
	display := t.display(window)
	if display == nil || !slices.ContainsFunc(t.displayTypes, func(displayType func() uintptr) bool {
		return g.isA(display, displayType()) != 0
	}) {
		return false
	}
	style, err := web.WindowCaptionStyle()
	if err != nil {
		return false
	}
	provider := t.cssProvider()
	defer t.unref(provider)
	if t.loadCSS(provider, quietTitlebarCSS(style), -1, nil) == 0 {
		return false
	}
	t.applyCSS(t.screen(window), provider, 600) // GTK_STYLE_PROVIDER_PRIORITY_APPLICATION
	t.glyphSize = style.Glyph
	builder := t.builder(fmt.Sprintf(quietTitlebar, fmt.Sprintf(quietButton, "minimize", style.Glyph),
		fmt.Sprintf(quietButton, "maximize", style.Glyph), fmt.Sprintf(quietButton, "close", style.Glyph), style.TitleSize), -1)
	defer t.unref(builder)
	// The cached bytes live for the process and are read synchronously.
	mark := captionMarkPNG()
	stream := t.stream(unsafe.SliceData(mark), len(mark), 0)
	defer t.unref(stream)
	if icon := t.pixbuf(stream, int32(style.TitleSize), int32(style.TitleSize), 1, nil, nil); icon != nil {
		t.image(t.object(builder, "mark"), icon)
		t.unref(icon)
	}
	t.callbacks.Do(t.initCallbacks)
	t.markStack, t.markIdle, t.markMotion = t.object(builder, "mark-stack"), t.object(builder, "mark"), t.object(builder, "mark-motion")
	t.markTick = 0
	t.showMark(t.markStack, t.markIdle)
	g.connect(t.markMotion, "draw", t.drawMark, nil, 0, 0)
	for _, action := range []struct{ id, label string }{{"minimize", "Minimize"}, {"maximize", "Maximize"}, {"close", "Close"}} {
		button := t.object(builder, action.id)
		t.captionLabel(button, action.label)
		g.connect(button, "pressed", t.pressed, window, 0, 0)
		g.connect(button, "clicked", t.clicked, window, 0, 0)
		g.connect(t.object(builder, action.id+"-icon"), "draw", t.draw, button, 0, 0)
	}
	// Pass-through keeps the native drag region and window actions unchanged.
	g.connect(t.object(builder, "scrim"), "draw", t.drawScrim, nil, 0, 0)
	// The home window is still hidden. GTK requests client-side decorations
	// on first map, including suppression of the X11 window-manager frame.
	// Keep GtkWindow decorated so GTK owns caption gestures and resize grips.
	t.setTitlebar(window, t.object(builder, "chrome"))
	g.connect(window, "window-state-event", t.stateChange, t.object(builder, "maximize"), 0, 1) // G_CONNECT_AFTER
	t.scrimDepth = 0
	t.updateAppearance(window, dark, 0)
	return true
}

func (t *linuxTitlebar) updateAppearance(window unsafe.Pointer, dark bool, depth int) {
	bar := t.getTitlebar(window)
	if bar == nil {
		return
	}
	ctx := t.style(bar)
	if dark {
		t.addClass(ctx, "vista-dark")
	} else {
		t.removeClass(ctx, "vista-dark")
	}
	if depth == t.scrimDepth {
		return
	}
	if depth > t.scrimDepth {
		t.addClass(ctx, "vista-scrim-enter")
	} else {
		t.removeClass(ctx, "vista-scrim-enter")
	}
	if t.scrimDepth != 0 {
		t.removeClass(ctx, fmt.Sprintf("vista-scrims-%d", t.scrimDepth))
	}
	if depth != 0 {
		t.addClass(ctx, fmt.Sprintf("vista-scrims-%d", depth))
	}
	t.scrimDepth = depth
}
