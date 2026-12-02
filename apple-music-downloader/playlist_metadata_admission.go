package main

import (
	"context"
	"errors"
	"net/http"
	"sync/atomic"

	"github.com/Andrew05213/applemusic_downloader/internal/nativeauth"
	"github.com/Andrew05213/applemusic_downloader/utils/ampapi"
	"github.com/Andrew05213/applemusic_downloader/utils/task"
)

type preparedPlaylistTrack struct {
	track *task.Track
	err   error
}

// One ordered catalog producer, one row of lookahead and the usual bounded
// media workers. No unbounded fetches; a slow later lookup cannot hold up a
// row already handed to a media worker.
func runPlaylistTrackPool(ctx context.Context, tracks []*task.Track, concurrency int,
	hydrate func(context.Context, *task.Track) error, run func(context.Context, preparedPlaylistTrack) error) error {
	planTrackTransfers(ctx, tracks)
	var sessionPaused atomic.Bool
	return runTrackSourcePool(ctx, len(tracks), concurrency, func(ctx context.Context, yield func(preparedPlaylistTrack) bool) {
		var stopped error
		for _, track := range tracks {
			if ctx.Err() != nil {
				return
			}
			if track == nil {
				continue
			}
			source := track.SourceID
			if source == "" {
				source = track.ID
			}
			if !shouldRunLegacyTrack(source) {
				continue
			}
			var err error
			if sessionPaused.Load() {
				err = nativeauth.ErrUnverified
			} else if track.ID != "" && track.Resp.Attributes.ExtendedAssetUrls.EnhancedHls == "" {
				if stopped != nil {
					err = stopped
				} else {
					err = hydrate(ctx, track)
					var status *ampapi.HTTPStatusError
					if err != nil && (isRetryableDownloadError(err) || errors.As(err, &status) &&
						(status.StatusCode == http.StatusUnauthorized || status.StatusCode == http.StatusForbidden || status.StatusCode == http.StatusTooManyRequests)) {
						// No more catalog requests on a shared outage/rate limit.
						// Each unprepared row still gets a durable retry receipt.
						stopped = err
					}
				}
			}
			if ctx.Err() != nil || !yield(preparedPlaylistTrack{track, err}) {
				return
			}
		}
	}, func(ctx context.Context, row preparedPlaylistTrack) error {
		err := run(ctx, row)
		if errors.Is(err, nativeauth.ErrUnverified) {
			sessionPaused.Store(true)
		}
		return err
	})
}
