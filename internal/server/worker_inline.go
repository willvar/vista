package server

import (
	"bufio"
	"context"
	"io"

	workerprocess "vista/internal/worker"
)

// A sandboxed iOS app cannot re-execute itself as a Worker. Keep the same
// command/ACK/result streams and terminal accounting, without a child PID.
func (a *App) launchInProcessWorker(start context.Context, _ string) (*worker, *bufio.Scanner, error) {
	parent := a.ctx
	if parent == nil {
		parent = context.Background()
	}
	ctx, cancel := context.WithCancel(parent)
	commands, input := io.Pipe()
	output, results := io.Pipe()
	exit := make(chan error, 1)
	w := &worker{input: input, done: make(chan struct{}), inlineExit: exit, inlineStop: func() {
		cancel()
		_ = commands.Close()
		_ = output.Close()
	}}
	go func() {
		err := workerprocess.RunInProcess(ctx, a.configDir, commands, results)
		_ = commands.Close()
		_ = results.Close()
		exit <- err
	}()
	scanner, err := waitWorkerReady(start, output)
	if err != nil {
		a.discardWorker(w)
		return nil, nil, err
	}
	return w, scanner, nil
}
