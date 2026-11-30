package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/wailsapp/wails/v3/pkg/application"
)

// Use fixed, owned login entries rather than the Wails manager's discovery
// by executable. Enabling must not bootstrap another app and disabling must
// not unload the currently running desktop (e.g. a macOS LaunchAgent).
const desktopID = "io.github.willvar.VistaDesktop"

const loginPath = "/__vista_desktop_login/"

func loginAction(path string) (token string, enable, ok bool) {
	token, action, found := strings.Cut(strings.TrimPrefix(path, loginPath), "/")
	return token, action == "enable", found && token != "" && (action == "enable" || action == "disable")
}

func (d *desktop) refreshLoginFlags(err error) {
	current, readErr := loginEnabled(d.loginExecutable)
	d.flags["vistaLoginEnabled"] = current
	d.flags["vistaLoginAvailable"] = readErr == nil
	d.flags["vistaLoginFailed"] = err != nil || readErr != nil
}

func (d *desktop) updateLogin(enable bool) {
	if d.loginExecutable == "" {
		return
	}
	err := setLogin(d.loginExecutable, enable)
	d.refreshLoginFlags(err)
	if err != nil {
		d.app.Logger.Warn("Could not change launch at login", "error", err)
	}
	for _, view := range d.app.Window.GetAll() {
		window, ok := view.(*application.WebviewWindow)
		if !ok {
			continue
		}
		origin, _ := json.Marshal(d.base.Scheme + "://" + d.base.Host)
		window.ExecHostJS(fmt.Sprintf(`if(window.location.origin===%s && window._wails?.flags){Object.assign(window._wails.flags,{vistaLoginEnabled:%t,vistaLoginAvailable:%t,vistaLoginFailed:%t});window.dispatchEvent(new Event("wails:runtime-config-ready"));}`, origin, d.flags["vistaLoginEnabled"], d.flags["vistaLoginAvailable"], d.flags["vistaLoginFailed"]))
	}
}

// File-based login items are private to the user. Never replace or remove an
// unexpected file, including a symlink, at Vista's reserved entry path.
type loginFile struct{ path, marker string }

func (f loginFile) enabled() (bool, error) {
	info, err := os.Lstat(f.path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !info.Mode().IsRegular() || info.Size() > 32*1024 {
		return false, errors.New("unexpected login item at " + f.path)
	}
	file, err := os.Open(f.path)
	if err != nil {
		return false, err
	}
	defer file.Close()
	b, err := io.ReadAll(io.LimitReader(file, 32*1024+1))
	if err != nil {
		return false, err
	}
	if len(b) > 32*1024 || !strings.Contains(string(b), f.marker) {
		return false, errors.New("login item is not owned by Vista: " + f.path)
	}
	return true, nil
}

func (f loginFile) set(enable bool, content []byte) error {
	existing, err := f.enabled()
	if err != nil {
		return err
	}
	if !enable {
		if existing {
			return os.Remove(f.path)
		}
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(f.path), 0700); err != nil {
		return err
	}
	out, err := os.CreateTemp(filepath.Dir(f.path), ".vista-login-")
	if err != nil {
		return err
	}
	defer os.Remove(out.Name())
	if _, err := out.Write(content); err != nil {
		_ = out.Close()
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	return os.Rename(out.Name(), f.path)
}
