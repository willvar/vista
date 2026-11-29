//go:build !windows

package launch

func prepareLauncher() bool    { return false }
func showLauncherError(string) {}

func detachDesktopConsole() error { return nil }
