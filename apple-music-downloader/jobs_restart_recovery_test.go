package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"syscall"
	"testing"
	"time"
)

// A terminal status is visible before the worker finishes polling for its
// next job. Drain the claim gate before cleanup cancels the worker so it
// cannot interrupt an idle SQLite query on Windows.
func drainIdleJobTestWorker(t *testing.T, manager *JobManager) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := manager.BeginMaintenance(ctx); err != nil {
		t.Fatalf("drain idle job worker: %v", err)
	}
}

// Register before worker cleanup so the worker is joined first (LIFO).
// Only use for a private database under t.TempDir().
func cleanupJobStoreFixture(t *testing.T, store *JobStore, databasePath string) {
	t.Helper()
	t.Cleanup(func() {
		if err := store.Close(); err != nil {
			t.Errorf("close fixture store: %v", err)
			return
		}
		if open := store.db.Stats().OpenConnections; open != 0 {
			t.Errorf("fixture store retained %d driver connections", open)
			return
		}
		if runtime.GOOS == "windows" {
			// A Windows file handle can briefly outlive the connection pool.
			// Retry only sharing violations before TempDir runs RemoveAll.
			for _, suffix := range []string{"", "-wal", "-shm", "-journal"} {
				path := databasePath + suffix
				deadline := time.Now().Add(3 * time.Second)
				for {
					err := os.Remove(path)
					if err == nil || errors.Is(err, os.ErrNotExist) {
						break
					}
					const sharingViolation = syscall.Errno(32) // ERROR_SHARING_VIOLATION
					if !errors.Is(err, sharingViolation) || !time.Now().Before(deadline) {
						t.Errorf("fixture store did not release %s: %v", filepath.Base(path), err)
						break
					}
					time.Sleep(10 * time.Millisecond)
				}
			}
		}
	})
}

type restartRecoveryExecutor struct {
	started chan string
	release chan struct{}
}

func (e *restartRecoveryExecutor) Execute(ctx context.Context, job Job, _ JobEventSink) (JobResult, error) {
	select {
	case e.started <- job.ID:
	case <-ctx.Done():
		return JobResult{}, ctx.Err()
	}
	select {
	case <-e.release:
		return JobResult{Total: 1, Succeeded: 1}, nil
	case <-ctx.Done():
		return JobResult{}, ctx.Err()
	}
}

