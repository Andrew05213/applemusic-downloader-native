//go:build windows

package main

import (
	"fmt"
	"syscall"
	"testing"
)

func TestWindowsPublishRetriesOnlySharingAndLockConflicts(t *testing.T) {
	for _, code := range []syscall.Errno{5, 32, 33} {
		if !isTransientPublishError(fmt.Errorf("rename: %w", code)) {
			t.Fatalf("Windows error %d was not treated as transient", code)
		}
	}
	for _, code := range []syscall.Errno{2, 3, 123} {
		if isTransientPublishError(fmt.Errorf("rename: %w", code)) {
			t.Fatalf("Windows error %d was treated as transient", code)
		}
	}
}
