package main

import "C"

import (
	"errors"
	"log"
	"os"
	"path/filepath"
	"sync"
	"syscall"

	"vista/internal/server"
)

type endpoint struct {
	listener *server.AppListener
	done     <-chan struct{}
}

var startMu sync.Mutex
var deployed endpoint

// UIKit only closes loopback sockets while backgrounding. It does not wait
// behind Server/SQLite startup, which owns startMu on a worker thread.
var transport struct {
	sync.Mutex
	suspended bool
	listener  *server.AppListener
}

//export VistaSetForeground
func VistaSetForeground(active C.int) {
	transport.Lock()
	defer transport.Unlock()
	transport.suspended = active == 0
	if transport.suspended && transport.listener != nil {
		transport.listener.Pause()
	}
}

//export VistaStart
func VistaStart(home, release *C.char, origin, cookie **C.char) *C.char {
	startMu.Lock()
	defer startMu.Unlock()
	// Resuming does not stop a live server. A replacement can open the data
	// directory only after the previous Server has returned and released it.
	select {
	case <-deployed.done:
		deployed = endpoint{}
	default:
	}
	if deployed.listener == nil {
		var err error
		deployed, err = start(C.GoString(home), C.GoString(release))
		if err != nil {
			log.Printf("start Vista: %v", err)
			return localAppFailure(err)
		}
	}
	transport.Lock()
	defer transport.Unlock()
	if transport.suspended {
		return C.CString("Vista is in the background.")
	}
	listener := deployed.listener
	if err := listener.Resume(); err != nil {
		log.Printf("resume Vista loopback: %v", err)
		return localAppFailure(err)
	}
	*origin = C.CString("http://" + listener.Addr().String())
	*cookie = C.CString("vista_app=" + listener.Token() + "; Path=/; HttpOnly; SameSite=Strict")
	return nil
}

func localAppFailure(err error) *C.char {
	if errors.Is(err, syscall.EADDRINUSE) {
		return C.CString("port-in-use")
	}
	return C.CString("unavailable")
}

func start(home, release string) (endpoint, error) {
	if !filepath.IsAbs(home) {
		return endpoint{}, errors.New("invalid application home")
	}
	if err := os.Setenv("HOME", home); err != nil {
		return endpoint{}, err
	}
	if err := os.Setenv("VISTA_IOS_RELEASE", release); err != nil {
		return endpoint{}, err
	}
	transport.Lock()
	if transport.suspended {
		transport.Unlock()
		return endpoint{}, errors.New("application is in the background")
	}
	listener, err := server.ListenLocalApp()
	if err == nil {
		transport.listener = listener
	}
	transport.Unlock()
	if err != nil {
		return endpoint{}, err
	}
	ready, stopped, done := make(chan struct{}), make(chan error, 1), make(chan struct{})
	go func() {
		defer close(done)
		err := server.Run(listener.Port(), nil, server.RunOptions{
			Listener: listener, LocalAppToken: listener.Token, OnListening: func() { close(ready) },
		})
		stopped <- err
		if err != nil {
			log.Printf("Vista service stopped: %v", err)
		}
	}()
	select {
	case <-ready:
		return endpoint{listener: listener, done: done}, nil
	case err := <-stopped:
		if err == nil {
			err = errors.New("Vista stopped before accepting requests")
		}
		return endpoint{}, err
	}
}

func main() {} // c-archive; the executable starts with UIApplicationMain.
