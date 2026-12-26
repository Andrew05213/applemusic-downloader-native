package nativeruntime

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/Andrew05213/applemusic_downloader/internal/wrapperlite"
)

type machineProcess struct {
	*fakeProcess
	machine string
}

func (p *machineProcess) GuestMachine() string { return p.machine }

func TestBundleProfilesBindArchitectureAndWrapperPin(t *testing.T) {
	if expectedArchitecture != "amd64" || WrapperCommit != wrapperCommitAMD64 {
		t.Fatalf("wrong test host profile: %s %s", expectedArchitecture, WrapperCommit)
	}
	base := Bundle{SchemaVersion: 1, Kernel: "guest/kernel", Initramfs: "guest/initrd", SystemDisk: "guest/system.qcow2", DataTemplate: "guest/data.img", Files: map[string]FileIdentity{}}
	for _, name := range []string{"guest/kernel", "guest/initrd", "guest/system.qcow2", "guest/data.img"} {
		base.Files[name] = FileIdentity{SHA256: strings.Repeat("a", 64), Size: 1}
	}
	arm := base
	arm.Architecture, arm.WrapperCommit, arm.QEMU, arm.Firmware = "arm64", wrapperCommitARM64, "qemu/qemu-system-aarch64.exe", "qemu/share"
	arm.Files = map[string]FileIdentity{
		arm.QEMU:                   {SHA256: strings.Repeat("b", 64), Size: 1},
		"qemu/share/keymaps/en-us": {SHA256: strings.Repeat("a", 64), Size: 1},
		"guest/kernel":             {SHA256: strings.Repeat("a", 64), Size: 1}, "guest/initrd": {SHA256: strings.Repeat("a", 64), Size: 1},
		"guest/system.qcow2": {SHA256: strings.Repeat("a", 64), Size: 1}, "guest/data.img": {SHA256: strings.Repeat("a", 64), Size: 1},
	}
	arch, profile, err := validateBundleProfile(&arm, "arm64")
	if err != nil || arch != "arm64" || profile.guestMachine != "aarch64" {
		t.Fatalf("valid arm64 profile rejected: %v %v", arch, profile)
	}
	if _, _, err := validateBundleProfile(&arm, "amd64"); !errors.Is(err, ErrBundleInvalid) {
		t.Fatalf("arm64 bundle accepted by amd64 host: %v", err)
	}
	arm.WrapperCommit = wrapperCommitAMD64
	if _, _, err := validateBundleProfile(&arm, "arm64"); !errors.Is(err, ErrBundleInvalid) {
		t.Fatalf("wrong Wrapper pin accepted: %v", err)
	}
	arm.WrapperCommit, arm.QEMU = wrapperCommitARM64, "qemu/qemu-system-x86_64.exe"
	if _, _, err := validateBundleProfile(&arm, "arm64"); !errors.Is(err, ErrBundleInvalid) {
		t.Fatalf("x64 QEMU accepted in arm64 bundle: %v", err)
	}
}

func arm64CommandBundle() *Bundle {
	files := map[string]FileIdentity{}
	for _, name := range []string{"bin/qemu-system-aarch64.exe", "firmware/keymaps/en-us", "guest/kernel", "guest/initrd", "guest/system.qcow2", "guest/blank.img"} {
		files[name] = FileIdentity{SHA256: strings.Repeat("a", 64), Size: 1}
	}
	return &Bundle{SchemaVersion: 1, Architecture: "arm64", WrapperCommit: wrapperCommitARM64,
		QEMU: "bin/qemu-system-aarch64.exe", Firmware: "firmware", Kernel: "guest/kernel", Initramfs: "guest/initrd", SystemDisk: "guest/system.qcow2", DataTemplate: "guest/blank.img", Files: files}
}

func TestARM64CommandUsesVirtAndMMIODevices(t *testing.T) {
	b := arm64CommandBundle()
	state := t.TempDir()
	inputs := b.runtimeInputsDirectory(state)
	cmd := b.command(state, 12340, 40123, acceleratorTCG)
	joined := strings.Join(cmd.Args, " ")
	for _, required := range []string{
		"-machine virt", "-accel tcg,tb-size=64", "-cpu max", "console=ttyAMA0 quiet net.ifnames=0",
		"hostfwd=tcp:127.0.0.1:12340-:12340", "-device virtio-net-device,netdev=guestnet",
		"-drive file=data.img,format=raw,if=none,id=userdata", "-device virtio-blk-device,drive=userdata,serial=amdl-data",
		"-drive file=" + inputs + "/system.qcow2,format=qcow2,if=none,id=systemdisk,readonly=on",
		"-device virtio-blk-device,drive=systemdisk,serial=amdl-system", "serial=amdl-system", "readonly=on",
	} {
		if required == "" || !strings.Contains(joined, required) {
			t.Fatalf("missing %q in %s", required, joined)
		}
	}
	for _, forbidden := range []string{"e1000", "virtio-net-pci", "virtio-blk-pci", "ttyS0", "biosdevname"} {
		if strings.Contains(joined, forbidden) {
			t.Fatalf("unexpected x64 device %q in %s", forbidden, joined)
		}
	}
	hardware := strings.Join(b.command(t.TempDir(), 12340, 0, acceleratorWHPX).Args, " ")
	if !strings.Contains(hardware, "-accel whpx -cpu host") || strings.Contains(hardware, "kernel-irqchip") {
		t.Fatalf("unexpected arm64 WHPX args: %s", hardware)
	}
	b.Isolated = true
	isolated := strings.Join(b.command(t.TempDir(), 12340, 40123, acceleratorTCG).Args, " ")
	if !strings.Contains(isolated, "restrict=on") || strings.Contains(isolated, "music-dns-port") {
		t.Fatalf("isolated arm64 networking changed: %s", isolated)
	}
}

func TestARM64ReadinessRequiresNativeMachineEvidence(t *testing.T) {
	status := fakeStatus(func(context.Context) (wrapperlite.Status, error) {
		return wrapperlite.Status{Regions: []string{"us"}}, nil
	})
	for _, tc := range []struct {
		name, machine string
		want          error
	}{
		{"native", "aarch64", nil},
		{"wrong", "x86_64", ErrBundleIdentity},
		{"missing", "", ErrGuestNotReady},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := &Controller{pollInterval: time.Millisecond}
			process := &machineProcess{fakeProcess: &fakeProcess{done: make(chan struct{})}, machine: tc.machine}
			_, err := c.waitForGuest(context.Background(), process, status, 20*time.Millisecond, "aarch64")
			if !errors.Is(err, tc.want) {
				t.Fatalf("got %v, want %v", err, tc.want)
			}
		})
	}
}
