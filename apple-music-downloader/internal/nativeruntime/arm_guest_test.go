package nativeruntime

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

type machineProcess struct {
	*fakeProcess
	machine string
}

func (p *machineProcess) GuestMachine() string { return p.machine }

func useARMGuest(t *testing.T, manifest string) {
	t.Helper()
	data, err := os.ReadFile(manifest)
	if err != nil {
		t.Fatal(err)
	}
	var b Bundle
	if err := json.Unmarshal(data, &b); err != nil {
		t.Fatal(err)
	}
	root := filepath.Dir(manifest)
	const qemu = "bin/qemu-system-aarch64"
	if err := os.Rename(filepath.Join(root, b.QEMU), filepath.Join(root, qemu)); err != nil {
		t.Fatal(err)
	}
	b.Files[qemu] = b.Files[b.QEMU]
	delete(b.Files, b.QEMU)
	for name := range b.Files {
		if strings.HasPrefix(name, "firmware/") {
			delete(b.Files, name)
		}
	}
	b.GuestArch, b.QEMU, b.Firmware = "arm64", qemu, ""
	data, err = json.Marshal(b)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(manifest, data, 0600); err != nil {
		t.Fatal(err)
	}
}

func TestARMGuestBootAndMachineEvidence(t *testing.T) {
	for _, tc := range []struct {
		name           string
		hvf, failFirst bool
		machine        string
		want           error
		boots          []string
	}{
		{"hardware", true, false, "aarch64", nil, []string{"hvf"}},
		{"software", false, false, "aarch64", nil, []string{"tcg"}},
		{"fallback", true, true, "aarch64", nil, []string{"hvf", "tcg"}},
		{"wrong machine", true, false, "x86_64", ErrBundleIdentity, []string{"hvf"}},
		{"missing machine", false, false, "", ErrGuestNotReady, []string{"tcg"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := testController(t)
			c.port, c.supportsHVF, c.readyTimeout = freePort(t), tc.hvf, 35*time.Millisecond
			useARMGuest(t, c.manifestPath)
			var boots []string
			c.start = func(cmd Command) (Process, error) {
				if filepath.Base(cmd.Path) != "qemu-system-aarch64" {
					t.Fatal(cmd.Path)
				}
				args := strings.Join(cmd.Args, " ")
				for _, required := range []string{"-machine virt", "console=ttyAMA0 ", "-device virtio-net-pci,netdev=guestnet,romfile=", "-device virtio-blk-pci,drive=statedisk", "hostfwd=tcp:127.0.0.1:"} {
					if !strings.Contains(args, required) {
						t.Fatalf("missing %s", required)
					}
				}
				if slices.Contains(cmd.Args, "-L") || strings.Contains(args, "e1000") {
					t.Fatal("unexpected PC hardware")
				}
				switch {
				case strings.Contains(args, "-accel hvf -cpu host "):
					boots = append(boots, "hvf")
				case strings.Contains(args, "-accel tcg,tb-size=64 -cpu cortex-a72 "):
					boots = append(boots, "tcg")
				default:
					t.Fatalf("unexpected CPU/accelerator: %s", args)
				}
				if len(boots) == 1 && tc.failFirst {
					return nil, ErrProcessStart
				}
				return &machineProcess{&fakeProcess{done: make(chan struct{})}, tc.machine}, nil
			}
			err := c.Start(context.Background())
			state := c.Snapshot()
			if !errors.Is(err, tc.want) || !slices.Equal(boots, tc.boots) || state.GuestMachine != tc.machine {
				t.Fatalf("start %v, boots %v, state %+v", err, boots, state)
			}
			if tc.want == nil && (state.Phase != "ready" || string(state.Accelerator) != boots[len(boots)-1]) {
				t.Fatal(state)
			}
			if tc.failFirst && state.AcceleratorFallback != ErrProcessStart.Error() {
				t.Fatal(state)
			}
		})
	}
}
