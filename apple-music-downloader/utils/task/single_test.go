package task

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/Andrew05213/applemusic_downloader/utils/ampapi"
)

type singleCatalogFixture func(*http.Request) (*http.Response, error)

func (f singleCatalogFixture) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestSingleSongCatalogResolution(t *testing.T) {
	const attrs = `"attributes":{"name":"Fixture","albumName":"Collection","artistName":"Artist","artwork":{"url":"fixture-cover"},"trackNumber":7,"discNumber":2,"durationInMillis":12345,"isrc":"fixture-isrc","extendedAssetUrls":{"enhancedHls":"fixture-manifest"}}`
	const target = `{"id":"101","type":"songs","attributes":{"name":"Album row"}}`
	const sibling = `{"id":"102","type":"songs","attributes":{"name":"Sibling"}}`
	for _, tc := range []struct {
		name, albumID, relations, rows, calls string
		matched                               bool
	}{
		{"song without relations", "", "", sibling, "song", false},
		{"song with empty relation list", "", "[]", sibling, "song", false},
		{"unusable relations", "", `[{"type":"artists","id":"202"},{"type":"albums","id":"invalid"}]`, sibling, "song", false},
		{"song absent from related album", "", "[{\"type\":\"albums\",\"id\":\"202\"}]", sibling, "song album", false},
		{"song in related album", "", "[{\"type\":\"albums\",\"id\":\"202\"}]", sibling + "," + target, "song album", true},
		{"selected album track missing", "202", "", sibling, "album song", false},
		{"selected album track list empty", "202", "", "", "album song", false},
		{"same ID but wrong type", "202", "", `{"id":"101","type":"music-videos"}`, "album song", false},
		{"selected album track present", "202", "", sibling + "," + target, "album", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls []string
			c := ampapi.NewClient(&http.Client{Transport: singleCatalogFixture(func(r *http.Request) (*http.Response, error) {
				var body string
				switch r.URL.Path {
				case "/v1/catalog/us/songs/101":
					calls = append(calls, "song")
					rels := `"artists":{"data":[{"id":"303","type":"artists"}]}`
					if tc.relations != "" {
						rels += `,"albums":{"data":` + tc.relations + `}`
					}
					body = `{"data":[{"id":"101","type":"songs",` + attrs + `,"relationships":{` + rels + `}}]}`
				case "/v1/catalog/us/albums/202":
					calls = append(calls, "album")
					body = `{"data":[{"id":"202","type":"albums","attributes":{"name":"Catalog album","recordLabel":"Fixture Label","trackCount":12},"relationships":{"tracks":{"data":[` + tc.rows + `]}}}]}`
				default:
					t.Fatalf("unexpected request %s", r.URL.Path)
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header), Request: r}, nil
			})})
			a := NewAlbum("us", tc.albumID)
			if err := a.GetSingleContext(context.Background(), c, "101", "fixture", "en-US"); err != nil {
				t.Fatal(err)
			}
			if strings.Join(calls, " ") != tc.calls {
				t.Fatalf("lookups: %v", calls)
			}
			if tc.matched {
				if len(a.Tracks) != 2 || a.Tracks[1].ID != "101" || a.Tracks[1].Name != "Album row" || a.Tracks[1].TaskNum != 2 {
					t.Fatal("matching album row was not preserved")
				}
				return
			}
			if len(a.Tracks) != 1 || len(a.Resp.Data[0].Relationships.Tracks.Data) != 1 {
				t.Fatal("fallback admitted sibling tracks")
			}
			tr := a.Tracks[0]
			if tr.ID != "101" || tr.Name != "Fixture" || tr.Resp.Attributes.TrackNumber != 7 || tr.Resp.Attributes.DiscNumber != 2 || tr.Resp.Attributes.Isrc != "fixture-isrc" || tr.Resp.Attributes.DurationInMillis != 12345 || tr.WebM3u8 != "fixture-manifest" || tr.Resp.Relationships.Artists.Data[0].ID != "303" {
				t.Fatal("fallback lost song identity or metadata")
			}
			if tc.calls == "song" {
				if tr.PreID != "" || tr.AlbumData.ID != "" || tr.AlbumData.Attributes.Name != "Collection" || tr.AlbumData.Attributes.Artwork.URL != "fixture-cover" {
					t.Fatal("invented album identity or lost folder metadata")
				}
			} else if tr.PreID != "202" || tr.AlbumData.Attributes.TrackCount != 12 || tr.AlbumData.Attributes.RecordLabel != "Fixture Label" {
				t.Fatal("known album metadata was discarded")
			}
		})
	}
}

