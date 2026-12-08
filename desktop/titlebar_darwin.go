package main

import (
	"math"
	"unsafe"

	"github.com/ebitengine/purego/objc"
)

type macCaptionRect struct {
	Origin struct{ X, Y float64 }
	Size   struct{ Width, Height float64 }
}

// Align the wordmark to AppKit's real button row, without moving the controls
// outside their native hit-test area. Coordinates are in Cocoa points.
func macCaptionScript(window unsafe.Pointer, origin string) string {
	win := objc.ID(uintptr(window))
	geometry := func(kind uint) macCaptionRect {
		button := sendMac(win, "standardWindowButton:", kind)
		if button == 0 {
			return macCaptionRect{}
		}
		bounds := objc.Send[macCaptionRect](button, objc.RegisterName("bounds"))
		return objc.Send[macCaptionRect](button, objc.RegisterName("convertRect:toView:"), bounds, objc.ID(0))
	}
	close, zoom := geometry(0), geometry(2)
	windowFrame := objc.Send[macCaptionRect](win, objc.RegisterName("frame"))
	center := windowFrame.Size.Height - close.Origin.Y - close.Size.Height/2
	leading := zoom.Origin.X + zoom.Size.Width + 22
	if close.Size.Height <= 0 || center < 14 || center > 59 || math.IsNaN(center) {
		center = 36.5
	}
	if leading < 84 || leading > 160 || math.IsNaN(leading) {
		leading = 96
	}
	return desktopCaptionScript("_vistaMacCaption", origin, map[string]any{"leading": leading, "center": center})
}
