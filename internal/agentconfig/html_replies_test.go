package agentconfig

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"vista/internal/configstore"
)

func TestHTMLRepliesDefaultsAndMigration(t *testing.T) {
	for _, tc := range []struct {
		name, file, body string
		want             Settings
	}{
		{"fresh", "", "", Settings{DelegationEnabled: true, AutomaticTitles: true}},
		{"legacy file", "agent-settings.json", `{"delegationDepth":3,"automaticTitles":false}`, Settings{DelegationEnabled: true}},
		{"v1 document", configstore.Filename, `{"version":1,"agent":{"delegationDepth":0}}`, Settings{DelegationEnabled: false, AutomaticTitles: true}},
		{"v2 document", configstore.Agent, `{"delegationDepth":2,"automaticTitles":false}`, Settings{DelegationEnabled: true}},
		{"migration keeps explicit preference", "agent-settings.json", `{"delegationDepth":3,"automaticTitles":false,"htmlReplies":true}`, Settings{DelegationEnabled: true, HTMLReplies: true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			if err := os.Chmod(dir, 0700); err != nil {
				t.Fatal(err)
			}
			switch tc.file {
			case "": // No settings yet.
			case configstore.Agent:
				if err := configstore.Write(dir, configstore.Agent, []byte(tc.body)); err != nil {
					t.Fatal(err)
				}
			default:
				if err := os.WriteFile(filepath.Join(dir, tc.file), []byte(tc.body), 0600); err != nil {
					t.Fatal(err)
				}
				if err := configstore.Migrate(dir); err != nil {
					t.Fatal(err)
				}
			}
			if got, err := ReadSettings(dir); err != nil || got != tc.want {
				t.Fatalf("defaults or stored settings changed: got %+v, %v; want %+v", got, err, tc.want)
			}
			delegation := !tc.want.DelegationEnabled
			if _, err := UpdateSettings(dir, &delegation, nil, nil); err != nil {
				t.Fatal(err)
			}
			data, _, err := configstore.Read(dir, configstore.Agent)
			if err != nil || bytes.Contains(data, []byte(`"htmlReplies"`)) != tc.want.HTMLReplies {
				t.Fatalf("unrelated update added or removed the preference: %s, %v", data, err)
			}
			for _, enabled := range []bool{true, false} {
				if _, err := UpdateSettings(dir, nil, nil, &enabled); err != nil {
					t.Fatal(err)
				}
				want := Settings{DelegationEnabled: delegation, AutomaticTitles: tc.want.AutomaticTitles, HTMLReplies: enabled}
				if got, err := ReadSettings(dir); err != nil || got != want {
					t.Fatalf("partial update: got %+v, %v; want %+v", got, err, want)
				}
			}
			data, _, err = configstore.Read(dir, configstore.Agent)
			if err != nil || !bytes.Contains(data, []byte(`"htmlReplies":false`)) {
				t.Fatalf("explicit false was not stored: %s, %v", data, err)
			}
		})
	}
}

func TestHTMLRepliesRejectsInvalidStoredValues(t *testing.T) {
	for _, value := range []string{`null`, `0`, `"true"`, `{}`, `[]`} {
		_, err := decodeSettings([]byte(`{"delegationDepth":1,"htmlReplies":`+value+`}`), true)
		if err == nil || !strings.Contains(err.Error(), "htmlReplies must be a boolean") {
			t.Errorf("unexpected validation for %s: %v", value, err)
		}
	}
}
