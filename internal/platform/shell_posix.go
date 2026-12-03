//go:build !windows

package platform

import (
	"context"
	"os/exec"
	"runtime"
)

func shellScript(script string) (string, string) { return ".sh", script }

func shellFileCommand(ctx context.Context, path string) *exec.Cmd {
	shell := "/bin/sh"
	if runtime.GOOS == "android" {
		shell = "/system/bin/sh"
	}
	cmd := exec.CommandContext(ctx, shell, path)
	PrepareCommand(cmd)
	return cmd
}
