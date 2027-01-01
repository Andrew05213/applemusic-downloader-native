package nativeruntime

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// Exercise the production controller with the installed ARM64 runtime. Only
// this fixture's QEMU handle is stopped. Never look up a process by name.
func TestWoAOfflineRecovery(t *testing.T) {
	manifest := os.Getenv("AMDL_WOA_RECOVERY_BUNDLE")
	if manifest == "" {
		t.Skip("requires the installed, isolated WoA fixture")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Minute)
	defer cancel()
	bundle, err := ReadBundleInfo(ctx, manifest)
	if err != nil || !bundle.Isolated || bundle.ControlProtocol != 1 || expectedArchitecture != "arm64" {
		t.Fatal("isolated ARM64 runtime required")
	}
	dir := t.TempDir()
	c := NewDesktopController(manifest, dir, freePort(t))
	defer c.Stop()
	c.supportsWHPX = func() bool { return false } // recovery is independent of hardware availability
	normalTimeout := c.readyTimeout
	c.readyTimeout = time.Second
	var owned Process
	starts := 0
	c.start = func(cmd Command) (Process, error) {
		net := slices.Index(cmd.Args, "-netdev")
		if commandAccel(t, cmd) != acceleratorTCG || net < 0 || net+1 >= len(cmd.Args) || !strings.Contains(cmd.Args[net+1], "restrict=on") {
			t.Fatal("unexpected guest command")
		}
		if owned != nil {
			select {
			case <-owned.Done():
			default:
				t.Fatal("overlapping guests")
			}
		}
		starts++
		if starts == 1 {
			cmd.Args = append(cmd.Args, "-S")
		}
		p, err := startProcess(cmd)
		owned = p
		return p, err
	}
	if err := c.Start(ctx); !errors.Is(err, ErrGuestNotReady) || c.Snapshot().Phase != "failed" || owned == nil {
		t.Fatalf("expected a controlled timeout, got %v", err)
	}
	disk := filepath.Join(dir, "data-arm64.img")
	before, err := os.Stat(disk)
	if err != nil || before.Size() == 0 {
		t.Fatal("missing original disk")
	}
	c.readyTimeout = normalTimeout
	for attempt := 1; attempt <= 2; attempt++ {
		if err := c.Start(ctx); err != nil {
			t.Fatalf("retry %d: %v", attempt, err)
		}
		session, err := c.Session(ctx)
		s := c.Snapshot()
		if err != nil || session.State != "needs_login" || s.SessionVerified || s.Phase != "ready" || s.GuestMachine != "aarch64" || s.Accelerator != acceleratorTCG || s.AcceleratorFallback != "" {
			t.Fatal("retry did not restore isolated ARM64 guest")
		}
		info, err := os.Stat(disk)
		if err != nil || !os.SameFile(before, info) || before.Size() != info.Size() {
			t.Fatal("disk changed during recovery")
		}
		if attempt == 1 {
			if owned.Stop() != nil {
				t.Fatal("failed to stop fixture guest")
			}
			for until := time.Now().Add(10 * time.Second); time.Now().Before(until) && c.Snapshot().Phase == "ready"; {
				time.Sleep(50 * time.Millisecond)
			}
			if state := c.Snapshot(); state.Phase != "failed" || state.Code != ErrGuestExited.Error() {
				t.Fatal("unexpected exit was not observed")
			}
		}
	}
	if starts != 3 || c.Stop() != nil {
		t.Fatal("unexpected guest count or cleanup failure")
	}
	t.Log("woa_recovery timeout=passed exit=passed retries=2 disk=preserved guest=aarch64 session=needs_login")
}
