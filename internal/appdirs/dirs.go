// Package appdirs resolves Vista directories using the operating system's
// standard user configuration directory.
package appdirs

import (
	"context"
	"errors"
	"os"
	"path/filepath"
)

// BindWorkerConfigDir is called once by the hidden Worker command before it
// can load settings. The serving process always keeps the default directory.
var workerConfigDir string

func BindWorkerConfigDir(dir string) error {
	if workerConfigDir != "" || !filepath.IsAbs(dir) {
		return errors.New("invalid Worker configuration directory")
	}
	workerConfigDir = filepath.Clean(dir)
	return nil
}

// Config contains settings and user-authored instructions.
func Config() (string, error) {
	if workerConfigDir != "" {
		return workerConfigDir, nil
	}
	return DeviceConfig()
}

// DeviceConfig is the shared configuration root even inside a workspace Worker.
func DeviceConfig() (string, error) {
	root, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return configDir(root)
}

type configDirKey struct{}

// WithConfigDir keeps an in-process Worker bound to its own Profile.
func WithConfigDir(ctx context.Context, dir string) context.Context {
	return context.WithValue(ctx, configDirKey{}, dir)
}

func ConfigFor(ctx context.Context) (string, error) {
	if dir, ok := ctx.Value(configDirKey{}).(string); ok {
		if !filepath.IsAbs(dir) {
			return "", errors.New("invalid Worker configuration directory")
		}
		return filepath.Clean(dir), nil
	}
	return Config()
}

// State contains runtime data beneath the Vista configuration directory.
func State() (string, error) { return StateFor(context.Background()) }

func StateFor(ctx context.Context) (string, error) {
	config, err := ConfigFor(ctx)
	if err != nil {
		return "", err
	}
	return filepath.Join(config, "state"), nil
}

func configDir(root string) (string, error) {
	if !filepath.IsAbs(root) {
		return "", errors.New("user configuration directory must be absolute")
	}
	return filepath.Join(root, "vista"), nil
}
