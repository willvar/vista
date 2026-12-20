package debugconfig

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"

	"vista/internal/configstore"
)

type Config struct {
	Enabled  bool   `json:"enabled"`
	Revision string `json:"-"`
}

func Read(dir string) (Config, error) {
	data, exists, err := configstore.Read(dir, configstore.Debug)
	if err != nil {
		return Config{}, err
	}
	revision := configstore.Revision(data, exists)
	if !exists {
		return Config{Revision: revision}, nil
	}
	var input struct {
		Enabled *bool `json:"enabled"`
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil {
		return Config{}, err
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return Config{}, errors.New("invalid debug settings")
	}
	if input.Enabled == nil {
		return Config{}, errors.New("enabled is required")
	}
	return Config{Enabled: *input.Enabled, Revision: revision}, nil
}

// Save updates only the debug section. Changes to other settings and diagnostic
// storage do not invalidate a client's edit.
func Save(dir string, cfg Config) (Config, error) {
	data, err := json.Marshal(cfg)
	if err != nil {
		return Config{}, err
	}
	if err := configstore.CompareAndSwap(dir, configstore.Debug, cfg.Revision, data); err != nil {
		return Config{}, err
	}
	cfg.Revision = configstore.Revision(data, true)
	return cfg, nil
}
