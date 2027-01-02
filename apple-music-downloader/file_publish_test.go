package main

import (
	"errors"
	"testing"
	"time"
)

func TestRenamePublishedFileRetriesOnlyBoundedTransientConflicts(t *testing.T) {
	transient := errors.New("transient sharing conflict")
	permanent := errors.New("permanent rename failure")
	var attempts int
	var sleeps []time.Duration
	err := renamePublishedFileWith("from", "to",
		func(string, string) error {
			attempts++
			if attempts < 3 {
				return transient
			}
			return nil
		},
		func(err error) bool { return errors.Is(err, transient) },
		func(delay time.Duration) { sleeps = append(sleeps, delay) },
	)
	if err != nil || attempts != 3 || len(sleeps) != 2 || sleeps[0] != publishRenameDelays[0] || sleeps[1] != publishRenameDelays[1] {
		t.Fatalf("transient rename result err=%v attempts=%d sleeps=%v", err, attempts, sleeps)
	}

	attempts = 0
	err = renamePublishedFileWith("from", "to",
		func(string, string) error { attempts++; return permanent },
		func(err error) bool { return errors.Is(err, transient) },
		func(time.Duration) { t.Fatal("permanent failure slept") },
	)
	if !errors.Is(err, permanent) || attempts != 1 {
		t.Fatalf("permanent rename result err=%v attempts=%d", err, attempts)
	}

	attempts = 0
	err = renamePublishedFileWith("from", "to",
		func(string, string) error { attempts++; return transient },
		func(err error) bool { return errors.Is(err, transient) },
		func(time.Duration) {},
	)
	if !errors.Is(err, transient) || attempts != len(publishRenameDelays)+1 {
		t.Fatalf("bounded rename result err=%v attempts=%d want %d", err, attempts, len(publishRenameDelays)+1)
	}
}
