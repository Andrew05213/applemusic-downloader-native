package task

import (
	"cmp"
	"context"

	"github.com/Andrew05213/applemusic_downloader/utils/ampapi"
)

type Track struct {
	ID string
	// SourceID is the stable identifier returned by the source playlist. ID is
	// always the validated catalog identifier used for playback requests.
	SourceID   string
	Type       string
	Name       string
	Storefront string
	Language   string

	SaveDir    string
	SaveName   string
	SavePath   string
	Codec      string
	TaskNum    int
	TaskTotal  int
	M3u8       string
	WebM3u8    string
	DeviceM3u8 string
	Quality    string
	CoverPath  string

	Resp         ampapi.TrackRespData
	PreType      string // 上级类型 专辑或者歌单
	PreID        string // 上级ID
	DiscTotal    int
	AlbumData    ampapi.AlbumRespData
	PlaylistData ampapi.PlaylistRespData
	// Regional text and lyrics are separate from playback/source identity.
	RegionalMetadata         *ampapi.SongRespData
	RegionalLyricsID         string
	RegionalLyricsStorefront string
}

func (t *Track) GetAlbumData(token string) error {
	return t.GetAlbumDataContext(context.Background(), token)
}

// GetAlbumDataContext resolves a playlist or station track's album metadata
// while allowing the enclosing download job to stop the HTTP request.
func (t *Track) GetAlbumDataContext(ctx context.Context, token string) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	resp, err := ampapi.GetAlbumRespByHrefContext(ctx, t.Resp.Href, t.Language, token)
	if err != nil {
		return err
	}
	for _, album := range resp.Data {
		if t.AlbumData.ID != "" && album.ID != t.AlbumData.ID {
			continue
		}
		previous := t.AlbumData.Attributes
		a := &album.Attributes
		a.Name = cmp.Or(a.Name, previous.Name)
		a.ArtistName = cmp.Or(a.ArtistName, previous.ArtistName)
		a.ReleaseDate = cmp.Or(a.ReleaseDate, previous.ReleaseDate)
		a.Copyright = cmp.Or(a.Copyright, previous.Copyright)
		a.RecordLabel = cmp.Or(a.RecordLabel, previous.RecordLabel)
		a.Upc = cmp.Or(a.Upc, previous.Upc)
		a.TrackCount = cmp.Or(a.TrackCount, previous.TrackCount)
		t.AlbumData = album
		if tracks := album.Relationships.Tracks.Data; len(tracks) > 0 {
			t.DiscTotal = tracks[len(tracks)-1].Attributes.DiscNumber
		}
		return nil
	}
	return ampapi.ErrEmptyResponse
}

// SeedPlaylistAlbum keeps the song's own metadata available even if the
// optional album request fails. Never substitute the playlist or its owner.
func (t *Track) SeedPlaylistAlbum() {
	a := &t.AlbumData.Attributes
	if albums := t.Resp.Relationships.Albums.Data; len(albums) > 0 {
		album := albums[0]
		t.AlbumData.ID = album.ID
		a.Name, a.ArtistName = album.Attributes.Name, album.Attributes.ArtistName
		a.ReleaseDate, a.Copyright = album.Attributes.ReleaseDate, album.Attributes.Copyright
		a.RecordLabel, a.Upc = album.Attributes.RecordLabel, album.Attributes.Upc
		a.TrackCount = album.Attributes.TrackCount
	}
	a.Name = cmp.Or(a.Name, t.Resp.Attributes.AlbumName)
	a.ReleaseDate = cmp.Or(a.ReleaseDate, t.Resp.Attributes.ReleaseDate)
}
