package nativeruntime

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	_ "modernc.org/sqlite"
)

// Same size, magic and label on both architectures, just like the shipped
// images. Only synthesize the fields needed by the runtime; never mount them.
func testDataDisk(t *testing.T, arch string) []byte {
	t.Helper()
	uuid := map[string]string{
		"amd64": "5d3be526-4926-4d35-b4f5-2b8ec0784c01",
		"arm64": "5d3be526-4926-4d35-b4f5-2b8ec0784c02",
	}[arch]
	id, err := hex.DecodeString(strings.ReplaceAll(uuid, "-", ""))
	if err != nil || len(id) != 16 {
		t.Fatal("bad test disk architecture")
	}
	data := make([]byte, 4096)
	copy(data[1080:], []byte{0x53, 0xef})
	copy(data[1128:], id)
	copy(data[1144:], "AMDLV2")
	return data
}

func diskFixture(t *testing.T, arch string) *Bundle {
	t.Helper()
	b := &Bundle{root: t.TempDir(), Architecture: arch, DataTemplate: "blank.img", QEMU: runtimeProfiles[arch].qemuExecutable}
	data := testDataDisk(t, arch)
	sum := sha256.Sum256(data)
	b.Files = map[string]FileIdentity{b.DataTemplate: {Size: int64(len(data)), SHA256: hex.EncodeToString(sum[:])}}
	writeFixture(t, filepath.Join(b.root, b.DataTemplate), data)
	return b
}

func writeFixture(t *testing.T, file string, value []byte) {
	t.Helper()
	if err := os.WriteFile(file, value, 0600); err != nil {
		t.Fatal(err)
	}
}

func checkFixture(t *testing.T, file string, want []byte) {
	t.Helper()
	got, err := os.ReadFile(file)
	if err != nil || !bytes.Equal(got, want) {
		t.Fatalf("%s changed or missing: %v", filepath.Base(file), err)
	}
}

// The desktop stores task history and download preferences together, outside
// runtime/. Check the entire closed SQLite file after each switch.
func testJobDatabase(t *testing.T, profile string) []byte {
	t.Helper()
	file := filepath.Join(profile, "jobs.db")
	db, err := sql.Open("sqlite", file)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`
		CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT, output_directory TEXT);
		INSERT INTO jobs VALUES ('test-task', 'queued', 'fixture-downloads');
		CREATE TABLE service_settings (key TEXT PRIMARY KEY, value TEXT);
		INSERT INTO service_settings VALUES ('native_download_directory', 'fixture-downloads'),
			('download_concurrency', '2'), ('downloadPreferences.v1', '{"language":"zh-CN"}');`)
	closeErr := db.Close()
	if err != nil || closeErr != nil {
		t.Fatalf("create offline database: %v %v", err, closeErr)
	}
	data, err := os.ReadFile(file)
	if err != nil || len(data) == 0 {
		t.Fatal("missing offline database")
	}
	return data
}

func TestDataDiskArchitectureSwitch(t *testing.T) {
	for _, pair := range [][2]string{{"amd64", "arm64"}, {"arm64", "amd64"}} {
		for _, legacy := range []bool{true, false} {
			first, second := pair[0], pair[1]
			firstDisk := "data-" + first + ".img"
			if legacy {
				firstDisk = "data.img"
			}
			t.Run(first+"-"+firstDisk+"-to-"+second+"-and-back", func(t *testing.T) {
				ctx := context.Background()
				profile := t.TempDir()
				dir := filepath.Join(profile, "runtime")
				if err := os.Mkdir(dir, 0700); err != nil {
					t.Fatal(err)
				}
				jobs := testJobDatabase(t, profile)
				prefs := filepath.Join(profile, "Preferences")
				writeFixture(t, prefs, []byte("synthetic user preferences"))
				a, b := diskFixture(t, first), diskFixture(t, second)
				secondDisk := "data-" + second + ".img"
				firstContent, secondContent := testDataDisk(t, first), testDataDisk(t, second)
				if legacy {
					firstContent[3000] = 1
					writeFixture(t, filepath.Join(dir, firstDisk), firstContent)
				}

				boot := func(bundle, other *Bundle, name string, want []byte) {
					t.Helper()
					state, err := prepareState(ctx, bundle, dir)
					if err != nil {
						t.Fatal(err)
					}
					defer state.Close()
					if state.disk != name {
						t.Fatalf("selected %q, expected %q", state.disk, name)
					}
					for _, accel := range []qemuAccelerator{acceleratorTCG, acceleratorWHPX} {
						cmd := bundle.command(state, 12340, 0, accel)
						args := strings.Join(cmd.Args, " ")
						if cmd.Cwd != dir || strings.Count(args, "id=userdata") != 1 ||
							!strings.Contains(args, "file="+name+",format=raw,if=none,id=userdata") {
							t.Fatal("guest did not receive the selected disk")
						}
					}
					if _, err := prepareState(ctx, other, dir); !errors.Is(err, ErrStateInUse) {
						t.Fatalf("architectures did not share the lock: %v", err)
					}
					checkFixture(t, filepath.Join(dir, name), want)
					checkFixture(t, filepath.Join(profile, "jobs.db"), jobs)
					checkFixture(t, prefs, []byte("synthetic user preferences"))
				}
				boot(a, b, firstDisk, firstContent)
				firstContent[3001] = 2
				writeFixture(t, filepath.Join(dir, firstDisk), firstContent)
				boot(b, a, secondDisk, secondContent)
				checkFixture(t, filepath.Join(dir, firstDisk), firstContent)
				secondContent[3002] = 3
				writeFixture(t, filepath.Join(dir, secondDisk), secondContent)
				boot(a, b, firstDisk, firstContent)
				boot(b, a, secondDisk, secondContent)
				for _, bundle := range []*Bundle{a, b} {
					checkFixture(t, filepath.Join(bundle.root, bundle.DataTemplate), testDataDisk(t, bundle.Architecture))
				}
			})
		}
	}
}

