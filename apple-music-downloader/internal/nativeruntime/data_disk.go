package nativeruntime

import (
	"context"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// Keep one lock across both architectures, including the WHPX -> TCG retry.
// disk is an ASCII basename selected under the lock, never a manifest path.
type runtimeState struct {
	io.Closer
	dir  string
	disk string
}

// The original build-guest{,-arm64}.sh recipes already assign different
// ext4 UUIDs. A used disk no longer hashes like its pristine template.
func diskArchitecture(file string, size int64, template os.FileInfo) (string, error) {
	info, err := os.Lstat(file)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil || !info.Mode().IsRegular() || info.Size() != size || (template != nil && os.SameFile(template, info)) {
		return "", ErrInvalidState
	}
	f, err := os.Open(file)
	if err != nil {
		return "", ErrInvalidState
	}
	defer f.Close()
	// ext4 primary superblock: magic, filesystem UUID and volume label.
	var sb [0x88]byte
	if _, err := f.ReadAt(sb[:], 1024); err != nil || sb[0x38] != 0x53 || sb[0x39] != 0xef ||
		strings.TrimRight(string(sb[0x78:]), "\x00") != "AMDLV2" {
		return "", ErrInvalidState
	}
	switch hex.EncodeToString(sb[0x68:0x78]) {
	case "5d3be52649264d35b4f52b8ec0784c01":
		return "amd64", nil
	case "5d3be52649264d35b4f52b8ec0784c02":
		return "arm64", nil
	default:
		return "", ErrInvalidState
	}
}

// Keep a recognized legacy data.img in place. New images have distinct names
// so switching architectures never replaces a disk or copies its session.
func prepareDataDisk(ctx context.Context, b *Bundle, dir string) (string, error) {
	arch := b.Architecture
	if arch != "amd64" && arch != "arm64" {
		return "", ErrBundleInvalid
	}
	identity := b.Files[b.DataTemplate]
	template, err := b.resolve(b.DataTemplate)
	if err != nil {
		return "", err
	}
	templateInfo, err := os.Stat(template)
	if err != nil {
		return "", ErrBundleIdentity
	}
	if owner, err := diskArchitecture(template, identity.Size, nil); err != nil || owner != arch {
		return "", ErrBundleIdentity
	}

	legacy, err := diskArchitecture(filepath.Join(dir, "data.img"), identity.Size, templateInfo)
	if err != nil {
		return "", err
	}
	name := "data-" + arch + ".img"
	destination := filepath.Join(dir, name)
	owner, err := diskArchitecture(destination, identity.Size, templateInfo)
	if err != nil {
		return "", err
	}
	if owner != "" {
		if owner != arch || legacy == arch {
			// Never guess between two same-architecture histories.
			return "", ErrInvalidState
		}
		return name, nil
	}
	if legacy == arch {
		return "data.img", nil
	}
	if err := copyRuntimeInput(ctx, template, destination, identity); err != nil {
		return "", err
	}
	return name, nil
}
