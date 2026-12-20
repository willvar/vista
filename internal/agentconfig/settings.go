package agentconfig

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"

	"vista/internal/configstore"
)

// MaxDelegationDepth is a runtime and persisted-record safety bound, not a preference.
const MaxDelegationDepth = 8

type Settings struct {
	DelegationEnabled bool `json:"delegationEnabled"`
	AutomaticTitles   bool `json:"automaticTitles"`
	HTMLReplies       bool `json:"htmlReplies"`
}

// Preserve the distinction between omitted and explicitly saved preferences.
type storedSettings struct {
	DelegationEnabled bool  `json:"delegationEnabled"`
	AutomaticTitles   *bool `json:"automaticTitles,omitempty"`
	HTMLReplies       *bool `json:"htmlReplies,omitempty"`
}

func (s storedSettings) resolved() Settings {
	return Settings{
		DelegationEnabled: s.DelegationEnabled,
		AutomaticTitles:   s.AutomaticTitles == nil || *s.AutomaticTitles,
		HTMLReplies:       s.HTMLReplies != nil && *s.HTMLReplies,
	}
}

func ReadSettings(dir string) (Settings, error) {
	data, exists, err := configstore.Read(dir, configstore.Agent)
	if err != nil {
		return Settings{}, err
	}
	saved, err := decodeSettings(data, exists)
	if err != nil {
		return Settings{}, err
	}
	return saved.resolved(), nil
}

// OptionalBool rejects explicit null instead of treating it as an omitted edit.
func OptionalBool(field string, data json.RawMessage) (*bool, error) {
	if len(data) == 0 {
		return nil, nil
	}
	var value *bool
	if err := json.Unmarshal(data, &value); err != nil || value == nil {
		return nil, fmt.Errorf("%s must be a boolean", field)
	}
	return value, nil
}

func decodeSettings(data []byte, exists bool) (storedSettings, error) {
	if !exists {
		return storedSettings{DelegationEnabled: true}, nil
	}
	var input struct {
		DelegationEnabled json.RawMessage `json:"delegationEnabled"`
		LegacyDepth       json.RawMessage `json:"delegationDepth"`
		AutomaticTitles   json.RawMessage `json:"automaticTitles"`
		HTMLReplies       json.RawMessage `json:"htmlReplies"`
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil {
		return storedSettings{}, err
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return storedSettings{}, errors.New("invalid agent settings")
	}
	enabled, err := OptionalBool("delegationEnabled", input.DelegationEnabled)
	if err != nil {
		return storedSettings{}, err
	}
	var saved storedSettings
	if input.LegacyDepth != nil {
		// Convert older documents on read; only the next settings write persists it.
		var depth *int
		if err := json.Unmarshal(input.LegacyDepth, &depth); err != nil || depth == nil || *depth < 0 || *depth > MaxDelegationDepth || enabled != nil {
			return storedSettings{}, errors.New("invalid legacy delegation settings")
		}
		saved.DelegationEnabled = *depth > 0
	} else if enabled != nil {
		saved.DelegationEnabled = *enabled
	} else {
		return storedSettings{}, errors.New("delegationEnabled is required")
	}
	if saved.AutomaticTitles, err = OptionalBool("automaticTitles", input.AutomaticTitles); err != nil {
		return storedSettings{}, err
	}
	if saved.HTMLReplies, err = OptionalBool("htmlReplies", input.HTMLReplies); err != nil {
		return storedSettings{}, err
	}
	return saved, nil
}

func WriteSettings(dir string, settings Settings) error {
	data, err := json.Marshal(settings)
	if err != nil {
		return err
	}
	return configstore.Write(dir, configstore.Agent, data)
}

// UpdateSettings returns the snapshot from the same locked edit that was committed.
func UpdateSettings(dir string, delegationEnabled, automaticTitles, htmlReplies *bool) (Settings, error) {
	if delegationEnabled == nil && automaticTitles == nil && htmlReplies == nil {
		return ReadSettings(dir)
	}
	var updated Settings
	err := configstore.Update(dir, configstore.Agent, func(data []byte, exists bool) ([]byte, error) {
		saved, err := decodeSettings(data, exists)
		if err != nil {
			return nil, err
		}
		if delegationEnabled != nil {
			saved.DelegationEnabled = *delegationEnabled
		}
		if automaticTitles != nil {
			saved.AutomaticTitles = automaticTitles
		}
		if htmlReplies != nil {
			saved.HTMLReplies = htmlReplies
		}
		updated = saved.resolved()
		return json.Marshal(saved)
	})
	return updated, err
}
