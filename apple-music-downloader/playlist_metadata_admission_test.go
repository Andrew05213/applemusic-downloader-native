package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Andrew05213/applemusic_downloader/internal/guestclient"
	"github.com/Andrew05213/applemusic_downloader/internal/nativeauth"
	"github.com/Andrew05213/applemusic_downloader/utils/ampapi"
	"github.com/Andrew05213/applemusic_downloader/utils/structs"
	"github.com/Andrew05213/applemusic_downloader/utils/task"
)

func playlistAdmissionRows(n int) (rows []*task.Track) {
	for i := 1; i <= n; i++ {
		rows = append(rows, &task.Track{ID: fmt.Sprint(i), SourceID: fmt.Sprintf("i.%d", i), TaskNum: i, TaskTotal: n})
	}
	return
}

// Each real job runs in a fresh child. Model that boundary even when other
// in-process CLI tests have left a retry selection from a previous job.
func setPlaylistAdmissionRetryIDs(t *testing.T, ids ...string) {
	t.Helper()
	previous := legacyRetrySourceIDs
	t.Cleanup(func() { legacyRetrySourceIDs = previous })
	legacyRetrySourceIDs = make(map[string]struct{}, len(ids))
	for _, id := range ids {
		legacyRetrySourceIDs[id] = struct{}{}
	}
}

