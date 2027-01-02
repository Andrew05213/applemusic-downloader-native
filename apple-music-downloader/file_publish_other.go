//go:build !windows

package main

func isTransientPublishError(error) bool { return false }
