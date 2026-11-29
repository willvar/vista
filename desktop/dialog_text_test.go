package main

import (
	"net/url"
	"strings"
	"testing"
)

func TestTrayDialogLanguage(t *testing.T) {
	for lang := range trayLocales {
		text, ok := trayDialogLocales[lang]
		if !ok || text.readFailed == "" || text.actionFailed == "" {
			t.Fatalf("missing native dialog translations for %s", lang)
		}
	}
	d := desktop{presentation: presentation{Locale: "zh-CN"}}
	base, _ := url.Parse("http://127.0.0.1:5187/")
	if text := d.dialogText().status(base, serviceStatus{}); !strings.Contains(text, "运行时长") || strings.Contains(text, "Uptime") {
		t.Fatal(text)
	}
}
