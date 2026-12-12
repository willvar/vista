package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/w32"
	"golang.org/x/sys/windows"
	"vista/internal/instance"
	"vista/internal/platform"
)

var (
	testUser  = windows.NewLazySystemDLL("user32.dll")
	testShell = windows.NewLazySystemDLL("shell32.dll")
)

//go:uintptrescapes
func user(name string, args ...uintptr) uintptr {
	value, _, _ := testUser.NewProc(name).Call(args...)
	return value
}

func windowsOf(parent uintptr, pid int, class, title string) []uintptr {
	var result []uintptr
	for window := uintptr(0); ; {
		var className, caption *uint16
		if class != "" {
			className, _ = windows.UTF16PtrFromString(class)
		}
		if title != "" {
			caption, _ = windows.UTF16PtrFromString(title)
		}
		window = user("FindWindowExW", parent, window, uintptr(unsafe.Pointer(className)), uintptr(unsafe.Pointer(caption)))
		if window == 0 {
			return result
		}
		var owner uint32
		user("GetWindowThreadProcessId", window, uintptr(unsafe.Pointer(&owner)))
		if int(owner) == pid {
			result = append(result, window)
		}
	}
}

func nativeWait(t *testing.T, description string, ready func() bool) {
	t.Helper()
	for until := time.Now().Add(14 * time.Second); time.Now().Before(until); time.Sleep(40 * time.Millisecond) {
		if ready() {
			return
		}
	}
	t.Fatalf("timed out waiting for %s", description)
}

func nativeWebViewTestHome(t *testing.T) string {
	t.Helper()
	root, err := os.MkdirTemp("", "vista-webview-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { removeNativeTestProfile(t, root) })
	return root
}

func removeNativeTestProfile(t *testing.T, path string) {
	t.Helper()
	// WebView2 can hold a private user-data folder after the Vista process exits.
	// Require actual removal; only retry errors indicating a file is still in use.
	var last error
	defer func() {
		if last != nil {
			t.Logf("last private profile removal error: %v", last)
		}
	}()
	nativeWait(t, "private desktop profile release", func() bool {
		last = os.RemoveAll(path)
		return last == nil || (!errors.Is(last, windows.ERROR_SHARING_VIOLATION) &&
			!errors.Is(last, windows.ERROR_LOCK_VIOLATION) && !errors.Is(last, windows.ERROR_DIR_NOT_EMPTY))
	})
	if last != nil {
		t.Fatalf("remove private desktop profile: %v", last)
	}
}

type iconIdentifier struct {
	Size   uint32
	Window uintptr
	ID     uint32
	GUID   windows.GUID
}

func trayIcon(window uintptr) bool {
	id := iconIdentifier{Window: window, ID: 1}
	id.Size = uint32(unsafe.Sizeof(id))
	var rect [4]int32
	value, _, _ := testShell.NewProc("Shell_NotifyIconGetRect").Call(uintptr(unsafe.Pointer(&id)), uintptr(unsafe.Pointer(&rect)))
	return int32(value) == 0
}

func findTray(pid int) []uintptr {
	var result []uintptr
	for _, w := range windowsOf(^uintptr(2), pid, "WailsWebviewWindow", "") {
		if trayIcon(w) {
			result = append(result, w)
		}
	}
	return result
}

func message(window, msg, wp, lp uintptr) uintptr {
	var result uintptr
	user("SendMessageTimeoutW", window, msg, wp, lp, 2, 1500, uintptr(unsafe.Pointer(&result)))
	return result
}

type menuItem struct {
	id      uintptr
	enabled bool
}

func testMenu(t *testing.T, pid int, tray uintptr) map[string]menuItem {
	t.Helper()
	user("PostMessageW", tray, 0x401, 0, 0x7b) // Wails' version-4 tray right-click.
	var menuWindow uintptr
	nativeWait(t, "native tray menu", func() bool {
		for _, popup := range windowsOf(0, pid, "#32768", "") {
			if user("IsWindowVisible", popup) != 0 {
				menuWindow = popup
				return true
			}
		}
		return false
	})
	hmenu := message(menuWindow, 0x01e1, 0, 0) // MN_GETHMENU in the native popup class.
	if hmenu == 0 {
		t.Fatal("no menu handle on the tray popup")
	}
	labels := map[string]menuItem{}
	for i, total := uintptr(0), user("GetMenuItemCount", hmenu); i < total && i < 16; i++ {
		var buf [256]uint16
		user("GetMenuStringW", hmenu, i, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)), 0x400)
		label := windows.UTF16ToString(buf[:])
		if label != "" {
			labels[label] = menuItem{user("GetMenuItemID", hmenu, i), user("GetMenuState", hmenu, i, 0x400)&3 == 0}
		}
	}
	user("PostMessageW", tray, 0x001f, 0, 0) // Cancel the test menu through its owner.
	nativeWait(t, "tray menu dismissal", func() bool { return user("IsWindowVisible", menuWindow) == 0 })
	for _, name := range []string{"Open Vista", "Status", "Restart", "Stop Vista Service"} {
		if labels[name].id == 0 {
			t.Fatalf("missing %q in tray: %v", name, labels)
		}
	}
	return labels
}

