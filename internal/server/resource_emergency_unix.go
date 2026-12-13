//go:build linux || darwin

package server

import "golang.org/x/sys/unix"

func storageFreeBytes(dir string) (uint64, error) {
	var fs unix.Statfs_t
	if err := unix.Statfs(dir, &fs); err != nil {
		return 0, err
	}
	// Some filesystems report negative available blocks as unsigned
	// values. Don't mistake depleted user space for privileged blocks.
	if fs.Bavail > fs.Blocks || fs.Bsize <= 0 {
		return 0, nil
	}
	return uint64(fs.Bavail) * uint64(fs.Bsize), nil
}
