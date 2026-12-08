package web

import (
	_ "embed"
	"fmt"
	"strconv"
	"strings"
)

// Native window chrome shares the desktop Modal header and button tokens.
//
//go:embed src/ui/tokens.css
var uiTokens string

//go:embed src/brand/activity.svg
var ActivitySVG string

type CaptionPalette struct{ Muted, Text, Hover, Accent, Scrim, Surface, BorderSubtle string }

type CaptionStyle struct {
	TitleSize, TitleWeight, PaddingBlock, PaddingInline int
	Button, Glyph, Radius                               int
	Light, Dark                                         CaptionPalette
}

func captionDeclarations(selector string) map[string]string {
	_, rules, _ := strings.Cut(uiTokens, selector+" {")
	block, _, _ := strings.Cut(rules, "}")
	decl := make(map[string]string)
	for _, line := range strings.Split(block, ";") {
		if key, value, ok := strings.Cut(strings.TrimSpace(line), ":"); ok {
			decl[key] = strings.TrimSpace(value)
		}
	}
	return decl
}

// WindowCaptionStyle reads the shared literal logical-pixel and hex color tokens.
// This keeps native layout independent of WebView startup and navigation.
func WindowCaptionStyle() (CaptionStyle, error) {
	var style CaptionStyle
	light := captionDeclarations(":root")
	for key, target := range map[string]*int{
		"--modal-title-size": &style.TitleSize, "--button-icon-size": &style.Button,
		"--modal-header-padding-block": &style.PaddingBlock, "--modal-header-padding-inline": &style.PaddingInline,
		"--button-icon-glyph-size": &style.Glyph, "--control-radius": &style.Radius,
	} {
		value, px := strings.CutSuffix(light[key], "px")
		n, err := strconv.Atoi(value)
		if !px || err != nil || n < 1 || n > 256 {
			return CaptionStyle{}, fmt.Errorf("invalid native caption size token %s", key)
		}
		*target = n
	}
	weight, err := strconv.Atoi(light["--modal-title-weight"])
	if err != nil || weight < 100 || weight > 900 || weight%100 != 0 {
		return CaptionStyle{}, fmt.Errorf("invalid native caption weight token --modal-title-weight")
	}
	style.TitleWeight = weight
	for _, theme := range []struct {
		tokens  map[string]string
		palette *CaptionPalette
	}{{light, &style.Light}, {captionDeclarations(":root[data-theme='dark']"), &style.Dark}} {
		for key, target := range map[string]*string{
			"--muted": &theme.palette.Muted, "--text": &theme.palette.Text,
			"--hover": &theme.palette.Hover, "--accent": &theme.palette.Accent, "--scrim": &theme.palette.Scrim,
			"--surface": &theme.palette.Surface, "--border-subtle": &theme.palette.BorderSubtle,
		} {
			value := theme.tokens[key]
			hex, ok := strings.CutPrefix(value, "#")
			validLength := len(hex) == 8 && (key == "--scrim" || key == "--border-subtle") ||
				key != "--scrim" && (len(hex) == 3 || len(hex) == 6)
			if _, err := strconv.ParseUint(hex, 16, 32); !ok || err != nil || !validLength {
				return CaptionStyle{}, fmt.Errorf("invalid native caption color token %s", key)
			}
			*target = value
		}
	}
	return style, nil
}
