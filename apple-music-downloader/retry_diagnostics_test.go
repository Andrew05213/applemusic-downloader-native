package main

import (
	"context"
	"fmt"
	"path/filepath"
	"testing"

	"github.com/Andrew05213/applemusic_downloader/utils/task"
)

func TestMissingPlaylistRetriesRespectSourceIDs(t *testing.T) {
	requested := map[string]struct{}{"i.original": {}, "i.removed": {}, "unavailable": {}, "42": {}}
	tracks := []task.Track{{SourceID: "i.original", ID: "123"}, {ID: "42"}, {SourceID: "i.replacement", ID: "123"}}
	got := missingPlaylistRetries(requested, tracks, []task.PlaylistUnavailableTrack{{SourceID: "unavailable"}})
	if len(got) != 1 || got[0] != "i.removed" || len(requested) != 4 {
		t.Fatalf("retry selection changed: %v", got)
	}
}

func TestRetryDiagnosticHistoryAndPriority(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "jobs.db")
	store, err := OpenJobStore(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if store != nil {
			store.Close()
		}
	}()
	create := func(i int) Job {
		jobs, e := store.Create(ctx, CreateJobsRequest{URLs: []string{fmt.Sprintf("https://music.apple.com/us/album/example/%d", 100+i)}, Quality: QualityALAC, ExistingPolicy: ExistingPolicySkip})
		if e != nil {
			t.Fatal(e)
		}
		return jobs[0]
	}
	job := create(0)
	if _, err = store.ClaimNext(ctx); err != nil {
		t.Fatal(err)
	}
	first := JobItemInput{SourceID: "7", Status: JobItemStatusFailed, ErrorCode: "manifest_failed"}
	done := JobItemInput{SourceID: "8", Status: JobItemStatusSucceeded}
	if _, err = store.Complete(ctx, job.ID, JobStatusPartial, JobResult{Total: 2, Succeeded: 1, Failed: 1, Items: []JobItemInput{first, done}}, "", ""); err != nil {
		t.Fatal(err)
	}
	// Simulate the last released schema, with the original failure still present.
	if _, err = store.db.Exec("ALTER TABLE job_items DROP COLUMN first_error_code"); err != nil {
		t.Fatal(err)
	}
	if err = store.Close(); err != nil {
		t.Fatal(err)
	}
	store, err = OpenJobStore(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, admitted := range []bool{false, true} {
		if _, err = store.Retry(ctx, job.ID); err != nil {
			t.Fatal(err)
		}
		claimed, e := store.ClaimNext(ctx)
		if e != nil || claimed == nil {
			t.Fatalf("claim: %v", e)
		}
		engine := Engine{executor: engineExecutorFunc(func(_ context.Context, j Job, sink JobEventSink) (JobResult, error) {
			if ids := retrySourceIDs(j); len(ids) != 1 || ids[0] != "7" {
				t.Fatalf("wrong selection: %v", ids)
			}
			if admitted {
				sink(JobEventInput{Type: EventTypeItem, Data: JobItemInput{SourceID: "7", Status: JobItemStatusRunning}})
			}
			return JobResult{}, nil
		})}
		result, runErr := engine.Execute(ctx, *claimed, nil)
		want := "retry_item_not_observed"
		if admitted {
			want = "download_result_missing"
		}
		if runErr == nil || result.Failed != 1 || result.Succeeded != 1 || result.Items[0].ErrorCode != want {
			t.Fatalf("unexpected result: %+v", result)
		}
		if _, err = store.Complete(ctx, job.ID, JobStatusPartial, result, "", ""); err != nil {
			t.Fatal(err)
		}
	}
	for i := 1; i <= 35; i++ {
		create(i)
	}
	jobs, err := store.diagnosticJobs(ctx)
	if err != nil || len(jobs) != 32 || jobs[0].ID != job.ID {
		t.Fatalf("missing old failure: %v", err)
	}
	for _, item := range jobs[0].Items {
		if item.SourceID == "7" && (item.FirstErrorCode != "manifest_failed" || item.ErrorCode != "download_result_missing") {
			t.Fatalf("history lost: %+v", item)
		}
	}
}