func handleTitle(pid int, title string) uintptr {
	for _, w := range windowsOf(0, pid, "", title) {
		return w
	}
	return 0
}

func clickDialog(t *testing.T, pid int, title, button string) {
	t.Helper()
	var control uintptr
	nativeWait(t, title+" confirmation", func() bool {
		w := handleTitle(pid, title)
		if w == 0 {
			return false
		}
		for _, child := range windowsOf(w, pid, "Button", "") {
			var text [128]uint16
			message(child, 0x000d, uintptr(len(text)), uintptr(unsafe.Pointer(&text[0])))
			if strings.EqualFold(strings.ReplaceAll(windows.UTF16ToString(text[:]), "&", ""), button) || button == "Yes" && user("GetDlgCtrlID", child) == 6 {
				control = child
				return true
			}
		}
		return false
	})
	user("PostMessageW", control, 0x00f5, 0, 0) // BM_CLICK on the verified dialog button.
}

func TestTrayRequiresPairedCompanion(t *testing.T) {
	path := filepath.Join(t.TempDir(), "vista.exe")
	if err := os.WriteFile(path, []byte("abc"), 0600); err != nil {
		t.Fatal(err)
	}
	const hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
	if !matchesExecutable(path, hash) {
		t.Fatal("the matching companion was rejected")
	}
	for _, invalid := range []string{"", strings.Repeat("0", 64)} {
		if matchesExecutable(path, invalid) {
			t.Fatal("an older or unverifiable service would receive another tray")
		}
	}
	if matchesExecutable(path+".missing", hash) {
		t.Fatal("missing paired executable was accepted")
	}
}

// A separate process probes attachment without detaching the test runner.
func TestDesktopConsoleProbe(t *testing.T) {
	raw := os.Getenv("VISTA_TEST_CONSOLE_PID")
	if raw == "" {
		return
	}
	pid, err := strconv.ParseUint(raw, 10, 32)
	if err != nil || pid == 0 {
		t.Fatalf("invalid desktop PID: %q", raw)
	}
	kernel := windows.NewLazySystemDLL("kernel32.dll")
	free := kernel.NewProc("FreeConsole")
	if ok, _, err := free.Call(); ok == 0 {
		t.Fatalf("detach console probe: %v", err)
	}
	ok, _, err := kernel.NewProc("AttachConsole").Call(uintptr(pid))
	if ok != 0 {
		free.Call()
		t.Fatal("desktop process still has a console")
	}
	if !errors.Is(err, windows.ERROR_INVALID_HANDLE) {
		t.Fatalf("probe desktop console: %v", err)
	}
}

