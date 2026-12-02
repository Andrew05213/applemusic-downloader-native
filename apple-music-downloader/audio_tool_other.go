//go:build !windows

package main

import "os/exec"

const audioToolSuffix = ""

func hideAudioTool(*exec.Cmd) {}
