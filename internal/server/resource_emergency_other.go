//go:build !linux && !darwin && !windows

package server

import "errors"

func storageFreeBytes(string) (uint64, error) {
	return 0, errors.ErrUnsupported
}
