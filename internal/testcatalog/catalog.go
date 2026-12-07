// Package testcatalog supplies recorded metadata to offline protocol and
// selection tests. Production processes load only downloaded catalogs.
package testcatalog

import (
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	modelcfg "vista/internal/model"
)

//go:embed testdata/omp-models.json
var baseline []byte

//go:embed testdata/reasoning.json
var reasoning []byte

func WriteBaseline(dir string) error {
	return os.WriteFile(filepath.Join(dir, "omp-models.json"), baseline, 0600)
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

// Install adds recorded models.dev controls to the OMP baseline for tests that
// exercise explicit reasoning metadata.
func Install(t *testing.T, load func(string) error) {
	t.Helper()
	var catalog map[string]json.RawMessage
	if err := json.Unmarshal(baseline, &catalog); err != nil {
		t.Fatal(err)
	}
	var rows map[string]map[string]json.RawMessage
	if err := json.Unmarshal(reasoning, &rows); err != nil {
		t.Fatal(err)
	}
	normalized, _ := json.Marshal(rows)
	digest := sha256.Sum256(normalized)
	count := 0
	for _, models := range rows {
		count += len(models)
	}
	catalog["modelsDev"], _ = json.Marshal(struct {
		Schema     int                                   `json:"schema"`
		Revision   string                                `json:"revision"`
		ModelCount int                                   `json:"modelCount"`
		Providers  map[string]map[string]json.RawMessage `json:"providers"`
	}{1, hex.EncodeToString(digest[:]), count, rows})
	data, _ := json.Marshal(catalog)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "omp-models.json"), data, 0600); err != nil {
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
