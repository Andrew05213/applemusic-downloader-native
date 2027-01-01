package ampapi

import (
	"context"
	"net/http"
	"strings"
)

// BrowseMotionSource resolves only a public catalog identifier. The CDN URL
// stays inside the service; it is not part of a cached BrowseResource.
func (c *Client) BrowseMotionSource(ctx context.Context, developer, region, kind, id string) (string, error) {
	if !ValidCatalogStorefront(region) || (kind != BrowseKindAlbums && kind != BrowseKindPlaylists && kind != BrowseKindSongs) || !browseID(kind, id) || developer == "" {
		return "", ErrBrowseSchema
	}
	client := c.catalogClient()
	req, err := client.newAPIRequest(ctx, http.MethodGet, "v1/catalog/"+region+"/"+kind+"/"+id, nil)
	if err != nil {
		return "", ErrBrowseUnavailable
	}
	query := req.URL.Query()
	if kind == BrowseKindSongs {
		query.Set("include", "albums")
		query.Set("extend[albums]", "editorialVideo")
	} else {
		query.Set("extend", "editorialVideo")
	}
	req.URL.RawQuery = query.Encode()
	setDeveloperHeaders(req, developer)
	req = withCredentialRedirectScope(req, credentialRedirectScope{
		scheme: req.URL.Scheme, host: canonicalRedirectHost(req.URL), allowedPaths: []string{req.URL.EscapedPath()},
	})
	type entry struct {
		ID         string `json:"id"`
		Type       string `json:"type"`
		Attributes struct {
			Video EditorialVideo `json:"editorialVideo"`
		} `json:"attributes"`
	}
	var response struct {
		Data []struct {
			entry
			Relationships struct {
				Albums struct {
					Data []entry `json:"data"`
				} `json:"albums"`
			} `json:"relationships"`
		} `json:"data"`
	}
	if err := client.decodeJSON(req, &response); err != nil {
		return "", browseSafeError(ctx, err)
	}
	if len(response.Data) != 1 || response.Data[0].ID != id || response.Data[0].Type != kind {
		return "", ErrBrowseMissing
	}
	video := response.Data[0].Attributes.Video
	if kind == BrowseKindSongs {
		albums := response.Data[0].Relationships.Albums.Data
		if len(albums) == 0 || albums[0].Type != BrowseKindAlbums || !ValidCatalogNumericID(albums[0].ID) {
			return "", ErrBrowseMissing
		}
		video = albums[0].Attributes.Video
	}
	if source := video.SquareURL(); source != "" {
		return source, nil
	}
	if source := video.TallURL(); source != "" {
		return source, nil
	}
	return "", ErrBrowseMissing
}

type EditorialVideo struct {
	MotionTall struct {
		Video string `json:"video"`
	} `json:"motionTallVideo3x4"`
	MotionSquare struct {
		Video string `json:"video"`
	} `json:"motionSquareVideo1x1"`
	MotionDetailTall struct {
		Video string `json:"video"`
	} `json:"motionDetailTall"`
	MotionDetailSquare struct {
		Video string `json:"video"`
	} `json:"motionDetailSquare"`
}

func (v EditorialVideo) SquareURL() string {
	if s := strings.TrimSpace(v.MotionDetailSquare.Video); s != "" {
		return s
	}
	return strings.TrimSpace(v.MotionSquare.Video)
}

func (v EditorialVideo) TallURL() string {
	if s := strings.TrimSpace(v.MotionDetailTall.Video); s != "" {
		return s
	}
	return strings.TrimSpace(v.MotionTall.Video)
}