// On the unattended ARM64 image, synthesizing a key can renew the foreground
// lock without making this process eligible. Observe the session policy, never
// change it. Elapsed time alone does not prove permission to launch in front.
func awaitHostedForeground(t *testing.T, targetPID int, process windows.Handle) error {
	t.Helper()
	const spiGetForegroundLockTimeout = 0x2000
	var lockMS uint32
	if user("SystemParametersInfoW", spiGetForegroundLockTimeout, 0, uintptr(unsafe.Pointer(&lockMS)), 0) == 0 {
		return errors.New("could not read the session's foreground lock timeout")
	}
	until := time.Now().Add(4 * time.Minute)
	if end, ok := t.Deadline(); ok && end.Add(-135*time.Second).Before(until) {
		until = end.Add(-135 * time.Second) // Leave the normal desktop test budget intact.
	}
	var last struct{ size, tick uint32 }
	last.size = uint32(unsafe.Sizeof(last))
	var deniedSince time.Time
	var waited bool
	if targetPID <= 0 || targetPID == os.Getpid() {
		return errors.New("foreground handoff requires the launched child PID")
	}
	grant := testUser.NewProc("AllowSetForegroundWindow")
	registrationDeadline := time.Now().Add(14 * time.Second)
	for {
		// WithHandle pins the test-owned process across the liveness check and
		// grant, including when a secondary instance exits after forwarding.
		state, err := windows.WaitForSingleObject(process, 0)
		if err != nil {
			return err
		}
		if state == windows.WAIT_OBJECT_0 {
			return os.ErrProcessDone
		}
		if state != uint32(windows.WAIT_TIMEOUT) {
			return fmt.Errorf("unexpected child wait state: %d", state)
		}
		ok, _, why := grant.Call(uintptr(targetPID))
		if ok != 0 {
			if waited {
				hwnd := handleTitle(targetPID, "Vista")
				t.Logf("Foreground grant completed: workspaceCreated=%t workspaceVisible=%t", hwnd != 0, hwnd != 0 && user("IsWindowVisible", hwnd) != 0)
			}
			return nil
		}
		if user("GetLastInputInfo", uintptr(unsafe.Pointer(&last))) == 0 {
			return errors.New("could not read last input for the desktop session")
		}
		idleMS := uint32(windows.DurationSinceBoot().Milliseconds()) - last.tick // modulo the Win32 tick counter
		if !waited {
			t.Logf("Actual child foreground handoff pending: lockMs=%d idleMs=%d win32=%v", lockMS, idleMS, why)
			waited = true
		}
		now := time.Now()
		delay := time.Second
		if errors.Is(why, windows.ERROR_INVALID_PARAMETER) {
			// A live child can precede its registration with the window subsystem.
			// Do not wait out the session lock and miss the first show in this case.
			if !now.Before(registrationDeadline) {
				return fmt.Errorf("Windows did not recognize the live foreground target: %w", why)
			}
			deniedSince = time.Time{}
			delay = 40 * time.Millisecond
		} else if idleMS < lockMS {
			deniedSince = time.Time{}
			delay = min(5*time.Second, time.Duration(lockMS-idleMS)*time.Millisecond)
		} else if deniedSince.IsZero() {
			deniedSince = now
		}
		if !now.Before(until) || (!deniedSince.IsZero() && now.Sub(deniedSince) >= 5*time.Second) {
			var gui windows.GUIThreadInfo
			gui.Size = uint32(unsafe.Sizeof(gui))
			known := windows.GetGUIThreadInfo(0, &gui) == nil
			hwnd := w32.GetForegroundWindow()
			owner := "other"
			// No arbitrary titles, paths or process details in public CI diagnostics.
			switch c := w32.GetClassName(hwnd); c {
			case "#32770":
				owner = "dialog"
				switch name := w32.GetWindowText(hwnd); name {
				case "System Properties", "Performance Options":
					owner = name
				}
			case "Progman", "WorkerW", "Shell_TrayWnd", "ConsoleWindowClass", "CASCADIA_HOSTING_WINDOW_CLASS", "Windows.UI.Core.CoreWindow":
				owner = c
			}
			return fmt.Errorf("Windows denied foreground handoff to the live child: lockMs=%d idleMs=%d foreground=%s menu=%t guiFlags=%#x guiInfoKnown=%t win32=%v", lockMS, idleMS, owner, gui.MenuOwner != 0, gui.Flags, known, why)
		}
		select {
		case <-time.After(min(delay, time.Until(until))):
		case <-t.Context().Done():
			return t.Context().Err()
		}
	}
}

