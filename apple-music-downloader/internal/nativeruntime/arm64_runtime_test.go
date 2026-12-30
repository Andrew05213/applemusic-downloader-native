package nativeruntime

import (
	"context"
	"errors"
	"runtime"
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

func bundleForProfile(architecture, wrapperCommit, qemu, firmwareFile string) Bundle {
	base := Bundle{SchemaVersion: 1, Kernel: "guest/kernel", Initramfs: "guest/initrd", SystemDisk: "guest/system.qcow2", DataTemplate: "guest/data.img", Files: map[string]FileIdentity{}}
	for _, name := range []string{"guest/kernel", "guest/initrd", "guest/system.qcow2", "guest/data.img"} {
		base.Files[name] = FileIdentity{SHA256: strings.Repeat("a", 64), Size: 1}
	}
	b := base
	b.Architecture, b.WrapperCommit, b.QEMU, b.Firmware = architecture, wrapperCommit, qemu, "qemu/share"
	b.Files = map[string]FileIdentity{
		b.QEMU:                          {SHA256: strings.Repeat("b", 64), Size: 1},
		b.Firmware + "/" + firmwareFile: {SHA256: strings.Repeat("a", 63) + "0", Size: 1},
		"guest/kernel":                  {SHA256: strings.Repeat("a", 64), Size: 1}, "guest/initrd": {SHA256: strings.Repeat("a", 64), Size: 1},
		"guest/system.qcow2": {SHA256: strings.Repeat("a", 64), Size: 1}, "guest/data.img": {SHA256: strings.Repeat("a", 64), Size: 1},
	}
	return b
}

func TestBundleProfilesBindArchitectureAndWrapperPin(t *testing.T) {
	profiles := []struct {
		name, arch, commit, qemu, firmwareFile, guestMachine string
	}{
		{"amd64", "amd64", wrapperCommitAMD64, "qemu/qemu-system-x86_64.exe", "bios-256k.bin", "x86_64"},
		{"arm64", "arm64", wrapperCommitARM64, "qemu/qemu-system-aarch64.exe", "keymaps/en-us", "aarch64"},
	}
	for _, tc := range profiles {
		t.Run(tc.name+" profile", func(t *testing.T) {
			bundle := bundleForProfile(tc.arch, tc.commit, tc.qemu, tc.firmwareFile)
			arch, profile, err := validateBundleProfile(&bundle, tc.arch)
			if err != nil || arch != tc.arch || profile.wrapperCommit != tc.commit || profile.qemuExecutable != strings.TrimPrefix(tc.qemu, "qemu/") || profile.guestMachine != tc.guestMachine {
				t.Fatalf("valid %s profile rejected: arch=%q profile=%+v err=%v", tc.arch, arch, profile, err)
			}
			for _, other := range profiles {
				if other.arch == tc.arch {
					continue
				}
				if _, _, err := validateBundleProfile(&bundle, other.arch); !errors.Is(err, ErrBundleInvalid) {
					t.Fatalf("%s bundle accepted by %s host: %v", tc.arch, other.arch, err)
				}
				wrongPin := bundle
				wrongPin.WrapperCommit = other.commit
				if _, _, err := validateBundleProfile(&wrongPin, tc.arch); !errors.Is(err, ErrBundleInvalid) {
					t.Fatalf("wrong Wrapper pin for %s accepted: %v", tc.arch, err)
				}
				wrongQEMU := bundle
				wrongQEMU.QEMU = other.qemu
				if _, _, err := validateBundleProfile(&wrongQEMU, tc.arch); !errors.Is(err, ErrBundleInvalid) {
					t.Fatalf("%s QEMU accepted by %s profile: %v", other.arch, tc.arch, err)
				}
			}
		})
	}
}

func TestCompiledHostProfileMatchesRuntimeArchitecture(t *testing.T) {
	type hostExpectation struct {
		commit, qemu, firmwareFile, guestMachine string
	}
	expectations := map[string]hostExpectation{
		"amd64": {commit: wrapperCommitAMD64, qemu: "qemu-system-x86_64.exe", firmwareFile: "bios-256k.bin", guestMachine: "x86_64"},
		"arm64": {commit: wrapperCommitARM64, qemu: "qemu-system-aarch64.exe", firmwareFile: "keymaps/en-us", guestMachine: "aarch64"},
	}
	expected, ok := expectations[runtime.GOARCH]
	if !ok {
		t.Fatalf("unsupported test host architecture %q", runtime.GOARCH)
	}
	if expectedArchitecture != runtime.GOARCH || WrapperCommit != expected.commit {
		t.Fatalf("compiled host profile mismatch: expected %s/%s, got %s/%s", runtime.GOARCH, expected.commit, expectedArchitecture, WrapperCommit)
	}
	profile, ok := runtimeProfiles[expectedArchitecture]
	if !ok || profile.qemuExecutable != expected.qemu || profile.guestMachine != expected.guestMachine || profile.wrapperCommit != expected.commit {
		t.Fatalf("runtime profile mismatch for %s: %+v", runtime.GOARCH, profile)
	}
	bundle := bundleForProfile(runtime.GOARCH, expected.commit, "qemu/"+expected.qemu, expected.firmwareFile)
	if _, _, err := validateBundleProfile(&bundle, expectedArchitecture); err != nil {
		t.Fatalf("compiled %s host rejected its own profile: %v", runtime.GOARCH, err)
	}
	for _, other := range []string{"amd64", "arm64"} {
		if other == runtime.GOARCH {
			continue
		}
		if _, _, err := validateBundleProfile(&bundle, other); !errors.Is(err, ErrBundleInvalid) {
			t.Fatalf("%s host accepted %s test profile: %v", other, runtime.GOARCH, err)
		}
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
	disk := &runtimeState{dir: state, disk: "data-arm64.img"}
	cmd := b.command(disk, 12340, 40123, acceleratorTCG)
	joined := strings.Join(cmd.Args, " ")
	for _, required := range []string{
		"-machine virt", "-accel tcg,tb-size=64", "-cpu max", "console=ttyAMA0 quiet net.ifnames=0",
		"hostfwd=tcp:127.0.0.1:12340-:12340", "-device virtio-net-device,netdev=guestnet",
		"-drive file=data-arm64.img,format=raw,if=none,id=userdata", "-device virtio-blk-device,drive=userdata,serial=amdl-data",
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
	hardware := strings.Join(b.command(disk, 12340, 0, acceleratorWHPX).Args, " ")
	if !strings.Contains(hardware, "-accel whpx -cpu host") || strings.Contains(hardware, "kernel-irqchip") {
		t.Fatalf("unexpected arm64 WHPX args: %s", hardware)
	}
	b.Isolated = true
	isolated := strings.Join(b.command(disk, 12340, 40123, acceleratorTCG).Args, " ")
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