func TestSingleSongFallbackDiscTotal(t *testing.T) {
	const first = `{"id":"102","type":"songs","attributes":{"discNumber":1}}`
	const second = `{"id":"103","type":"songs","attributes":{"discNumber":2}}`
	for _, tc := range []struct {
		name, albumID, rows string
		disc, wantTotal     int
	}{
		{"related album has a later disc", "", first + "," + second, 1, 2},
		{"selected album rows out of order", "202", second + "," + first, 1, 2},
		{"song on a later disc than listed tracks", "202", first, 3, 3},
		{"empty track list", "", "", 2, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := ampapi.NewClient(&http.Client{Transport: singleCatalogFixture(func(r *http.Request) (*http.Response, error) {
				var body string
				switch r.URL.Path {
				case "/v1/catalog/us/songs/101":
					body = fmt.Sprintf(`{"data":[{"id":"101","type":"songs","attributes":{"discNumber":%d},"relationships":{"albums":{"data":[{"id":"202","type":"albums"}]}}}]}`, tc.disc)
				case "/v1/catalog/us/albums/202":
					body = `{"data":[{"id":"202","type":"albums","relationships":{"tracks":{"data":[` + tc.rows + `]}}}]}`
				default:
					t.Fatalf("unexpected request %s", r.URL.Path)
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header), Request: r}, nil
			})})
			a := NewAlbum("us", tc.albumID)
			if err := a.GetSingleContext(context.Background(), c, "101", "fixture", "en-US"); err != nil {
				t.Fatal(err)
			}
			if len(a.Tracks) != 1 || a.Tracks[0].ID != "101" {
				t.Fatal("expected only the requested song")
			}
			tr := a.Tracks[0]
			if tr.Resp.Attributes.DiscNumber != tc.disc || tr.DiscTotal != tc.wantTotal {
				t.Fatalf("disc tag = %d/%d, want %d/%d", tr.Resp.Attributes.DiscNumber, tr.DiscTotal, tc.disc, tc.wantTotal)
			}
		})
	}
}

func TestSingleSongCatalogFailuresDoNotSelectOtherTracks(t *testing.T) {
	for _, tc := range []struct {
		name, album string
		status      int
		body        string
	}{
		{"wrong song", "", 200, `{"data":[{"id":"102","type":"songs"}]}`},
		{"wrong type", "", 200, `{"data":[{"id":"101","type":"music-videos"}]}`},
		{"wrong album", "202", 200, `{"data":[{"id":"203","type":"albums"}]}`},
		{"empty album", "202", 200, `{"data":[]}`},
		{"empty song", "", 200, `{"data":[]}`},
		{"album request failed", "202", 503, `{}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			c := ampapi.NewClient(&http.Client{Transport: singleCatalogFixture(func(r *http.Request) (*http.Response, error) {
				calls++
				return &http.Response{StatusCode: tc.status, Body: io.NopCloser(strings.NewReader(tc.body)), Header: make(http.Header), Request: r}, nil
			})})
			a := NewAlbum("us", tc.album)
			err := a.GetSingleContext(context.Background(), c, "101", "fixture", "en-US")
			if err == nil || calls != 1 || len(a.Tracks) != 0 {
				t.Fatalf("err=%v calls=%d tracks=%d", err, calls, len(a.Tracks))
			}
			if tc.status == 503 {
				var status *ampapi.HTTPStatusError
				if !errors.As(err, &status) || status.StatusCode != 503 {
					t.Fatal("lost catalog error")
				}
			}
			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			if err := a.GetSingleContext(ctx, c, "101", "fixture", "en-US"); !errors.Is(err, context.Canceled) || calls != 1 {
				t.Fatal("made a lookup after cancellation")
			}
		})
	}
}