// For a hosted run, establish the normal OS handoff before the launch.
// Never set the Vista window foreground from the test process.
func withLauncherInput(t *testing.T, action func() error) error {
	t.Helper()
	if os.Getenv("GITHUB_ACTIONS") != "true" || os.Getenv("RUNNER_ENVIRONMENT") != "github-hosted" {
		return action()
	}
	if runtime.GOARCH == "arm64" {
		return action()
	} // Do not reset this image's idle interval.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	const id, key = 1, w32.VK_F24
	var msg w32.MSG
	w32.PeekMessage(&msg, 0, 0, 0, w32.PM_NOREMOVE) // Establish the thread message queue.
	if !w32.RegisterHotKey(0, id, w32.MOD_NOREPEAT, key) {
		t.Fatal("could not reserve the hosted launcher's shortcut; no input sent")
	}
	defer w32.UnregisterHotKey(0, id)
	for _, vk := range [...]uintptr{key, w32.VK_SHIFT, w32.VK_CONTROL, w32.VK_MENU, w32.VK_LWIN, w32.VK_RWIN} {
		if user("GetAsyncKeyState", vk)&0x8000 != 0 {
			t.Fatal("hosted shortcut or modifier already held; no input sent")
		}
	}
	if !sendDesktopKeyStroke(key) {
		t.Fatal("hosted desktop did not accept the registered shortcut")
	}
	nativeWait(t, "delivery of the private launcher shortcut", func() bool {
		return w32.PeekMessage(&msg, 0, w32.WM_HOTKEY, w32.WM_HOTKEY, w32.PM_REMOVE) &&
			msg.Hwnd == 0 && msg.WParam == id && msg.LParam>>16 == key
	})
	return action()
}

// Classify known owners without recording PIDs, arbitrary titles, or paths.
func foregroundOwner(hwnd uintptr, vistaPID, servicePID int) string {
	if hwnd == 0 {
		return "none"
	}
	_, owner := w32.GetWindowThreadProcessId(w32.HWND(hwnd))
	_, shell := w32.GetWindowThreadProcessId(w32.HWND(windows.GetShellWindow()))
	switch {
	case owner <= 0:
		return "unknown"
	case owner == vistaPID:
		return "vista"
	case owner == servicePID:
		return "service"
	case owner == os.Getpid():
		return "test-driver"
	case owner == shell:
		return "explorer"
	case isHostedSearchProcess(owner):
		return "windows-search"
	}
	switch w32.GetClassName(w32.HWND(hwnd)) {
	case "ConsoleWindowClass":
		return "console-window"
	case "CASCADIA_HOSTING_WINDOW_CLASS":
		return "terminal-window"
	case "#32770":
		return "dialog"
	default:
		return "other"
	}
}

