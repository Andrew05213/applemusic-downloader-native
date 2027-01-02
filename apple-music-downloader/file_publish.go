package main

import (
	"os"
	"time"
)

// These delays are only used when Windows reports a transient sharing or
// access conflict while another process is releasing a freshly closed file.
// Permanent errors are returned immediately, and the delay budget is bounded.
var publishRenameDelays = []time.Duration{
	20 * time.Millisecond,
	40 * time.Millisecond,
	80 * time.Millisecond,
	120 * time.Millisecond,
	200 * time.Millisecond,
	300 * time.Millisecond,
	400 * time.Millisecond,
}

func renamePublishedFile(from, to string) error {
	return renamePublishedFileWith(from, to, os.Rename, isTransientPublishError, time.Sleep)
}

func renamePublishedFileWith(from, to string, rename func(string, string) error, transient func(error) bool, sleep func(time.Duration)) error {
	err := rename(from, to)
	if err == nil || !transient(err) {
		return err
	}
	for _, delay := range publishRenameDelays {
		sleep(delay)
		if err = rename(from, to); err == nil || !transient(err) {
			return err
		}
	}
	return err
}
