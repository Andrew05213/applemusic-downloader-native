package main

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/Andrew05213/applemusic_downloader/internal/guestclient"
	"github.com/Andrew05213/applemusic_downloader/internal/nativeauth"
	"github.com/Andrew05213/applemusic_downloader/utils/structs"
)

type singleMetadataTransport func(*http.Request) (*http.Response, error)

func (f singleMetadataTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// Stop at the original native resolver boundary. Every catalog response is
// synthetic and the loopback guest returns no media URLs or audio bytes.
func TestSingleSongFallbackReachesOriginalResolver(t *testing.T) {
	previousSelection := legacyRetrySourceIDs
	legacyRetrySourceIDs = nil // A fresh single download, not a retry of another test's job.
	t.Cleanup(func() { legacyRetrySourceIDs = previousSelection })
	oldTransport, oldClient, oldConfig, oldCounter, oldSong := http.DefaultTransport, nativeDownloadClient, Config, counter, dl_song
	t.Cleanup(func() {
		http.DefaultTransport, nativeDownloadClient, Config, counter, dl_song = oldTransport, oldClient, oldConfig, oldCounter, oldSong
	})
	dir := t.TempDir()
	Config = structs.ConfigSet{AlacSaveFolder: dir, AacSaveFolder: dir, AtmosSaveFolder: dir, CoverFormat: "original", AlbumFolderFormat: "{AlbumName} {ReleaseYear}"}
	dl_song = false
	var hits atomic.Int32
	guest := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.Method != "GET" || r.URL.RequestURI() != "/m3u8?adamId=101" {
			t.Errorf("wrong resolver request %s %s", r.Method, r.URL.RequestURI())
		}
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer guest.Close()
	var err error
	nativeDownloadClient, err = guestclient.New(guest.Listener.Addr().(*net.TCPAddr).Port, strings.Repeat("a", 64))
	if err != nil {
		t.Fatal(err)
	}
	defer nativeDownloadClient.Close()
	http.DefaultTransport = singleMetadataTransport(func(r *http.Request) (*http.Response, error) {
		var body string
		switch r.URL.Path {
		case "/v1/catalog/us/songs/101":
			body = `{"data":[{"type":"songs","id":"101","attributes":{"name":"Target"}}]}`
		case "/v1/catalog/us/albums/202":
			body = `{"data":[{"type":"albums","id":"202","relationships":{"tracks":{"data":[{"id":"102","type":"songs","attributes":{"name":"Sibling"}}]}}}]}`
		case "/v1/catalog/us/albums/203":
			body = `{"data":[{"type":"albums","id":"203","relationships":{"tracks":{"data":[{"id":"102","type":"songs"},{"id":"101","type":"songs","attributes":{"name":"Target"}}]}}}]}`
		default:
			t.Fatalf("unexpected outbound request %s", r.URL.Path)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header), Request: r}, nil
	})
	for _, entry := range []string{"song", "album-missing", "album-matched"} {
		t.Run(entry, func(t *testing.T) {
			dl_song = false
			before := hits.Load()
			switch entry {
			case "song":
				err = ripSongContext(context.Background(), "101", "fixture", "us", "")
			case "album-missing":
				err = ripAlbumContext(context.Background(), "202", "fixture", "us", "", "101")
			case "album-matched":
				err = ripAlbumContext(context.Background(), "203", "fixture", "us", "", "101")
			}
			if !errors.Is(err, nativeauth.ErrAuthRequired) || hits.Load() != before+1 {
				t.Fatalf("resolver reached %d times, err=%v", hits.Load()-before, err)
			}
		})
	}
}
