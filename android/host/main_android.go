package main

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"syscall"

	"vista/internal/launch"
	"vista/internal/server"
)

func main() {
	if len(os.Args) == 2 && os.Args[1] == "android-serve" {
		if err := serve(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	// Workers and the MCP host re-execute this packaged binary.
	launch.Run(func(bool) error { return errors.New("open the Vista Android app") }, func(err error) {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}, nil)
}

func serve() error {
	listener, err := server.ListenLocalAppSocket()
	if err != nil {
		if errors.Is(err, syscall.EADDRINUSE) {
			fmt.Fprintln(os.Stdout, "port-in-use")
		}
		return err
	}
	defer listener.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		// Only the foreground service holds the pipe open. EOF also handles
		// an unexpected Android host exit without orphaning the Go server.
		_, _ = io.Copy(io.Discard, os.Stdin)
		cancel()
	}()
	token := rand.Text()
	return server.Run(0, nil, server.RunOptions{
		Listener: listener, Parent: ctx, LocalAppToken: func() string { return token },
		OnListening: func() {
			if _, err := fmt.Fprintf(os.Stdout, "%d %s\n", listener.Addr().(*net.TCPAddr).Port, token); err != nil {
				cancel()
			}
		},
	})
}
