package main

import (
	"encoding/xml"
	"strconv"
	"strings"
	"time"
	"unsafe"

	"vista/web"
)

type captionMotion struct {
	view   [4]float64
	ink    [3]float64
	frames [][]float64
	period int64 // Frame clock uses microseconds.
}

// The shared SVG uses an absolute move followed by cubic curves. Read its
// sampled paths rather than maintaining a second set of shapes for GTK.
func readCaptionMotion() *captionMotion {
	var asset struct {
		ViewBox string `xml:"viewBox,attr"`
		Path    struct {
			Fill    string `xml:"fill,attr"`
			Animate struct {
				Duration string `xml:"dur,attr"`
				Values   string `xml:"values,attr"`
			} `xml:"animate"`
		} `xml:"path"`
	}
	if xml.Unmarshal([]byte(web.ActivitySVG), &asset) != nil {
		return nil
	}
	duration, err := time.ParseDuration(asset.Path.Animate.Duration)
	if err != nil || duration < time.Millisecond {
		return nil
	}
	color, err := strconv.ParseUint(strings.TrimPrefix(asset.Path.Fill, "#"), 16, 24)
	if err != nil {
		return nil
	}
	loop := &captionMotion{period: duration.Microseconds(), ink: [3]float64{float64(color>>16) / 255, float64(color>>8&255) / 255, float64(color&255) / 255}}
	numbers := func(raw string) []float64 {
		fields := strings.Fields(raw)
		values := make([]float64, len(fields))
		for i, text := range fields {
			value, err := strconv.ParseFloat(text, 64)
			if err != nil {
				return nil
			}
			values[i] = value
		}
		return values
	}
	view := numbers(asset.ViewBox)
	if len(view) != 4 || view[2] <= 0 || view[3] <= 0 {
		return nil
	}
	copy(loop.view[:], view)
	commands := strings.NewReplacer("M", " ", "C", " ", "Z", " ")
	for _, path := range strings.Split(asset.Path.Animate.Values, ";") {
		frame := numbers(commands.Replace(path))
		if len(frame) < 8 || (len(frame)-2)%6 != 0 {
			return nil
		}
		loop.frames = append(loop.frames, frame)
	}
	return loop
}

func (t *linuxTitlebar) updateLoading(working bool) {
	if t.markStack == nil || working == (t.markTick != 0) {
		return
	}
	if !working {
		t.removeTick(t.markMotion, t.markTick)
		t.markTick = 0
		t.showMark(t.markStack, t.markIdle)
		return
	}
	if t.motion == nil {
		t.motion = readCaptionMotion()
		if t.motion == nil {
			return
		}
	}
	t.markStart, t.markFrame = 0, 0
	t.showMark(t.markStack, t.markMotion)
	// GTK advances the clock only while this widget is mapped. An idle or
	// hidden window does not schedule animation paints.
	t.markTick = t.addTick(t.markMotion, t.tickMark, nil, 0)
}

func (t *linuxTitlebar) advanceMark(widget, clock, _ unsafe.Pointer) int32 {
	now := t.frameTime(clock)
	if t.markStart == 0 {
		t.markStart = now
	}
	// Keep the shared SVG's timing; don't repaint unchanged display frames.
	index := int((now - t.markStart) % t.motion.period * int64(len(t.motion.frames)-1) / t.motion.period)
	if index != t.markFrame {
		t.markFrame = index
		t.queueDraw(widget)
	}
	return 1
}

func (t *linuxTitlebar) drawLoadingMark(widget, cr, _ unsafe.Pointer) int32 {
	if t.motion == nil {
		return 1
	}
	m := t.motion
	frame := m.frames[t.markFrame]
	w, h := float64(t.width(widget)), float64(t.height(widget))
	scale := min(w/m.view[2], h/m.view[3])
	x := func(v float64) float64 { return (w-m.view[2]*scale)/2 + (v-m.view[0])*scale }
	y := func(v float64) float64 { return (h-m.view[3]*scale)/2 + (v-m.view[1])*scale }
	t.sourceRGBA(cr, m.ink[0], m.ink[1], m.ink[2], 1)
	t.moveTo(cr, x(frame[0]), y(frame[1]))
	for i := 2; i < len(frame); i += 6 {
		t.curveTo(cr, x(frame[i]), y(frame[i+1]), x(frame[i+2]), y(frame[i+3]), x(frame[i+4]), y(frame[i+5]))
	}
	t.closePath(cr)
	t.fill(cr)
	return 1
}
