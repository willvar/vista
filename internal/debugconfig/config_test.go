package debugconfig

import (
	"os"
	"testing"

	"vista/internal/configstore"
)

func TestDebugConfigRoundTripAndValidation(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	cfg, err := Read(dir)
	if err != nil || cfg.Enabled {
		t.Fatalf("default read = %+v, %v", cfg, err)
	}
	if _, err := Save(dir, Config{Enabled: true, Revision: cfg.Revision}); err != nil {
		t.Fatalf("write enabled: %v", err)
	}
	cfg, err = Read(dir)
	if err != nil || !cfg.Enabled {
		t.Fatalf("read enabled = %+v, %v", cfg, err)
	}
	if _, err := Save(dir, Config{Enabled: false, Revision: cfg.Revision}); err != nil {
		t.Fatalf("write disabled: %v", err)
	}
	cfg, err = Read(dir)
	if err != nil || cfg.Enabled {
		t.Fatalf("read disabled = %+v, %v", cfg, err)
	}
	if err := configstore.Write(dir, configstore.Debug, []byte(`{"enabled":true,"extra":1}`)); err != nil {
		t.Fatalf("write invalid raw: %v", err)
	}
	if _, err := Read(dir); err == nil {
		t.Fatal("expected unknown field error")
	}
	if err := configstore.Write(dir, configstore.Debug, []byte(`{}`)); err != nil {
		t.Fatalf("write missing enabled: %v", err)
	}
	if _, err := Read(dir); err == nil {
		t.Fatal("expected missing enabled error")
	}
}
