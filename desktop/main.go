package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"vista/internal/instance"
	"vista/internal/launch"
	"vista/internal/platform"
)

func main() {
	if os.Getenv(companionEnv) == "1" {
		_ = os.Unsetenv(companionEnv)
		if err := runDesktop(true, true); err != nil {
			fmt.Fprintln(os.Stderr, err)
		}
		return
	}
	launch.Run(run, startupError, startServiceTray)
}

func connect(executable string) (*url.URL, string, serviceStatus, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, executable, "start")
	platform.PrepareCommand(cmd)
	cmd.Env = append(os.Environ(), "VISTA_HOST=127.0.0.1", "VISTA_NO_BROWSER=1")
	out, err := cmd.Output()
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			return nil, "", serviceStatus{}, fmt.Errorf("start Vista: %s", strings.TrimSpace(string(exit.Stderr)))
		}
		return nil, "", serviceStatus{}, fmt.Errorf("start Vista: %w", err)
	}
	address := strings.TrimSpace(string(out))
	if !instance.IsLocalAddress(address) {
		return nil, "", serviceStatus{}, errors.New("expected a Vista HTTP origin with a numeric local address and port")
	}
	base, err := url.Parse(address)
	if err != nil {
		return nil, "", serviceStatus{}, err
	}
	base.Path = "/"
	status, err := readStatus(base)
	if err != nil {
		return nil, "", serviceStatus{}, err
	}
	dir, _ := instance.Dir()
	if !registered(dir, base, status.PID) {
		return nil, "", serviceStatus{}, errors.New("Vista startup did not match the registered instance")
	}
	return base, dir, status, nil
}

