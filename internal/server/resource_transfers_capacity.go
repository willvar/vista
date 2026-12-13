package server

import (
	"context"
	"errors"
	"os"
	"runtime"
	"syscall"

	"vista/internal/resources"
)

// Keep reservation integration local while the library API lands.
type transferReservations interface {
	Reserve(context.Context, resources.Stamp, string, int64) error
	Release(context.Context, string) error
}

func (a *App) transferCapacity() transferReservations {
	if a.transfers.capacity != nil {
		return a.transfers.capacity
	}
	capacity, _ := any(resources.Library{StateDir: a.dir}).(transferReservations)
	return capacity
}

func transferNoSpace(err error) bool {
	var sqlite interface{ Code() int }
	return errors.Is(err, syscall.ENOSPC) || errors.Is(err, syscall.EDQUOT) ||
		runtime.GOOS == "windows" && (errors.Is(err, syscall.Errno(112)) || errors.Is(err, syscall.Errno(39))) ||
		errors.As(err, &sqlite) && sqlite.Code() == 13 // SQLITE_FULL
}

func withTransferReservation(ctx context.Context, id string) context.Context {
	return ctx
}

// The file is durable, verified, positioned at byte zero and remains owned by
// the transfer until its receipt commits. Do not stage another copy for remote storage.
func publishTransfer(ctx context.Context, library resources.Library, stamp resources.Stamp, f *os.File, ref resources.Ref) error {
	backend, err := library.OpenBackend(ctx, stamp.BackendID)
	if err != nil {
		return err
	}
	defer backend.Close()
	return backend.PutFile(ctx, f, ref.Hash, ref.Bytes)
}