func TestNativeWindowsTray(t *testing.T) {
	binary := os.Getenv("VISTA_TEST_DESKTOP")
	service := binary
	if binary == "" {
		t.Skip("set VISTA_TEST_DESKTOP to the standalone desktop executable")
	}
	path, err := windows.UTF16PtrFromString(binary)
	if err != nil {
		t.Fatal(err)
	}
	// Ask the Windows Shell for the number of extractable icons in the actual
	// shipped executable. A Wails window icon does not satisfy this contract.
	icons, _, _ := testShell.NewProc("ExtractIconExW").Call(uintptr(unsafe.Pointer(path)), ^uintptr(0), 0, 0, 0)
	if icons < 1 || icons == uintptr(0xffffffff) {
		t.Fatal("published EXE has no Shell icon")
	}
	taskbar, _ := windows.UTF16PtrFromString("Shell_TrayWnd")
	if user("FindWindowW", uintptr(unsafe.Pointer(taskbar)), 0) == 0 {
		t.Skip("requires Explorer in the interactive Windows session")
	}
	root := nativeWebViewTestHome(t)
	t.Setenv("APPDATA", root)
	t.Setenv("VISTA_HOST", "127.0.0.1")
	t.Setenv("VISTA_NO_BROWSER", "1")
	for _, name := range []string{"VISTA_OPENAI_API_KEY", "VISTA_ANTHROPIC_API_KEY", "VISTA_GEMINI_API_KEY", "VISTA_MISTRAL_API_KEY", "VISTA_DEFAULT_MODEL"} {
		t.Setenv(name, "")
	}
	config := filepath.Join(root, "vista")
	if err := os.Mkdir(config, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(config, "model-catalog-status.json"), []byte(`{"nextCheckAt":"2099-01-01T00:00:00Z"}`), 0600); err != nil {
		t.Fatal(err)
	}
	listen, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listen.Addr().(*net.TCPAddr).Port
	listen.Close()
	t.Setenv("VISTA_PORT", strconv.Itoa(port))
	base, _ := url.Parse(fmt.Sprintf("http://127.0.0.1:%d/", port))
	output, err := os.Create(filepath.Join(root, "desktop.log"))
	if err != nil {
		t.Fatal(err)
	}
	defer output.Close()
	cmd := exec.Command(binary)
	// Reproduce allocation of a fresh console for the no-argument GUI launch.
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NEW_CONSOLE}
	cmd.Stdout, cmd.Stderr = output, output
	var foregroundGranted bool
	hostedARM := runtime.GOARCH == "arm64" && os.Getenv("GITHUB_ACTIONS") == "true" && os.Getenv("RUNNER_ENVIRONMENT") == "github-hosted"
	completeHandoff := func(child *os.Process) error {
		if !hostedARM || foregroundGranted {
			return nil
		}
		// A successful self-grant is not permission for another process. A new
		// GUI child can also be returned from Start before it has initialized.
		var result error
		if err := child.WithHandle(func(h uintptr) {
			result = awaitHostedForeground(t, child.Pid, windows.Handle(h))
		}); err != nil {
			return err
		}
		foregroundGranted = result == nil
		return result
	}
	startFromLauncher := func(child *exec.Cmd) error {
		return withLauncherInput(t, func() error {
			if err := child.Start(); err != nil {
				return err
			}
			// Give only this new process the normal shell handoff. Do not bring its
			// window forward for it, or grant to the primary on a secondary launch.
			foregroundGranted = user("AllowSetForegroundWindow", uintptr(child.Process.Pid)) != 0
			return nil
		})
	}
	dismissHostedSearch(t)
	ownerAtLaunch := foregroundOwner(user("GetForegroundWindow"), 0, 0)
	var launchErr error
	var closeLauncher func()
	if hostedARM {
		closeLauncher, launchErr = startFromForegroundLauncher(t, cmd.Start)
		if launchErr == nil {
			ownerAtLaunch = "test-driver"
			t.Log("started Vista from the verified foreground launcher")
		}
	} else {
		launchErr = startFromLauncher(cmd)
	}
	if launchErr != nil {
		t.Fatal(launchErr)
	}
	pid := cmd.Process.Pid
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	t.Cleanup(func() {
		if platform.IsAlive(pid) {
			_ = cmd.Process.Kill()
		}
		ctx, cancel := context.WithTimeout(context.Background(), 7*time.Second)
		defer cancel()
		_ = exec.CommandContext(ctx, service, "stop").Run() // Same isolated APPDATA.
		if t.Failed() {
			if data, e := os.ReadFile(filepath.Join(root, "desktop.log")); e == nil {
				t.Log(string(data))
			}
		}
	})
	var window, tray uintptr
	var before serviceStatus
	nativeWait(t, "desktop window and one tray for its local service", func() bool {
		window = handleTitle(pid, "Vista")
		icons := findTray(pid)
		if len(icons) != 1 || window == 0 || user("IsWindowVisible", window) == 0 {
			return false
		}
		tray = icons[0]
		before, err = readStatus(base)
		return err == nil && before.PID != pid && len(findTray(before.PID)) == 0 && len(windowsOf(0, before.PID, "VistaDesktopControls", "")) == 0
	})
	waitForWorkspace := func(description string) {
		t.Helper()
		// WebView2 may still be cold after the native window appears. Use the
		// same readiness budget as Linux/macOS and report which condition failed.
		var visible, foreground, sameService, sampledForeground bool
		var streams int
		firstConnectedOwner := "unobserved"
		for until := time.Now().Add(25 * time.Second); time.Now().Before(until); time.Sleep(80 * time.Millisecond) {
			visible = user("IsWindowVisible", window) != 0
			active := user("GetForegroundWindow")
			foreground = active == window
			sampledForeground = sampledForeground || foreground
			status, err := readStatus(base)
			sameService, streams = err == nil && status.PID == before.PID, status.EventStreams
			if visible && foreground && sameService && streams > 0 {
				return
			}
			if firstConnectedOwner == "unobserved" && visible && sameService && streams > 0 {
				firstConnectedOwner = foregroundOwner(active, pid, before.PID)
			}
		}
		t.Fatalf("%s: visible=%t foreground=%t foregroundGranted=%t sameService=%t streams=%d; initialLaunchOwner=%s firstConnectedOwner=%s timeoutOwner=%s sampledForeground=%t",
			description, visible, foreground, foregroundGranted, sameService, streams, ownerAtLaunch, firstConnectedOwner,
			foregroundOwner(user("GetForegroundWindow"), pid, before.PID), sampledForeground)
	}
	hideWorkspace := func() {
		t.Helper()
		if user("PostMessageW", window, 0x10, 0, 0) == 0 {
			t.Fatal("could not post the workspace close request")
		}
		nativeWait(t, "close hides the workspace but preserves the tray", func() bool { return user("IsWindowVisible", window) == 0 && trayIcon(tray) })
	}
	// The second process queues an activation. Start with a hidden workspace so
	// its restoration is observable before the independent tray interactions.
	waitForWorkspace("initial foreground workspace connected to its service")
	if closeLauncher != nil {
		closeLauncher()
	}
	hideWorkspace()
	// Probing a console is a separate process launch: do not interpose it
	// between a GUI activation and its foreground assertion.
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 6*time.Second)
	defer cancel()
	probe := exec.CommandContext(ctx, exe, "-test.run=^TestDesktopConsoleProbe$")
	probe.Env = append(os.Environ(), "VISTA_TEST_CONSOLE_PID="+strconv.Itoa(pid))
	if out, err := probe.CombinedOutput(); err != nil {
		t.Fatalf("console probe: %v\n%s", err, out)
	}
	secondary := exec.Command(binary)
	if err := startFromLauncher(secondary); err != nil {
		t.Fatal(err)
	}
	// A secondary can finish its IPC handoff before it needs a foreground
	// grant. Its exit alone never passes the subsequent primary-window check.
	if err := completeHandoff(secondary.Process); err != nil && !errors.Is(err, os.ErrProcessDone) {
		_ = secondary.Process.Kill()
		_ = secondary.Wait()
		t.Fatal(err)
	}
	if err := secondary.Wait(); err != nil {
		t.Fatalf("second desktop activation: %v", err)
	}
	waitForWorkspace("second activation reopens the same connected workspace")
	if len(findTray(pid)) != 1 {
		t.Fatal("second activation created another tray")
	}
	hideWorkspace()
	if err := withLauncherInput(t, func() error {
		// A synthetic tray callback has no implicit shell permission. Delegate
		// only to the verified owner of this tray icon, never to every process.
		foregroundGranted = false
		if !hostedARM {
			foregroundGranted = user("AllowSetForegroundWindow", uintptr(pid)) != 0
		}
		if err := completeHandoff(cmd.Process); err != nil {
			return err
		}
		if !foregroundGranted {
			return errors.New("Windows denied the tray owner's foreground handoff")
		}
		if user("PostMessageW", tray, 0x401, 0, 0x202) == 0 {
			return errors.New("could not post the tray activation")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	waitForWorkspace("tray reopens the same connected workspace")
	menu := testMenu(t, pid, tray)
	user("PostMessageW", tray, 0x111, menu["Status"].id, 0)
	var status uintptr
	nativeWait(t, "native service status", func() bool { status = handleTitle(pid, "Vista Status"); return status != 0 })
	user("PostMessageW", status, 0x10, 0, 0)
	nativeWait(t, "status dismissal", func() bool { return user("IsWindow", status) == 0 })
	user("PostMessageW", tray, 0x111, menu["Restart"].id, 0)
	clickDialog(t, pid, "Restart Vista", "Yes")
	var after serviceStatus
	dir := filepath.Join(config, "state")
	nativeWait(t, "restart replaces only the companion", func() bool {
		after, err = readStatus(base)
		return err == nil && after.PID != before.PID && after.InstanceID != before.InstanceID && registered(dir, base, after.PID) && trayIcon(tray)
	})
	// Coming online does not imply the tray has finished its restart check.
	nativeWait(t, "tray controls re-enabled after restart", func() bool {
		menu = testMenu(t, pid, tray)
		return menu["Stop Vista Service"].enabled
	})
	user("PostMessageW", tray, 0x111, menu["Stop Vista Service"].id, 0)
	clickDialog(t, pid, "Stop Vista Service", "Yes")
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(17 * time.Second):
		t.Fatal("desktop did not quit after Stop")
	}
	if instance.IsAlive(after.PID) || trayIcon(tray) {
		t.Fatal("Stop left the companion or tray running")
	}
	// Start the next independent scenario with a fresh WebView2 profile, never
	// while the first scenario's runtime still has it open.
	removeNativeTestProfile(t, filepath.Join(root, "vista-desktop", "webview2"))
	t.Run("unmatched running service", func(t *testing.T) {
		// Windows accepts appended bytes without changing the PE entry point.
		// Give the simulated legacy service a different binary hash without
		// packaging a legacy executable with the test.
		old := filepath.Join(root, "other-vista.exe")
		bytes, err := os.ReadFile(service)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(old, append(bytes, 0), 0700); err != nil {
			t.Fatal(err)
		}
		oldServer := exec.Command(old, "serve")
		// serve now starts a tray in interactive sessions. This fixture is a
		// legacy service without a desktop process to claim the instance lock.
		oldServer.Env = append(os.Environ(), "SESSIONNAME=Services")
		oldServer.Stdout, oldServer.Stderr = output, output
		if err := oldServer.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			ctx, cancel := context.WithTimeout(context.Background(), 7*time.Second)
			defer cancel()
			_ = exec.CommandContext(ctx, old, "stop").Run()
			if platform.IsAlive(oldServer.Process.Pid) {
				_ = oldServer.Process.Kill()
			}
			_ = oldServer.Wait()
		})
		nativeWait(t, "isolated different companion", func() bool {
			s, e := readStatus(base)
			return e == nil && s.PID == oldServer.Process.Pid && s.BinaryHash != "" && s.BinaryHash != after.BinaryHash
		})
		viewer := exec.Command(binary)
		viewer.Stdout, viewer.Stderr = output, output
		if err := viewer.Start(); err != nil {
			t.Fatal(err)
		}
		viewExit := make(chan error, 1)
		go func() { viewExit <- viewer.Wait() }()
		t.Cleanup(func() {
			if platform.IsAlive(viewer.Process.Pid) {
				_ = viewer.Process.Kill()
			}
		})
		var view uintptr
		nativeWait(t, "WebUI connects to the unmatched service", func() bool {
			view = handleTitle(viewer.Process.Pid, "Vista")
			s, e := readStatus(base)
			return view != 0 && e == nil && s.EventStreams >= 1 && s.PID == oldServer.Process.Pid
		})
		if len(findTray(viewer.Process.Pid)) != 0 {
			t.Fatal("created a second tray for an unmatched service")
		}
		user("PostMessageW", view, 0x10, 0, 0)
		select {
		case e := <-viewExit:
			if e != nil {
				t.Fatal(e)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("a window without its own tray did not close")
		}
		if s, e := readStatus(base); e != nil || s.PID != oldServer.Process.Pid {
			t.Fatal("viewing an unmatched service interrupted it")
		}
	})
}
