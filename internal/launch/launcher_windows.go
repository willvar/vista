package launch

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

func prepareLauncher() bool { return startedFromExplorer() }

func detachDesktopConsole() error {
	// Detach instead of hiding a console HWND, which may not represent a
	// visible window under Windows Terminal. CLI commands never call this.
	ok, _, err := windows.NewLazySystemDLL("kernel32.dll").NewProc("FreeConsole").Call()
	if ok == 0 {
		return fmt.Errorf("detach Vista desktop from the console: %w", err)
	}
	return nil
}

func startedFromExplorer() bool {
	parent, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(os.Getppid()))
	if err != nil {
		return false
	}
	defer windows.CloseHandle(parent)
	var path [32768]uint16
	size := uint32(len(path))
	if err := windows.QueryFullProcessImageName(parent, 0, &path[0], &size); err != nil {
		return false
	}
	return strings.EqualFold(filepath.Base(windows.UTF16ToString(path[:size])), "explorer.exe")
}

func showLauncherError(message string) {
	text, _ := windows.UTF16PtrFromString(message)
	title, _ := windows.UTF16PtrFromString("Vista")
	_, _ = windows.MessageBox(0, text, title, windows.MB_OK|windows.MB_ICONERROR|windows.MB_SETFOREGROUND)
}
