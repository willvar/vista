// Package testcatalog supplies recorded metadata to offline protocol and
// selection tests. Production processes load only downloaded catalogs.
package testcatalog

import (
	_ "embed"
	"os"
	"path/filepath"
	"testing"

	modelcfg "vista/internal/model"
)

//go:embed testdata/model-catalog.json
var baseline []byte

func WriteBaseline(dir string) error {
	return os.WriteFile(filepath.Join(dir, "model-catalog.json"), baseline, 0600)
}

func LoadBaseline(load func(string) error) error {
	dir, err := os.MkdirTemp("", "vista-test-catalog-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	if err := WriteBaseline(dir); err != nil {
		return err
	}
	return load(dir)
}

// Install loads the recorded models.dev snapshot into a test directory.
func Install(t *testing.T, load func(string) error) {
	t.Helper()
	dir := t.TempDir()
	if err := WriteBaseline(dir); err != nil {
		t.Fatal(err)
	}
	if err := load(dir); err != nil {
		t.Fatal(err)
	}
}

// LiveEfforts supplies explicit mock provider capabilities for a request test.
func LiveEfforts(values ...string) *modelcfg.ReasoningCapabilities {
	return &modelcfg.ReasoningCapabilities{Supported: true, Options: []modelcfg.ReasoningOption{{Type: "effort", Values: values}}}
}