var serviceHTTP = http.Client{
	Transport:     &http.Transport{}, // Never use a proxy for the local service.
	Timeout:       4 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

type serviceStatus struct {
	EventStreams int                                  `json:"eventStreams"`
	BinaryHash   string                               `json:"binaryHash"`
	PID          int                                  `json:"pid"`
	Version      string                               `json:"version"`
	InstanceID   string                               `json:"instanceId"`
	HostOS       string                               `json:"hostOS"`
	DefaultModel string                               `json:"defaultModel"`
	Uptime       int                                  `json:"uptimeSeconds"`
	Sessions     struct{ Open, Running, Workers int } `json:"sessions"`
	Jobs         int                                  `json:"managedBackgroundProcesses"`
	Memory       struct {
		RSS uint64 `json:"rssBytes"`
	} `json:"memory"`
}

func readStatus(base *url.URL) (serviceStatus, error) {
	var status serviceStatus
	resp, err := serviceHTTP.Get(base.JoinPath("api/status").String())
	if err != nil {
		return status, fmt.Errorf("check Vista connection: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(resp.Body, 512<<10)).Decode(&status) != nil || status.PID < 1 || status.Version == "" || status.InstanceID == "" {
		return status, errors.New("the selected address did not return a Vista instance")
	}
	return status, nil
}

func registered(dir string, base *url.URL, pid int) bool {
	if dir == "" {
		return false
	}
	entry, err := instance.Read(dir)
	return err == nil && entry.PID == pid && instance.IsAlive(pid) && strings.TrimRight(entry.Address, "/") == strings.TrimRight(base.String(), "/")
}

// More than this many identical scrims are visually indistinguishable.
const maxChromeScrims = 16

type desktop struct {
	app                             *application.App
	base                            *url.URL // Read and updated on the native UI thread.
	dir                             string
	err                             error
	home                            *application.WebviewWindow
	flags                           map[string]any
	tray                            trayState
	startInTray                     bool
	savingImage                     bool
	loginExecutable                 string
	presentation, savedPresentation presentation
	presentationPath                string
	setChromeAppearance             func(dark bool, scrims int, moving bool) // Optional, native UI thread only.
	desktopState
}

func windowOptions() application.WebviewWindowOptions {
	return application.WebviewWindowOptions{
		Title: "Vista", Width: 1160, Height: 790,
		Permissions: map[application.PermissionType]application.Permission{
			application.PermissionCamera:     application.PermissionDeny,
			application.PermissionMicrophone: application.PermissionDeny,
		},
	}
}

// Publish only into the top-level document at the host's verified origin.
// A canceled private navigation can also report completion; do not remount
// an already initialized document merely because a control sent a command.
func desktopCaptionScript(key, origin string, state map[string]any) string {
	state["origin"] = origin
	data, err := json.Marshal(state)
	if err != nil {
		return ""
	}
	name, _ := json.Marshal(key)
	return `(()=>{const caption=` + string(data) + `,key=` + string(name) + `;if(window!==window.top||location.origin!==caption.origin)return;const previous=window[key];if(previous?.origin===caption.origin&&previous?.token===caption.token)return;window[key]=caption;window.dispatchEvent(new Event('vista:desktop-caption-ready'))})()`
}

func (d *desktop) internal(target *url.URL) bool {
	if target.Scheme != "http" {
		return false
	}
	if target.Host == d.base.Host {
		return true
	}
	// The shared WebUI can move to a new port after a reset or port change.
	// Trust only the exact new root recorded by the same local configuration.
	if d.dir == "" || target.Hostname() != d.base.Hostname() || !instance.IsLocalAddress(target.String()) {
		return false
	}
	entry, err := instance.Read(d.dir)
	if err != nil || !instance.IsAlive(entry.PID) || strings.TrimRight(entry.Address, "/") != strings.TrimRight(target.String(), "/") {
		return false
	}
	d.base = target
	d.originChanged()
	return true
}

func (d *desktop) navigate(raw string, popup, clicked bool) bool {
	if raw == "about:blank" {
		return !popup
	}
	target, err := url.Parse(raw)
	if err != nil || target.User != nil || target.Hostname() == "" || (target.Scheme != "http" && target.Scheme != "https") {
		return false
	}
	if strings.HasPrefix(target.Path, localePath) {
		presentation, working, reportsWork := strings.Cut(target.RawQuery, "&working=")
		if reportsWork && (presentation == "" || working != "0" && working != "1") {
			return false
		}
		appearance, layers, stacked := strings.Cut(presentation, "&scrims=")
		depth := 0
		if stacked {
			n, err := strconv.Atoi(layers)
			if err != nil || n < 0 || n > maxChromeScrims || strconv.Itoa(n) != layers || appearance == "" {
				return false
			}
			depth = n
		}
		if d.base != nil && target.Scheme == d.base.Scheme && target.Host == d.base.Host && !popup && target.Fragment == "" &&
			(appearance == "" || appearance == "appearance=dark" || appearance == "appearance=light") &&
			trayLanguage(strings.TrimPrefix(target.Path, localePath)) != "" {
			// The local WebView may report presentation preferences, not window commands.
			application.InvokeAsync(func() {
				d.setTrayLanguage(target.Path)
				if d.setChromeAppearance != nil && appearance != "" {
					d.setChromeAppearance(appearance == "appearance=dark", depth, working == "1")
				}
			})
		}
		return false
	}
	if strings.HasPrefix(target.Path, loginPath) {
		if token, action, ok := loginAction(target.Path); ok && token == d.flags["vistaLoginToken"] && !popup && target.RawQuery == "" && target.Fragment == "" && d.base != nil && target.Scheme == d.base.Scheme && target.Host == d.base.Host {
			application.InvokeAsync(func() { d.updateLogin(action) })
		}
		return false
	}

	if strings.HasPrefix(target.Path, imageDownloadPath) {
		token, _ := d.flags["vistaDownloadToken"].(string)
		if source, ok := desktopDownloadSource(d.base, target, token); ok && !popup {
			application.InvokeAsync(func() { d.downloadImage(source) })
		}
		return false
	}

	if d.internal(target) {
		if popup && clicked {
			go application.InvokeAsync(func() { d.open(target.String()) })
		}
		return !popup
	}
	if clicked {
		if err := platform.OpenBrowser(target.String()); err != nil {
			d.app.Logger.Error("Could not open the system browser", "error", err)
		}
	}
	return false
}

func desktopInstanceID(root, target string) string {
	prefix := desktopID + "."
	if target == "linux" {
		// D-Bus forbids an element that begins with a digit. Keep the old
		// Windows name so existing Windows desktop processes are still detected.
		prefix += "config_"
	}
	return fmt.Sprintf("%s%x", prefix, sha256.Sum256([]byte(root)))
}

func run(startInTray bool) error { return runDesktop(startInTray, false) }

func runDesktop(startInTray, companion bool) error {
	d := &desktop{flags: map[string]any{}, startInTray: startInTray}
	root, err := os.UserConfigDir()
	if err != nil {
		return err
	}
	if !filepath.IsAbs(root) {
		return errors.New("the user configuration directory must be absolute")
	}
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	d.loginExecutable = executable
	d.presentationPath = filepath.Join(root, "vista-desktop", "presentation.json")
	d.presentation = loadPresentation(d.presentationPath)
	d.savedPresentation = d.presentation
	options := application.Options{Name: "Vista", Flags: d.flags, SingleInstance: &application.SingleInstanceOptions{
		UniqueID: desktopInstanceID(root, runtime.GOOS),
		OnSecondInstanceLaunch: func(data application.SecondInstanceData) {
			if !slices.Contains(data.Args, "--tray") && !slices.Contains(data.Args, "-tray") && !slices.Contains(data.Args, "--service-companion") {
				application.InvokeAsync(d.showHome)
			}
		},
	}}
	if err := d.platformOptions(&options); err != nil {
		return err
	}
	d.app = application.New(options)
	var base *url.URL
	var dir string
	var status serviceStatus
	if companion {
		base, dir, status, err = connectRegistered()
	} else {
		base, dir, status, err = connect(executable)
	}
	if err != nil {
		return err
	}
	d.base, d.dir = base, dir
	d.flags["vistaDesktopLocaleOrigin"] = base.Scheme + "://" + base.Host
	d.flags["vistaLoginToken"] = rand.Text()
	d.flags["vistaDownloadToken"] = rand.Text()
	d.refreshLoginFlags(nil)
	platformInfo := d.app.Env.Info().PlatformInfo
	for _, key := range []string{"webkit2gtk-runtime", "WebView2"} {
		if version, ok := platformInfo[key].(string); ok && version != "" {
			d.flags["vistaWebViewVersion"] = version
			break
		}
	}
	if info, ok := debug.ReadBuildInfo(); ok {
		for _, dep := range info.Deps {
			if dep.Path == "github.com/wailsapp/wails/v3" {
				d.flags["vistaWailsVersion"] = strings.TrimPrefix(dep.Version, "v")
				break
			}
		}
	}
	d.setup(executable, status)
	if companion && !d.tray.created {
		return nil
	}
	if !d.startInTray {
		d.home = d.open(base.String())
	}
	err = d.app.Run()
	d.savePresentation()
	return errors.Join(err, d.err)
}
