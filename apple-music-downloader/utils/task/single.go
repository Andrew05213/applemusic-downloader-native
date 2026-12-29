package task

import (
	"context"
	"encoding/json"

	"github.com/Andrew05213/applemusic_downloader/utils/ampapi"
)

// GetSingleContext resolves metadata only. A /song link starts with a song
// lookup; an /album link with ?i= can use its known album without that lookup.
func (a *Album) GetSingleContext(ctx context.Context, client *ampapi.Client, songID, token, language string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !ampapi.ValidCatalogNumericID(songID) || (a.ID != "" && !ampapi.ValidCatalogNumericID(a.ID)) {
		return ampapi.ErrEmptyResponse
	}
	getSong := func() (*ampapi.SongRespData, error) {
		r, err := client.GetSongResp(ctx, a.Storefront, songID, language, token)
		if err != nil {
			return nil, err
		}
		if len(r.Data) != 1 || r.Data[0].ID != songID || (r.Data[0].Type != "" && r.Data[0].Type != "songs") {
			return nil, ampapi.ErrEmptyResponse
		}
		return &r.Data[0], nil
	}
	var song *ampapi.SongRespData
	var err error
	if a.ID == "" {
		song, err = getSong()
		if err != nil {
			return err
		}
		for _, album := range song.Relationships.Albums.Data {
			if ampapi.ValidCatalogNumericID(album.ID) && (album.Type == "" || album.Type == "albums") {
				a.ID = album.ID
				break
			}
		}
	}

	var header ampapi.AlbumRespData
	var albumDiscTotal int
	if a.ID != "" {
		r, err := client.GetAlbumResp(ctx, a.Storefront, a.ID, language, token)
		if err != nil {
			// A failed lookup is not an album whose track list omitted the song.
			return err
		}
		if len(r.Data) != 1 || r.Data[0].ID != a.ID || (r.Data[0].Type != "" && r.Data[0].Type != "albums") {
			return ampapi.ErrEmptyResponse
		}
		header = r.Data[0]
		for _, track := range header.Relationships.Tracks.Data {
			if track.ID == songID && track.Type == "songs" {
				return a.setResponse(ctx, language, r)
			}
			albumDiscTotal = max(albumDiscTotal, track.Attributes.DiscNumber)
		}
	}
	if song == nil {
		song, err = getSong()
		if err != nil {
			return err
		}
	}
	// Project the overlapping catalog schemas exactly as in playlist
	// hydration, including artist relationships, codec hints and duration.
	data, err := json.Marshal(song)
	if err != nil {
		return err
	}
	var row ampapi.TrackRespData
	if err := json.Unmarshal(data, &row); err != nil {
		return err
	}
	row.Type = "songs"
	attrs := &header.Attributes
	if attrs.Name == "" {
		attrs.Name = row.Attributes.AlbumName
		if attrs.Name == "" {
			attrs.Name = row.Attributes.Name
		}
	}
	if attrs.ArtistName == "" {
		attrs.ArtistName = row.Attributes.ArtistName
	}
	if attrs.Artwork.URL == "" {
		attrs.Artwork = row.Attributes.Artwork
	}
	if attrs.ReleaseDate == "" {
		attrs.ReleaseDate = row.Attributes.ReleaseDate
	}
	// This one-row view is for the current job only. Do not invent an album
	// ID, alter the declared album track count, or download a sibling instead.
	header.Relationships.Tracks = ampapi.TrackResp{Data: []ampapi.TrackRespData{row}}
	if err := a.setResponse(ctx, language, &ampapi.AlbumResp{Data: []ampapi.AlbumRespData{header}}); err != nil {
		return err
	}
	// The one-row view only knows the song's own disc, not later album discs.
	a.Tracks[0].DiscTotal = max(albumDiscTotal, row.Attributes.DiscNumber)
	return nil
}
