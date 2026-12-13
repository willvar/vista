package server

import (
	"errors"
	"runtime"
	"syscall"
)

func transferNoSpace(err error) bool {
	var sqlite interface{ Code() int }
	return errors.Is(err, syscall.ENOSPC) || errors.Is(err, syscall.EDQUOT) ||
		runtime.GOOS == "windows" && (errors.Is(err, syscall.Errno(112)) || errors.Is(err, syscall.Errno(39))) ||
		errors.As(err, &sqlite) && sqlite.Code() == 13 // SQLITE_FULL
}
