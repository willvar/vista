//go:build !windows

package instance

func replaceRecord(rename func() error) error { return rename() }
