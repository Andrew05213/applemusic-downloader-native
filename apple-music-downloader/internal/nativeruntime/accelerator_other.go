//go:build !windows || (!amd64 && !arm64)

package nativeruntime

func hostSupportsWHPX() bool { return false }
