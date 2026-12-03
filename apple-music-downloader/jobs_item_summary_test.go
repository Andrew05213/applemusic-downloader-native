package main

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"testing"
)

func summaryFixture(t testing.TB) (*JobStore, string) {
	t.Helper()
	store, err := OpenJobStore(filepath.Join(t.TempDir(), "summary.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	jobs, err := store.Create(context.Background(), CreateJobsRequest{URLs: []string{"https://music.apple.com/us/album/example/123"}})
	if err != nil {
		t.Fatal(err)
	}
	return store, jobs[0].ID
}

func requireItemTotals(t *testing.T, store *JobStore, id string) Job {
	t.Helper()
	job, err := store.Get(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	expected := summarizeJobItems(job.Items)
	if job.Total != expected.Total || job.Succeeded != expected.Succeeded || job.Skipped != expected.Skipped || job.Failed != expected.Failed || job.Unavailable != expected.Unavailable {
		t.Fatalf("persisted counts diverged from items: job=%+v want=%+v", job, expected)
	}
	return job
}

func TestItemSummaryTransitions(t *testing.T) {
	ctx := context.Background()
	store, id := summaryFixture(t)
	// A legacy executor may have reported summary-only counts before a new
	// worker starts recording individual rows. The first item is authoritative.
	if _, err := store.Complete(ctx, id, JobStatusFailed, JobResult{Total: 99, Failed: 99}, "", ""); err != nil {
		t.Fatal(err)
	}
	statuses := []JobItemStatus{JobItemStatusSucceeded, JobItemStatusQueued, JobItemStatusRunning, JobItemStatusFailed, JobItemStatusSkipped, JobItemStatusUnavailable, JobItemStatusInterrupted, JobItemStatusCancelled}
	for index, first := range statuses {
		sourceID := fmt.Sprint(index)
		// Direct terminal insert, replay, and all old/new status pairs. The
		// event store accepts out-of-order updates; its counts must match the
		// resulting row rather than the order a worker wished had happened.
		for _, next := range statuses {
			for _, status := range []JobItemStatus{first, first, next} {
				if _, err := store.UpsertItem(ctx, id, JobItemInput{SourceID: sourceID, Status: status}); err != nil {
					t.Fatal(err)
				}
				requireItemTotals(t, store, id)
			}
		}
	}
	// A failed transaction must roll back the item change with its counters.
	if _, err := store.db.Exec(`CREATE TRIGGER reject_summary BEFORE UPDATE OF total ON jobs BEGIN SELECT RAISE(ABORT,'test rollback'); END`); err != nil {
		t.Fatal(err)
	}
	if _, err := store.UpsertItem(ctx, id, JobItemInput{SourceID: "new", Status: JobItemStatusSucceeded}); err == nil {
		t.Fatal("expected write failure")
	}
	if got := requireItemTotals(t, store, id); got.Total != len(statuses) {
		t.Fatal("rolled-back item became visible")
	}
	if _, err := store.UpsertItem(ctx, "missing", JobItemInput{SourceID: "new", Status: JobItemStatusRunning}); !errors.Is(err, ErrJobNotFound) {
		t.Fatalf("absent job: %v", err)
	}
}

func TestItemSummaryLifecycle(t *testing.T) {
	ctx := context.Background()
	store, id := summaryFixture(t)
	claim := func() {
		t.Helper()
		if job, err := store.ClaimNext(ctx); err != nil || job == nil || job.ID != id {
			t.Fatalf("claim: %+v, %v", job, err)
		}
	}
	put := func(source string, status JobItemStatus) {
		t.Helper()
		if _, err := store.UpsertItem(ctx, id, JobItemInput{SourceID: source, Status: status}); err != nil {
			t.Fatal(err)
		}
		requireItemTotals(t, store, id)
	}
	claim()
	put("A", JobItemStatusSucceeded)
	put("B", JobItemStatusRunning)
	put("C", JobItemStatusFailed)
	if err := store.RecoverInterrupted(ctx); err != nil {
		t.Fatal(err)
	}
	requireItemTotals(t, store, id)
	if _, err := store.Retry(ctx, id); err != nil {
		t.Fatal(err)
	}
	requireItemTotals(t, store, id)
	claim()
	requireItemTotals(t, store, id)
	put("B", JobItemStatusSucceeded)
	put("C", JobItemStatusUnavailable)
	if _, err := store.Complete(ctx, id, JobStatusPartial, JobResult{}, "", ""); err != nil {
		t.Fatal(err)
	}
	requireItemTotals(t, store, id)
}

func TestItemSummaryBackfillReopenAndCascade(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "upgrade.db")
	open := func() *JobStore {
		t.Helper()
		store, err := OpenJobStore(path)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = store.Close() })
		return store
	}
	store := open()
	jobs, err := store.Create(ctx, CreateJobsRequest{URLs: []string{"https://music.apple.com/us/album/example/123"}})
	if err != nil {
		t.Fatal(err)
	}
	id := jobs[0].ID
	if _, err := store.Complete(ctx, id, JobStatusPartial, JobResult{Items: []JobItemInput{
		{SourceID: "one", Status: JobItemStatusSucceeded}, {SourceID: "two", Status: JobItemStatusFailed},
	}}, "", ""); err != nil {
		t.Fatal(err)
	}
	// Recreate the pre-migration layout with actual history and a legacy
	// aggregate which may differ from its underlying rows.
	for _, statement := range []string{
		"DROP TRIGGER job_items_stats_insert", "DROP TRIGGER job_items_stats_update", "DROP TRIGGER job_items_stats_delete",
		"DROP INDEX job_items_first_problem", "DROP INDEX job_items_waiting",
		"DROP INDEX jobs_visible_by_time", "DROP INDEX jobs_active_by_time", "DROP TABLE job_item_stats",
		"DELETE FROM schema_migrations WHERE version=10", "UPDATE jobs SET total=77",
	} {
		if _, err := store.db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	store = open()
	readRevision := func() int64 {
		t.Helper()
		var version int64
		var total, succeeded, failed, skipped, unavailable int
		if err := store.db.QueryRow(`SELECT revision,item_count,succeeded,failed,skipped,unavailable FROM job_item_stats WHERE job_id=?`, id).
			Scan(&version, &total, &succeeded, &failed, &skipped, &unavailable); err != nil {
			t.Fatal(err)
		}
		if total != 2 || succeeded != 1 || failed+skipped != 1 || unavailable != 0 {
			t.Fatalf("incorrect materialized counts: %d %d %d %d %d", total, succeeded, failed, skipped, unavailable)
		}
		return version
	}
	backfilled := readRevision()
	if _, err := store.UpsertItem(ctx, id, JobItemInput{SourceID: "two", Status: JobItemStatusSkipped}); err != nil {
		t.Fatal(err)
	}
	requireItemTotals(t, store, id)
	changed := readRevision()
	if changed <= backfilled {
		t.Fatal("revision did not advance")
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	store = open()
	if got := readRevision(); got != changed {
		t.Fatalf("reopening rebuilt projection: revision=%d want %d", got, changed)
	}
	if err := store.Delete(ctx, id); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := store.db.QueryRow("SELECT count(*) FROM job_item_stats WHERE job_id=?", id).Scan(&count); err != nil || count != 0 {
		t.Fatalf("orphan summary after cascade: %d, %v", count, err)
	}
}

// Measures one durable item update with N other rows in the same task. Seed
// rows and create the database outside the timer, not on the measured path.
func BenchmarkItemSummaryUpdate(b *testing.B) {
	for _, tracks := range []int{11, 100, 1000} {
		b.Run(fmt.Sprint(tracks), func(b *testing.B) {
			ctx := context.Background()
			store, id := summaryFixture(b)
			tx, err := store.db.BeginTx(ctx, nil)
			if err != nil {
				b.Fatal(err)
			}
			defer rollback(tx)
			for i := 0; i < tracks; i++ {
				_, err := tx.Exec(`INSERT INTO job_items(id, job_id, source_id, status, created_at, updated_at) VALUES(?,?,?,'running',1,1)`, fmt.Sprint("id", i), id, fmt.Sprint(i))
				if err != nil {
					b.Fatal(err)
				}
			}
			if _, err := tx.Exec("UPDATE jobs SET total=? WHERE id=?", tracks, id); err != nil {
				b.Fatal(err)
			}
			if err := tx.Commit(); err != nil {
				b.Fatal(err)
			}
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				status := JobItemStatusSucceeded
				if i%2 != 0 {
					status = JobItemStatusRunning
				}
				if _, err := store.UpsertItem(ctx, id, JobItemInput{SourceID: "0", Status: status}); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
