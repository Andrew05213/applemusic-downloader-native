//go:build windows

package main

import (
	"errors"
	"syscall"
)

func isTransientPublishError(err error) bool {
	// ERROR_ACCESS_DENIED, ERROR_SHARING_VIOLATION and ERROR_LOCK_VIOLATION.
	// Windows can report the first when a scanner still owns a just-closed file.
	return errors.Is(err, syscall.Errno(5)) || errors.Is(err, syscall.Errno(32)) || errors.Is(err, syscall.Errno(33))
}