func TestDataDiskRejectsAmbiguousOrDamagedImages(t *testing.T) {
	ctx := context.Background()
	b := diskFixture(t, "arm64")
	arm := testDataDisk(t, "arm64")
	x64 := testDataDisk(t, "amd64")
	corrupt := func(offset int) []byte {
		data := bytes.Clone(arm)
		data[offset] ^= 1
		return data
	}
	for _, tc := range []struct {
		name            string
		legacy, current []byte
	}{
		{"unknown UUID", corrupt(1128), nil},
		{"bad magic", corrupt(1080), nil},
		{"bad label", corrupt(1144), nil},
		{"truncated", arm[:1024], nil},
		{"misnamed foreign image", nil, x64},
		{"corrupt current", x64, corrupt(1128)},
		{"two histories", arm, arm},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			files := map[string][]byte{"data.img": tc.legacy, "data-arm64.img": tc.current}
			for name, content := range files {
				if content != nil {
					writeFixture(t, filepath.Join(dir, name), content)
				}
			}
			for range 2 { // A rejected disk must not leak the lease.
				if _, err := prepareState(ctx, b, dir); !errors.Is(err, ErrInvalidState) {
					t.Fatalf("unsafe state accepted or lock leaked: %v", err)
				}
			}
			for name, content := range files {
				file := filepath.Join(dir, name)
				if content != nil {
					checkFixture(t, file, content)
				} else if _, err := os.Lstat(file); !errors.Is(err, os.ErrNotExist) {
					t.Fatal("unexpected replacement disk")
				}
			}
		})
	}
}

func TestDataDiskInvalidStatePreventsGuestLaunch(t *testing.T) {
	c := testController(t)
	c.port = freePort(t)
	if err := os.Mkdir(c.stateDir, 0700); err != nil {
		t.Fatal(err)
	}
	unknown := make([]byte, len(testDataDisk(t, expectedArchitecture)))
	file := filepath.Join(c.stateDir, "data.img")
	writeFixture(t, file, unknown)
	c.start = func(Command) (Process, error) {
		t.Fatal("unrecognized disk reached the guest")
		return nil, nil
	}
	if err := c.Start(context.Background()); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("unexpected startup result: %v", err)
	}
	if s := c.Snapshot(); s.Stage != "runtime_state" || s.Code != ErrInvalidState.Error() {
		t.Fatalf("unexpected diagnostic: %+v", s)
	}
	checkFixture(t, file, unknown)
}

func TestDataDiskRejectsTemplateAlias(t *testing.T) {
	b := diskFixture(t, "amd64")
	dir := t.TempDir()
	if err := os.Link(filepath.Join(b.root, b.DataTemplate), filepath.Join(dir, "data.img")); err != nil {
		t.Skipf("hard links unavailable: %v", err)
	}
	if _, err := prepareState(context.Background(), b, dir); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("template would be mounted writable: %v", err)
	}
}

func TestDataDiskFailedCopyIsNotReused(t *testing.T) {
	b := diskFixture(t, "arm64")
	dir := t.TempDir()
	// Simulate a source change after bundle verification, retaining a valid header.
	changed := testDataDisk(t, b.Architecture)
	changed[3000] = 7
	writeFixture(t, filepath.Join(b.root, b.DataTemplate), changed)
	for range 2 {
		if _, err := prepareState(context.Background(), b, dir); !errors.Is(err, ErrBundleIdentity) {
			t.Fatalf("bad image accepted or retained: %v", err)
		}
	}
}

func TestDataDiskRejectsMismatchedTemplate(t *testing.T) {
	b := diskFixture(t, "amd64")
	b.Architecture = "arm64"
	dir := t.TempDir()
	if _, err := prepareState(context.Background(), b, dir); !errors.Is(err, ErrBundleIdentity) {
		t.Fatalf("wrong-architecture template: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "data-arm64.img")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("unverified template copied")
	}
}
