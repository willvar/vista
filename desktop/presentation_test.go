package main

import (
	"path/filepath"
	"testing"

	"github.com/wailsapp/wails/v3/pkg/application"
)

func TestPresentationRoundTrip(t *testing.T) {
	path := filepath.Join(t.TempDir(), "presentation.json")
	p := presentation{Width: 870, Height: 620, Maximised: true, Locale: "zh-CN", TrayMode: "dark"}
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

func TestPresentationAppearanceReport(t *testing.T) {
	d := &desktop{presentationPath: filepath.Join(t.TempDir(), "presentation.json")}
	for _, step := range []struct {
		query, mode string
		dark        bool
	}{
		{"appearance=dark&scrims=2&working=1&mode=dark", "dark", true},
		{"appearance=light", "dark", true}, // An older caption does not change the tray.
		{"appearance=light&mode=light", "light", false},
		{"appearance=light&mode=system", "system", false},
		{"appearance=dark&mode=system", "system", true},
	} {
		report, ok := parsePresentationReport(step.query)
		if !ok {
			t.Fatalf("rejected %q", step.query)
		}
		d.applyPresentation("en", report)
		if got := loadPresentation(d.presentationPath).TrayMode; got != step.mode || d.tray.dark != step.dark {
			t.Fatalf("%q: saved mode %q, dark artwork %v", step.query, got, d.tray.dark)
		}
	}
	for _, query := range []string{
		"&mode=system", "appearance=dark&mode=light", "appearance=dark&mode=",
		"appearance=light&mode=system&mode=light", "appearance=dark&mode=unknown",
		"appearance=dark&scrims=17&mode=dark", "appearance=light&working=2&mode=light",
	} {
		if _, ok := parsePresentationReport(query); ok {
			t.Errorf("accepted invalid report %q", query)
		}
	}
}
