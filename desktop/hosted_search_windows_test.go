package main

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/w32"
	"golang.org/x/sys/windows"
)

// INPUT is tagged and its union is the size of MOUSEINPUT on both 64-bit hosts.
func sendDesktopKeyStroke(key uint16) bool {
	type keyInput struct {
		kind uint32
		key  w32.KEYBDINPUT
		_    [unsafe.Sizeof(w32.MOUSEINPUT{}) - unsafe.Sizeof(w32.KEYBDINPUT{})]byte
	}
	gesture := [...]keyInput{
		{kind: w32.INPUT_KEYBOARD, key: w32.KEYBDINPUT{WVk: key}},
		{kind: w32.INPUT_KEYBOARD, key: w32.KEYBDINPUT{WVk: key, DwFlags: w32.KEYEVENTF_KEYUP}},
	}
	return user("SendInput", uintptr(len(gesture)), uintptr(unsafe.Pointer(&gesture[0])), unsafe.Sizeof(gesture[0])) == uintptr(len(gesture))
}

func hostedInputDesktop() bool {
	name := func(handle uintptr) string {
		if handle == 0 {
			return ""
		}
		var b [64]uint16
		var size uint32
		if user("GetUserObjectInformationW", handle, 2, uintptr(unsafe.Pointer(&b[0])), uintptr(unsafe.Sizeof(b)), uintptr(unsafe.Pointer(&size))) == 0 {
			return ""
		}
		return windows.UTF16ToString(b[:])
	}
	input := user("OpenInputDesktop", 0, 0, 1)
	if input == 0 {
		return false
	}
	defer user("CloseDesktop", input)
	return name(user("GetProcessWindowStation")) == "WinSta0" && name(input) == "Default" &&
		name(user("GetThreadDesktop", uintptr(windows.GetCurrentThreadId()))) == "Default"
}

func isHostedSearchProcess(pid int) bool {
	if pid <= 0 {
		return false
	}
	p, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return false
	}
	defer windows.CloseHandle(p)
	var path [1024]uint16
	n := uint32(len(path))
	if windows.QueryFullProcessImageName(p, 0, &path[0], &n) != nil {
		return false
	}
	image := strings.ToLower(strings.TrimPrefix(windows.UTF16ToString(path[:n]), `\\?\`))
	apps := strings.ToLower(filepath.Join(os.Getenv("SystemRoot"), "SystemApps")) + `\`
	return strings.HasPrefix(image, apps) && filepath.Base(image) == "searchhost.exe"
}

// A hosted ARM64 login can leave Windows Search in front. Close only that
// measured surface before starting Vista; never activate the tested window.
func dismissHostedSearch(t *testing.T) bool {
	t.Helper()
	if runtime.GOARCH != "arm64" || os.Getenv("GITHUB_ACTIONS") != "true" || os.Getenv("RUNNER_ENVIRONMENT") != "github-hosted" {
		return false
	}
	search := w32.GetForegroundWindow()
	_, pid := w32.GetWindowThreadProcessId(search)
	if !isHostedSearchProcess(pid) {
		return false
	}
	_, shellPID := w32.GetWindowThreadProcessId(w32.HWND(windows.GetShellWindow()))
	var ours, theirs uint32
	if shellPID <= 0 || !hostedInputDesktop() || windows.ProcessIdToSessionId(uint32(os.Getpid()), &ours) != nil ||
		windows.ProcessIdToSessionId(uint32(pid), &theirs) != nil || ours == 0 || ours != theirs {
		t.Fatal("hosted desktop preflight: Search is not on the verified input desktop")
	}
	for _, vk := range [...]int{w32.VK_ESCAPE, w32.VK_SHIFT, w32.VK_CONTROL, w32.VK_MENU, w32.VK_LWIN, w32.VK_RWIN} {
		if w32.GetAsyncKeyState(vk)&0x8000 != 0 {
			t.Fatal("hosted desktop preflight: cannot dismiss Search with keys held")
		}
	}
	if w32.GetForegroundWindow() != search || !sendDesktopKeyStroke(w32.VK_ESCAPE) {
		t.Fatal("hosted desktop preflight: could not dismiss the foreground Search surface")
	}
	nativeWait(t, "hosted Explorer desktop after dismissing Windows Search", func() bool {
		hwnd := w32.GetForegroundWindow()
		_, owner := w32.GetWindowThreadProcessId(hwnd)
		if hwnd == 0 || owner != shellPID {
			return false
		}
		switch w32.GetClassName(hwnd) {
		case "Progman", "WorkerW", "Shell_TrayWnd", "Shell_SecondaryTrayWnd":
			var gui windows.GUIThreadInfo
			gui.Size = uint32(unsafe.Sizeof(gui))
			return windows.GetGUIThreadInfo(0, &gui) == nil && gui.MenuOwner == 0
		default:
			return false
		}
	})
	t.Log("hosted desktop preflight: Windows Search dismissed; Explorer desktop verified")
	return true
}
