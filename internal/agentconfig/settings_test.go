package agentconfig

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"vista/internal/configstore"
)

func TestDelegationSettingsRoundTrip(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if got, err := ReadSettings(dir); err != nil || !got.DelegationEnabled {
		t.Fatalf("default delegation settings: %+v, %v", got, err)
	}
	if err := Write(dir, "Keep these global instructions."); err != nil {
		t.Fatal(err)
	}
	for _, enabled := range []bool{false, true} {
		if err := WriteSettings(dir, Settings{DelegationEnabled: enabled}); err != nil {
			t.Fatal(err)
		}
		if got, err := ReadSettings(dir); err != nil || got.DelegationEnabled != enabled {
			t.Fatalf("saved delegation setting %v: %+v, %v", enabled, got, err)
		}
	}
	if info, err := os.Stat(filepath.Join(dir, configstore.Filename)); err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("settings file permissions: %v, %v", info, err)
	}
	if got, err := Read(dir); err != nil || got != "Keep these global instructions." {
		t.Fatalf("settings changed instructions: %q, %v", got, err)
	}
	if err := Write(dir, ""); err != nil {
		t.Fatal(err)
	}
	if got, err := ReadSettings(dir); err != nil || !got.DelegationEnabled {
		t.Fatalf("clearing instructions changed delegation settings: %+v, %v", got, err)
	}
}

func TestDelegationSettingsRejectCorruptFile(t *testing.T) {
	for _, body := range []string{`{}`, `null`, `{"delegationEnabled":null}`, `{"delegationEnabled":"true"}`, `{"delegationEnabled":0}`, `{"delegationDepth":1,"delegationEnabled":false}`, `{"delegationDepth":-1}`, `{"delegationDepth":null}`, `{"delegationDepth":9}`, `{"delegationDepth":"2"}`, `{"delegationDepth":1.5}`, `{"delegationDepth":2,"other":true}`, `{"delegationDepth":2}{}`} {
		t.Run(body, func(t *testing.T) {
			dir := t.TempDir()
			if err := os.Chmod(dir, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, configstore.Filename), []byte(`{"version":2,"agent":`+body+`}`), 0600); err != nil {
				t.Fatal(err)
			}
			if settings, err := ReadSettings(dir); err == nil {
				t.Fatalf("corrupt file accepted: %+v", settings)
			}
		})
	}
}

func TestLegacyDelegationPreferenceMigratesOnlyOnWrite(t *testing.T) {
	for _, tc := range []struct {
		old     string
		enabled bool
	}{
		{`{"delegationDepth":0,"htmlReplies":true}`, false},
		{`{"delegationDepth":1,"htmlReplies":true}`, true},
		{`{"delegationDepth":8,"htmlReplies":true}`, true},
	} {
		dir := t.TempDir()
		if err := os.Chmod(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := configstore.Write(dir, configstore.Agent, []byte(tc.old)); err != nil {
			t.Fatal(err)
		}
		before, _, err := configstore.Read(dir, configstore.Agent)
		if err != nil {
			t.Fatal(err)
		}
		if got, err := ReadSettings(dir); err != nil || got.DelegationEnabled != tc.enabled || !got.HTMLReplies || !got.AutomaticTitles {
			t.Fatalf("legacy read: %+v, %v", got, err)
		}
		if data, _, err := configstore.Read(dir, configstore.Agent); err != nil || !bytes.Equal(before, data) {
			t.Fatalf("read changed old document: %s, %v", data, err)
		}
		no := false
		updated, err := UpdateSettings(dir, nil, &no, nil)
		if err != nil || updated.DelegationEnabled != tc.enabled || updated.AutomaticTitles || !updated.HTMLReplies {
			t.Fatalf("migration: %+v, %v", updated, err)
		}
		if saved, err := ReadSettings(dir); err != nil || saved != updated {
			t.Fatalf("migrated snapshot: %+v, %v", saved, err)
		}
		if data, _, err := configstore.Read(dir, configstore.Agent); err != nil || bytes.Contains(data, []byte("delegationDepth")) || !bytes.Contains(data, []byte("delegationEnabled")) {
			t.Fatalf("noncanonical migrated document: %s, %v", data, err)
		}
	}
}

func TestDelegationSettingsRequirePrivateDirectory(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := WriteSettings(dir, Settings{DelegationEnabled: true}); err == nil {
		t.Fatal("non-private configuration directory accepted")
	}
}
