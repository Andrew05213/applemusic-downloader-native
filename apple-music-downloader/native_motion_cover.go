package main

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/Andrew05213/applemusic_downloader/internal/motionartwork"
	"github.com/Andrew05213/applemusic_downloader/utils/ampapi"
	"github.com/gorilla/mux"
)

// Optional artwork has its own small budget. Never accept an arbitrary URL
// or attach service/catalog credentials to a CDN request.
func (n *nativeDesktop) motionCoverHandler(catalog *CatalogAPI) http.HandlerFunc {
	slots := make(chan struct{}, 2)
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		params := mux.Vars(r)
		if n.isolated || n.control.Snapshot().Phase != "ready" || r.URL.RawQuery != "" || len(params["id"]) > 128 {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		select {
		case slots <- struct{}{}:
			defer func() { <-slots }()
		default:
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
		defer cancel()
		token, err := catalog.tokens.get(ctx)
		if err != nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		source, err := catalog.deps.Client.BrowseMotionSource(ctx, token, params["region"], params["kind"], params["id"])
		if errors.Is(err, ampapi.ErrBrowseMissing) {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		raw, err := motionartwork.Preview(ctx, legacyNetworkHTTPClient, source)
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "video/mp4")
		w.Header().Set("Content-Length", strconv.Itoa(len(raw)))
		_, _ = w.Write(raw)
	}
}
