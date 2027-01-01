package main

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	appconfig "github.com/Andrew05213/applemusic_downloader/internal/config"
	"github.com/Andrew05213/applemusic_downloader/utils/structs"
)

// Drive the same path used by the isolated child. Only fixture catalog and
// cover responses can be read; no music, credentials or external API needed.
func TestCollectionOutputForAlbumSingleAndPlaylist(t *testing.T) {
	oldConfig, oldTransport, oldRetry, oldSong := Config, http.DefaultTransport, legacyRetrySourceIDs, dl_song
	oldAAC, oldAtmos, oldSelect, oldDebug, oldCounter, oldDone := dl_aac, dl_atmos, dl_select, debug_mode, counter, okDict
	t.Cleanup(func() {
		Config, http.DefaultTransport, legacyRetrySourceIDs, dl_song = oldConfig, oldTransport, oldRetry, oldSong
		dl_aac, dl_atmos, dl_select, debug_mode, counter, okDict = oldAAC, oldAtmos, oldSelect, oldDebug, oldCounter, oldDone
	})
	dl_aac, dl_atmos, dl_select, debug_mode, counter, okDict = false, false, false, false, structs.Counter{}, map[string][]int{}
	legacyRetrySourceIDs = map[string]struct{}{"not-in-fixture": {}}
	const collection = `{"data":[{"id":"123","attributes":{"name":"合/集","artistName":"艺人","releaseDate":"2025-02-01","artwork":{"url":"https://fixture.invalid/cover.jpg"}},"relationships":{"tracks":{"data":[{"id":"456","type":"songs","attributes":{"extendedAssetUrls":{"enhancedHls":"unused"}}}]}}}]}`
	http.DefaultTransport = catalogEquivalentTransport(func(r *http.Request) (*http.Response, error) {
		var body string
		switch r.URL.Path {
		case "/v1/catalog/us/songs/456":
			body = `{"data":[{"id":"456","relationships":{"albums":{"data":[{"id":"123"}]}}}]}`
		case "/v1/catalog/us/albums/123", "/v1/catalog/us/playlists/pl.example":
			body = collection
		case "/cover.jpg":
			body = "fixture artwork"
		default:
			return nil, fmt.Errorf("unexpected fixture request: %s", r.URL.Path)
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header), Request: r}, nil
	})
	ctx := context.Background()
	for _, tc := range []struct{ kind, template, artist, folder string }{
		{"album", "", "艺人", "合_集"},
		{"album", "{album} [{id}]", "艺人", "合_集 [123]"},
		{"song", "{year} {artist} - {album}", "艺人", "2025 艺人 - 合_集"},
		{"playlist", "{artist} - {album} [{id}]", "Apple Music", "Apple Music - 合_集 [pl.example]"},
	} {
		t.Run(tc.kind+"/"+tc.template, func(t *testing.T) {
			Config = appconfig.Defaults()
			configureJobOutputDirectories(t.TempDir())
			Config.FolderFormat = tc.template
			dl_song = false
			var err error
			switch tc.kind {
			case "album":
				err = ripAlbumContext(ctx, "123", "fixture", "us", "", "")
			case "song":
				err = ripSongContext(ctx, "456", "fixture", "us", "")
			case "playlist":
				err = ripPlaylistContext(ctx, "pl.example", "fixture", "us", "")
			}
			if err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(Config.AlacSaveFolder, tc.artist, tc.folder, "cover.jpg")
			content, err := os.ReadFile(path)
			if err != nil || string(content) != "fixture artwork" {
				t.Fatalf("wrong collection output at %q: %v", path, err)
			}
		})
	}
}

func TestCustomFolderRejectsRedirectedDirectory(t *testing.T) {
	oldAAC, oldAtmos := dl_aac, dl_atmos
	t.Cleanup(func() { dl_aac, dl_atmos = oldAAC, oldAtmos })
	dl_aac, dl_atmos = false, false
	oldConfig := Config
	t.Cleanup(func() { Config = oldConfig })
	Config = appconfig.Defaults()
	Config.FolderFormat = "{album}"
	for _, linkAt := range []string{"root", "artist", "collection"} {
		t.Run(linkAt, func(t *testing.T) {
			base, outside := t.TempDir(), t.TempDir()
			Config.AlacSaveFolder = filepath.Join(base, "root")
			parent := collectionParent("artist")
			leaf := filepath.Join(parent, "album")
			link := map[string]string{"root": Config.AlacSaveFolder, "artist": parent, "collection": leaf}[linkAt]
			if err := os.MkdirAll(filepath.Dir(link), 0700); err != nil {
				t.Fatal(err)
			}
			if runtime.GOOS == "windows" {
				// Creating a junction does not require Developer Mode/admin rights.
				cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
					"$ErrorActionPreference='Stop'; New-Item -ItemType Junction -Path $env:AMDL_TEST_LINK -Target $env:AMDL_TEST_TARGET | Out-Null")
				cmd.Env = append(os.Environ(), "AMDL_TEST_LINK="+link, "AMDL_TEST_TARGET="+outside)
				if output, err := cmd.CombinedOutput(); err != nil {
					t.Fatalf("create test junction: %s (%v)", output, err)
				}
			} else if err := os.Symlink(outside, link); err != nil {
				t.Skipf("directory symlinks unavailable: %v", err)
			}
			if err := ensureCollectionDirectory(leaf); err == nil {
				t.Fatal("followed a redirected output directory")
			}
			entries, err := os.ReadDir(outside)
			if err != nil || len(entries) != 0 {
				t.Fatalf("outside directory changed: %v, %v", entries, err)
			}
		})
	}
}
