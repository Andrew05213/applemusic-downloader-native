package main

import (
	"os/exec"
	"syscall"
)

const audioToolSuffix = ".exe"

func hideAudioTool(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true} }
