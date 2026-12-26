//go:build !arm64

package nativeruntime

// WrapperCommit is the pinned Wrapper Lite source for this host build.
const WrapperCommit = wrapperCommitAMD64

const expectedArchitecture = "amd64"