func TestRestartRecoveryInterruptsInflightAndResumesQueuedJob(t *testing.T) {
	ctx := context.Background()
	databasePath := filepath.Join(t.TempDir(), "jobs.db")
	beforeRestart, err := OpenJobStore(databasePath)
	if err != nil {
		t.Fatalf("open store before restart: %v", err)
	}

	jobs, err := beforeRestart.Create(ctx, CreateJobsRequest{
		URLs: []string{
			"https://music.apple.com/us/album/example/901",
			"https://music.apple.com/us/album/example/902",
			"https://music.apple.com/us/album/example/903",
		},
		Quality:        QualityALAC,
		ExistingPolicy: ExistingPolicySkip,
	})
	if err != nil || len(jobs) != 3 {
		_ = beforeRestart.Close()
		t.Fatalf("create restart fixture: jobs=%#v err=%v", jobs, err)
	}

	cancelling, err := beforeRestart.ClaimNext(ctx)
	if err != nil || cancelling == nil {
		_ = beforeRestart.Close()
		t.Fatalf("claim cancelling fixture: job=%#v err=%v", cancelling, err)
	}
	if _, err := beforeRestart.UpsertItem(ctx, cancelling.ID, JobItemInput{
		SourceID: "track-cancelling",
		Status:   JobItemStatusRunning,
	}); err != nil {
		_ = beforeRestart.Close()
		t.Fatalf("persist cancelling item: %v", err)
	}
	if persisted, err := beforeRestart.Cancel(ctx, cancelling.ID); err != nil || persisted.Status != JobStatusCancelling {
		_ = beforeRestart.Close()
		t.Fatalf("mark cancelling fixture: job=%#v err=%v", persisted, err)
	}

	running, err := beforeRestart.ClaimNext(ctx)
	if err != nil || running == nil {
		_ = beforeRestart.Close()
		t.Fatalf("claim running fixture: job=%#v err=%v", running, err)
	}
	if _, err := beforeRestart.UpsertItem(ctx, running.ID, JobItemInput{
		SourceID: "track-running",
		Status:   JobItemStatusRunning,
	}); err != nil {
		_ = beforeRestart.Close()
		t.Fatalf("persist running item: %v", err)
	}

	queuedID := ""
	for _, job := range jobs {
		if job.ID != cancelling.ID && job.ID != running.ID {
			queuedID = job.ID
			break
		}
	}
	queued, err := beforeRestart.Get(ctx, queuedID)
	if err != nil || queued.Status != JobStatusQueued {
		_ = beforeRestart.Close()
		t.Fatalf("queued fixture before restart: job=%#v err=%v", queued, err)
	}
	if err := beforeRestart.Close(); err != nil {
		t.Fatalf("close store for simulated restart: %v", err)
	}

	afterRestart, err := OpenJobStore(databasePath)
	if err != nil {
		t.Fatalf("reopen store after restart: %v", err)
	}
	cleanupJobStoreFixture(t, afterRestart, databasePath)

	executor := &restartRecoveryExecutor{
		started: make(chan string, 1),
		release: make(chan struct{}),
	}
	manager, err := NewJobManager(afterRestart, executor)
	if err != nil {
		t.Fatalf("create manager after restart: %v", err)
	}
	managerContext, cancelManager := context.WithCancel(context.Background())
	var releaseOnce sync.Once
	releaseExecutor := func() { releaseOnce.Do(func() { close(executor.release) }) }
	t.Cleanup(func() {
		releaseExecutor()
		cancelManager()
		if err := manager.Wait(context.Background()); err != nil {
			t.Errorf("wait for restarted manager: %v", err)
		}
	})
	if err := manager.Start(managerContext); err != nil {
		t.Fatalf("start manager after restart: %v", err)
	}

	select {
	case resumedID := <-executor.started:
		if resumedID != queuedID {
			t.Fatalf("resumed job = %q, want queued job %q", resumedID, queuedID)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("queued job was not resumed after reopening the database")
	}

	assertRestartInterruptedJob(t, afterRestart, cancelling.ID, "track-cancelling")
	assertRestartInterruptedJob(t, afterRestart, running.ID, "track-running")
	resumed, err := afterRestart.Get(ctx, queuedID)
	if err != nil || resumed.Status != JobStatusRunning {
		t.Fatalf("resumed queued job while executor is active: job=%#v err=%v", resumed, err)
	}

	releaseExecutor()
	deadline := time.Now().Add(2 * time.Second)
	for {
		resumed, err = afterRestart.Get(ctx, queuedID)
		if err != nil {
			t.Fatalf("read resumed job completion: %v", err)
		}
		if resumed.Status == JobStatusSucceeded {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("resumed queued job did not complete: %#v", resumed)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if resumed.Total != 1 || resumed.Succeeded != 1 {
		t.Fatalf("resumed queued job result = %#v", resumed)
	}
	drainIdleJobTestWorker(t, manager)
}

func assertRestartInterruptedJob(t *testing.T, store *JobStore, jobID, sourceID string) {
	t.Helper()
	job, err := store.Get(context.Background(), jobID)
	if err != nil {
		t.Fatalf("read recovered job %q: %v", jobID, err)
	}
	if job.Status != JobStatusInterrupted || job.ErrorCode != "interrupted" {
		t.Fatalf("recovered job %q = %#v", jobID, job)
	}
	if len(job.Items) != 1 || job.Items[0].SourceID != sourceID || job.Items[0].Status != JobItemStatusInterrupted {
		t.Fatalf("recovered items for %q = %#v", jobID, job.Items)
	}

	events, err := store.EventsAfter(context.Background(), jobID, 0)
	if err != nil {
		t.Fatalf("read recovery events for %q: %v", jobID, err)
	}
	foundRecoveryEvent := false
	for _, event := range events {
		if event.Type != EventTypeState {
			continue
		}
		var data struct {
			Status JobStatus `json:"status"`
			Reason string    `json:"reason"`
		}
		if err := json.Unmarshal(event.Data, &data); err != nil {
			t.Fatalf("decode state event %d for %q: %v", event.ID, jobID, err)
		}
		if data.Status == JobStatusInterrupted && data.Reason == "service_restart" {
			foundRecoveryEvent = true
			break
		}
	}
	if !foundRecoveryEvent {
		t.Fatalf("job %q has no interrupted service_restart event: %#v", jobID, events)
	}
}
