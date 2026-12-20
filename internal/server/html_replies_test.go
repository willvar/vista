package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestAgentSettingsHTMLReplies(t *testing.T) {
	app := &App{configDir: t.TempDir()}
	if err := os.Chmod(app.configDir, 0700); err != nil {
		t.Fatal(err)
	}
	request := func(method, body string, status int) *httptest.ResponseRecorder {
		t.Helper()
		w := httptest.NewRecorder()
		app.agentSettings(w, httptest.NewRequest(method, "/api/agent-settings", strings.NewReader(body)))
		if w.Code != status {
			t.Fatalf("%s %q: HTTP %d, want %d: %s", method, body, w.Code, status, w.Body)
		}
		return w
	}
	read := func(enabled, delegation, titles bool, instructions string) agentSettingsState {
		t.Helper()
		w := request(http.MethodGet, "", http.StatusOK)
		var got struct {
			HTMLReplies       *bool  `json:"htmlReplies"`
			Version           string `json:"version"`
			DelegationEnabled *bool  `json:"delegationEnabled"`
			AutomaticTitles   bool   `json:"automaticTitles"`
			Instructions      string `json:"instructions"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || got.HTMLReplies == nil || *got.HTMLReplies != enabled ||
			got.DelegationEnabled == nil || *got.DelegationEnabled != delegation || got.AutomaticTitles != titles || got.Instructions != instructions || got.Version == "" {
			t.Fatalf("unexpected settings: %s (%v)", w.Body, err)
		}
		return agentSettingsState{DelegationEnabled: delegation, HTMLReplies: enabled, Version: got.Version}
	}

	read(false, true, true, "")
	request(http.MethodPut, `{"instructions":"Keep this instruction.","expectedSha256":"missing","automaticTitles":false}`, http.StatusOK)
	before := app.updates.snapshot()
	if before.Revisions["agent-settings"] != 0 {
		t.Fatal("other settings published a reply-preference change")
	}
	on := request(http.MethodPut, `{"htmlReplies":true}`, http.StatusOK)
	var saved agentSettingsState
	if err := json.Unmarshal(on.Body.Bytes(), &saved); err != nil || saved != read(true, true, false, "Keep this instruction.") {
		t.Fatalf("commit acknowledgement did not match persisted preference: %s (%v)", on.Body, err)
	}
	point, err := app.stateUpdateScoped(t.Context(), "", before, map[string]bool{"agent-settings": true}, nil)
	if err != nil || point.AgentSettings == nil || *point.AgentSettings != saved || point.Revisions["agent-settings"] != 1 {
		t.Fatalf("missing committed preference push: %+v (%v)", point, err)
	}
	data, err := json.Marshal(point.AgentSettings)
	if err != nil || string(data) != `{"delegationEnabled":true,"htmlReplies":true,"version":"`+saved.Version+`"}` {
		t.Fatalf("unexpected shared settings payload: %s (%v)", data, err)
	}
	if point, err := app.stateUpdateScoped(t.Context(), "", before, map[string]bool{}, nil); err != nil || point.AgentSettings != nil || point.Revisions["agent-settings"] != 1 {
		t.Fatalf("unsubscribed view got more than the revision: %+v (%v)", point, err)
	}
	disabled := request(http.MethodPut, `{"delegationEnabled":false,"automaticTitles":true}`, http.StatusOK)
	if err := json.Unmarshal(disabled.Body.Bytes(), &saved); err != nil || saved != read(true, false, true, "Keep this instruction.") {
		t.Fatalf("delegation acknowledgement: %s (%v)", disabled.Body, err)
	}
	point, err = app.stateUpdateScoped(t.Context(), "", point, map[string]bool{"agent-settings": true}, nil)
	if err != nil || point.AgentSettings == nil || *point.AgentSettings != saved || point.Revisions["agent-settings"] != 2 {
		t.Fatalf("disabling delegation did not publish false: %+v (%v)", point, err)
	}
	for _, value := range []string{`null`, `0`, `"false"`, `{}`, `[]`} {
		body := instructionVersionBody(t, app.configDir, `{"instructions":"Do not write this.","delegationEnabled":true,"htmlReplies":`+value+`}`)
		w := request(http.MethodPut, body, http.StatusBadRequest)
		if !strings.Contains(w.Body.String(), "htmlReplies must be a boolean") {
			t.Fatalf("wrong validation error: %s", w.Body)
		}
	}
	if current := read(true, false, true, "Keep this instruction."); current != saved {
		t.Fatalf("invalid PUT changed the preference or revision: %+v", current)
	}
	stale := app.updates.snapshot()
	request(http.MethodPut, `{"htmlReplies":false}`, http.StatusOK)
	if err := app.addStateSnapshots(t.Context(), "", &stale, before); err != nil || stale.AgentSettings != nil {
		t.Fatalf("a stale revision carried the new preference: %+v (%v)", stale.AgentSettings, err)
	}
	off := read(false, false, true, "Keep this instruction.")
	point, err = app.stateUpdateScoped(t.Context(), "", point, map[string]bool{"agent-settings": true}, nil)
	if err != nil || point.AgentSettings == nil || *point.AgentSettings != off || point.Revisions["agent-settings"] != 3 {
		t.Fatalf("turning off did not publish false: %+v (%v)", point, err)
	}
}
