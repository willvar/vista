package main

import (
	"errors"
	"os"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/wailsapp/wails/v3/pkg/w32"
	"golang.org/x/sys/windows"
)

func launchIfForeground(launcher w32.HWND, foreground func() w32.HWND, start func() error) error {
	if launcher == 0 || foreground() != launcher {
		return errors.New("hosted desktop preflight: the test launcher is not in the foreground; Vista was not started by this check")
	}
	return start()
}

// Use Windows' normal activation inheritance from a foreground parent. The
// test never activates Vista itself or changes system input or focus settings.
func startFromForegroundLauncher(t *testing.T, start func() error) (func(), error) {
	t.Helper()
	type outcome struct {
		thread uint32
		err    error
	}
	ready, done := make(chan outcome, 1), make(chan struct{})
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		defer close(done)
		var session uint32
		if windows.ProcessIdToSessionId(uint32(os.Getpid()), &session) != nil || session == 0 || !hostedInputDesktop() {
			ready <- outcome{err: errors.New("hosted desktop preflight: the launcher has no verified input desktop")}
			return
		}
		class, _ := windows.UTF16PtrFromString("STATIC")
		title, _ := windows.UTF16PtrFromString("Vista desktop test launcher")
		launcher := w32.CreateWindowEx(0, class, title, w32.WS_CAPTION,
			w32.CW_USEDEFAULT, w32.CW_USEDEFAULT, 320, 100, 0, 0, 0, nil)
		if launcher == 0 {
			ready <- outcome{err: errors.New("hosted desktop preflight: could not create the test launcher")}
			return
		}
		defer w32.DestroyWindow(launcher)
		w32.ShowWindow(launcher, w32.SW_SHOWNORMAL)
		if w32.GetForegroundWindow() != launcher {
			w32.SetForegroundWindow(launcher)
		}
		err := launchIfForeground(launcher, w32.GetForegroundWindow, start)
		ready <- outcome{thread: windows.GetCurrentThreadId(), err: err}
		if err != nil {
			return
		}
		var msg w32.MSG
		for int32(w32.GetMessage(&msg, 0, 0, 0)) > 0 {
			w32.TranslateMessage(&msg)
			w32.DispatchMessage(&msg)
		}
	}()
	r := <-ready
	if r.err != nil {
		<-done
		return nil, r.err
	}
	// Keep pumping the launcher window until Vista has shown its workspace.
	closeLauncher := sync.OnceFunc(func() {
		select {
		case <-done:
			return
		default:
		}
		if user("PostThreadMessageW", uintptr(r.thread), w32.WM_QUIT, 0, 0) == 0 {
			t.Error("could not close the hosted foreground launcher")
			return
		}
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			t.Error("timed out closing the hosted foreground launcher")
		}
	})
	t.Cleanup(closeLauncher)
	return closeLauncher, nil
}

func TestLaunchRequiresForeground(t *testing.T) {
	startErr := errors.New("start failed")
	for _, tt := range []struct {
		name             string
		launcher, active w32.HWND
		wantStart        bool
	}{
		{"no launcher", 0, 0, false},
		{"another window", 1, 2, false},
		{"launcher is active", 1, 1, true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			starts := 0
			err := launchIfForeground(tt.launcher, func() w32.HWND { return tt.active }, func() error {
				starts++
				return startErr
			})
			if tt.wantStart {
				if starts != 1 || err != startErr {
					t.Fatalf("starts = %d; err = %v", starts, err)
				}
			} else if starts != 0 || err == nil {
				t.Fatalf("unexpected launch: starts = %d; err = %v", starts, err)
			}
		})
	}
}