// The first row also needs hydration: after it arrives, the real worker pool
// can start media before the (deliberately blocked) second lookup finishes.
func TestPlaylistMetadataEarlyWorkerWhileNextLookupBlocks(t *testing.T) {
	setPlaylistAdmissionRetryIDs(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	rows := playlistAdmissionRows(5)
	firstMedia, secondLookup := make(chan struct{}), make(chan struct{})
	hydrated, processed := []int{}, []int{}
	var active, peak atomic.Int32
	err := runPlaylistTrackPool(ctx, rows, 1, func(ctx context.Context, track *task.Track) error {
		hydrated = append(hydrated, track.TaskNum)
		if track.TaskNum == 2 {
			close(secondLookup)
			select {
			case <-firstMedia:
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		return nil
	}, func(ctx context.Context, row preparedPlaylistTrack) error {
		if row.err != nil || row.track.TaskTotal != len(rows) {
			t.Errorf("invalid row: %+v", row)
		}
		n := active.Add(1)
		defer active.Add(-1)
		if n > peak.Load() {
			peak.Store(n)
		}
		processed = append(processed, row.track.TaskNum)
		if row.track.TaskNum == 1 {
			select {
			case <-secondLookup:
				close(firstMedia)
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		return nil
	})
	want := []int{1, 2, 3, 4, 5}
	if err != nil || !reflect.DeepEqual(hydrated, want) || !reflect.DeepEqual(processed, want) || peak.Load() != 1 {
		t.Fatalf("err=%v hydrated=%v media=%v peak=%d", err, hydrated, processed, peak.Load())
	}
}

func TestPlaylistMetadataRetrySelectionAndSharedFailures(t *testing.T) {
	setPlaylistAdmissionRetryIDs(t, "i.2", "i.3", "i.4", "i.5")
	for _, tc := range []struct {
		name string
		err  error
		stop bool
	}{
		{"rate_limit", &ampapi.HTTPStatusError{StatusCode: 429}, true},
		{"service_down", &ampapi.HTTPStatusError{StatusCode: 503}, true},
		{"catalog_auth", &ampapi.HTTPStatusError{StatusCode: 401}, true},
		{"timeout", context.DeadlineExceeded, true},
		{"one_missing", &ampapi.HTTPStatusError{StatusCode: 404}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rows := playlistAdmissionRows(5)
			rows[2].Resp.Attributes.ExtendedAssetUrls.EnhancedHls = "present"
			var lookedUp, media, failed []int
			err := runPlaylistTrackPool(context.Background(), rows, 1, func(_ context.Context, track *task.Track) error {
				lookedUp = append(lookedUp, track.TaskNum)
				if track.TaskNum == 4 {
					return tc.err
				}
				return nil
			}, func(_ context.Context, row preparedPlaylistTrack) error {
				if row.err == nil {
					media = append(media, row.track.TaskNum)
				} else if errors.Is(row.err, tc.err) {
					failed = append(failed, row.track.TaskNum)
				} else {
					t.Errorf("lost error: %v", row.err)
				}
				return nil
			})
			wantLookups, wantFailed, wantMedia := []int{2, 4}, []int{4, 5}, []int{2, 3}
			if !tc.stop {
				wantLookups, wantFailed, wantMedia = []int{2, 4, 5}, []int{4}, []int{2, 3, 5}
			}
			if err != nil || !reflect.DeepEqual(lookedUp, wantLookups) || !reflect.DeepEqual(failed, wantFailed) || !reflect.DeepEqual(media, wantMedia) {
				t.Fatalf("err=%v lookedUp=%v failed=%v media=%v", err, lookedUp, failed, media)
			}
		})
	}
}

// Exercise the actual native worker/child receipts, using only a loopback
// manifest stub. No source is ever returned and no media is transferred.
func TestPlaylistMetadataNativeWorkerStartsBeforeLaterCatalogFailure(t *testing.T) {
	setPlaylistAdmissionRetryIDs(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	blocked, reachedMedia := make(chan struct{}), make(chan struct{})
	var manifestRequests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := manifestRequests.Add(1)
		if r.URL.Path != "/m3u8" || n != 1 {
			t.Errorf("unexpected media request: %s (%d)", r.URL.Path, n)
		}
		select {
		case <-blocked:
			if n == 1 {
				close(reachedMedia)
			}
		case <-ctx.Done():
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer server.Close()
	client, err := guestclient.NewDownloadClient(server.Listener.Addr().(*net.TCPAddr).Port, strings.Repeat("a", 64))
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	output, err := os.CreateTemp(t.TempDir(), "playlist-worker-receipts")
	if err != nil {
		t.Fatal(err)
	}
	defer output.Close()
	oldClient, oldCounter, stdout := nativeDownloadClient, counter, os.Stdout
	defer func() { nativeDownloadClient, counter, os.Stdout = oldClient, oldCounter, stdout }()
	nativeDownloadClient, counter, os.Stdout = client, structs.Counter{}, output
	t.Setenv("AMDL_JOB_CHILD", "1")

	rows := playlistAdmissionRows(3)
	for _, track := range rows {
		track.Type = "songs"
	}
	err = runPlaylistTrackPool(ctx, rows, 1, func(ctx context.Context, track *task.Track) error {
		switch track.TaskNum {
		case 1:
			return nil
		case 2:
			close(blocked)
			select {
			case <-reachedMedia:
			case <-ctx.Done():
				return ctx.Err()
			}
			return &ampapi.HTTPStatusError{StatusCode: http.StatusTooManyRequests}
		}
		t.Error("catalog throttling must not cause another lookup")
		return errors.New("unexpected lookup")
	}, func(ctx context.Context, row preparedPlaylistTrack) error {
		return ripPreparedTrackContext(ctx, row.track, "", "", row.err)
	})
	if err != nil || manifestRequests.Load() != 1 {
		t.Fatalf("worker did not progress: err=%v requests=%d", err, manifestRequests.Load())
	}
	raw, err := os.ReadFile(output.Name())
	if err != nil {
		t.Fatal(err)
	}
	terminal := map[string]JobItemInput{}
	for _, line := range strings.Split(string(raw), "\n") {
		if item, ok := parseLegacyJobItem(strings.TrimSpace(line)); ok && item.Status == JobItemStatusFailed {
			terminal[item.SourceID] = item
		}
	}
	if len(terminal) != 3 || terminal["i.2"].ErrorCode != "metadata_transient" || terminal["i.3"].ErrorCode != "metadata_transient" {
		t.Fatalf("missing retry-eligible metadata receipts: %+v", terminal)
	}
}

func TestPlaylistMetadataHonoursCancelledWorkerAndSessionPark(t *testing.T) {
	setPlaylistAdmissionRetryIDs(t)
	for _, parked := range []bool{false, true} {
		rows := playlistAdmissionRows(8)
		lookedUp, processed, deferred := 0, 0, 0
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		err := runPlaylistTrackPool(ctx, rows, 1, func(ctx context.Context, _ *task.Track) error {
			lookedUp++
			if !parked && lookedUp == 2 {
				<-ctx.Done()
				return ctx.Err()
			}
			return nil
		}, func(_ context.Context, row preparedPlaylistTrack) error {
			processed++
			if !parked {
				return context.Canceled
			}
			if errors.Is(row.err, nativeauth.ErrUnverified) {
				deferred++
			}
			return nativeauth.ErrUnverified
		})
		cancel()
		if lookedUp > 2 || (!parked && (!errors.Is(err, context.Canceled) || processed != 1)) ||
			(parked && (err != nil || processed != len(rows) || deferred < len(rows)-2)) {
			t.Fatalf("park=%v err=%v catalog=%d processed=%d deferred=%d", parked, err, lookedUp, processed, deferred)
		}
	}
}
