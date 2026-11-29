package main

import (
	"path/filepath"
	"testing"

	"github.com/wailsapp/wails/v3/pkg/application"
)

func TestPresentationRoundTrip(t *testing.T) {
	path := filepath.Join(t.TempDir(), "presentation.json")
	p := presentation{Width: 870, Height: 620, Maximised: true, Locale: "zh-CN"}
	if err := writePresentation(path, p); err != nil {
		t.Fatal(err)
	}
	if got := loadPresentation(path); got != p {
		t.Fatalf("saved state = %+v", got)
	}
	opts := p.options(windowOptions())
	if opts.Width != 870 || opts.Height != 620 || opts.StartState != application.WindowStateMaximised {
		t.Fatalf("restored options = %+v", opts)
	}
	if got := trayLanguage("zh-HK"); got != "zh-TW" {
		t.Fatalf("catalog = %q", got)
	}
}
