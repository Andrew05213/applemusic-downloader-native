package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/Andrew05213/applemusic_downloader/internal/transfer"
	"github.com/gorilla/mux"
)

func summaryAPI(t *testing.T) (*JobManager, *mux.Router, string) {
	t.Helper()
	store, id := summaryFixture(t)
	m, err := NewJobManager(store, completedJobExecutor{})
	if err != nil {
		t.Fatal(err)
	}
	router := mux.NewRouter()
	RegisterJobRoutes(router, NewJobAPI(m, JobAPIDependencies{OutputDir: t.TempDir()}))
	return m, router, id
}

func summaryGET(t *testing.T, router http.Handler, path string, code int, value any) []byte {
	t.Helper()
	res := httptest.NewRecorder()
	router.ServeHTTP(res, httptest.NewRequest(http.MethodGet, path, nil))
	if res.Code != code {
		t.Fatalf("GET %s: status %d want %d, body %s", path, res.Code, code, res.Body.String())
	}
	if value != nil {
		if err := json.Unmarshal(res.Body.Bytes(), value); err != nil {
			t.Fatalf("GET %s: %v", path, err)
		}
	}
	return res.Body.Bytes()
}

func TestHistoryPagesAndGuardedRetry(t *testing.T) {
	ctx := context.Background()
	m, router, id := summaryAPI(t)
	if _, err := m.store.ClaimNext(ctx); err != nil {
		t.Fatal(err)
	}
	job, err := m.store.Complete(ctx, id, JobStatusPartial, JobResult{Total: 2, Succeeded: 1, Failed: 1, Items: []JobItemInput{
		{SourceID: "successful", Status: JobItemStatusSucceeded},
		{SourceID: "retry", Status: JobItemStatusFailed, ErrorCode: "manifest_failed"},
	}}, "", "")
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 101; i++ {
		if _, err := m.store.Create(ctx, CreateJobsRequest{URLs: []string{"https://music.apple.com/us/album/example/" + strconv.Itoa(500+i)}}); err != nil {
			t.Fatal(err)
		}
	}
	const path = "/api/v1/jobs?limit=30&summary=true"
	var page struct {
		Jobs    []JobSummary
		HasMore bool
	}
	seen := map[string]bool{}
	for offset := 0; offset <= 90; offset += 30 {
		summaryGET(t, router, path+"&offset="+strconv.Itoa(offset), 200, &page)
		if page.HasMore != (offset < 90) || len(page.Jobs) > 30 {
			t.Fatalf("wrong page at %d", offset)
		}
		for _, j := range page.Jobs {
			if seen[j.ID] {
				t.Fatal("duplicate job")
			}
			seen[j.ID] = true
		}
	}
	if len(seen) != 102 || !seen[id] {
		t.Fatalf("lost history: %d", len(seen))
	}
	summaryGET(t, router, path+"&filter=partial", 200, &page)
	if len(page.Jobs) != 1 || page.Jobs[0].ID != id || page.HasMore {
		t.Fatal("failed to find older partial job")
	}
	const candidates = "/api/v1/jobs?retryTargets=true"
	var snapshot struct{ Targets []retryTarget }
	summaryGET(t, router, candidates, 200, &snapshot)
	if len(snapshot.Targets) != 1 || snapshot.Targets[0] != (retryTarget{id, job.Attempt}) {
		t.Fatal("incorrect retry selection")
	}
	for _, bad := range []string{"&offset=-1", "&offset=x", "&filter=bad", "&active=true&filter=failed"} {
		summaryGET(t, router, path+bad, 400, nil)
	}
	if _, err := m.RetryFailedOnly(ctx, id, job.Attempt+1); !errors.Is(err, ErrJobNotRetryable) {
		t.Fatalf("stale retry: %v", err)
	}
	retried, err := m.RetryFailedOnly(ctx, id, job.Attempt)
	if err != nil || retried.Succeeded != 1 || retried.Failed != 0 {
		t.Fatalf("retry: %+v %v", retried, err)
	}
	summaryGET(t, router, candidates, 200, &snapshot)
	if len(snapshot.Targets) != 0 {
		t.Fatal("selected active job twice")
	}
}

func TestSummaryAPIProblemsTelemetryAndLegacyList(t *testing.T) {
	ctx := context.Background()
	m, router, id := summaryAPI(t)
	if _, err := m.store.ClaimNext(ctx); err != nil {
		t.Fatal(err)
	}
	put := func(input JobItemInput) {
		t.Helper()
		if _, err := m.store.UpsertItem(ctx, id, input); err != nil {
			t.Fatal(err)
		}
	}
	put(JobItemInput{SourceID: "done", Status: JobItemStatusSucceeded, Name: "detail-only-name", Timing: &transfer.TrackTiming{Fragments: 3, ReadMS: 123}})
	put(JobItemInput{SourceID: "failed", Status: JobItemStatusFailed, ErrorCode: "first", ErrorMessage: "first failure"})
	put(JobItemInput{SourceID: "unavailable", Status: JobItemStatusUnavailable, ErrorCode: "later"})
	put(JobItemInput{SourceID: "wait", Status: JobItemStatusInterrupted, ErrorCode: "session_verification_pending"})
	put(JobItemInput{SourceID: "running", Status: JobItemStatusRunning})
	// Deterministic first problem even when host time has coarse resolution.
	if _, err := m.store.db.Exec("UPDATE job_items SET created_at=0 WHERE job_id=? AND source_id='failed'", id); err != nil {
		t.Fatal(err)
	}
	active := []transfer.ItemProgress{{SourceID: "done"}, {SourceID: "running"}, {SourceID: "failed"}, {SourceID: "unseen"}}
	before := append([]transfer.ItemProgress(nil), active...)
	m.telemetry = map[string]JobTransfer{id: {At: time.Now().UnixMilli(), Items: active, Phase: "downloading"}}
	var result struct{ Jobs []JobSummary }
	const summaryPath = "/api/v1/jobs?summary=true&active=true"
	raw := summaryGET(t, router, summaryPath, 200, &result)
	if len(result.Jobs) != 1 {
		t.Fatalf("summary: %s", raw)
	}
	job := result.Jobs[0]
	if job.ID != id || job.ItemCount != 5 || job.Total != 5 || job.Succeeded != 1 || job.Failed != 1 || job.Unavailable != 1 ||
		!job.WaitingForSession || job.FirstFailedItem == nil || job.FirstFailedItem.ErrorCode != "first" || job.FirstFailedItem.ErrorMessage != "first failure" {
		t.Fatalf("summary: %+v", job)
	}
	if len(job.Items) != 0 || bytes.Contains(raw, []byte("detail-only-name")) || bytes.Contains(raw, []byte("timing")) {
		t.Fatalf("summary contained a track or diagnostic blob: %s", raw)
	}
	if job.Transfer == nil || len(job.Transfer.Items) != 2 || job.Transfer.Items[0].SourceID != "running" || job.Transfer.Items[1].SourceID != "unseen" {
		t.Fatalf("stale/completed live entries: %+v", job.Transfer)
	}
	if !reflect.DeepEqual(m.telemetry[id].Items, before) || !reflect.DeepEqual(active, before) {
		t.Fatalf("read mutated shared telemetry: %+v", active)
	}
	for _, path := range []string{"/api/v1/jobs", "/api/v1/jobs?summary=false"} {
		var full struct{ Jobs []Job }
		body := summaryGET(t, router, path, 200, &full)
		if len(full.Jobs) != 1 || len(full.Jobs[0].Items) != 5 || !bytes.Contains(body, []byte("detail-only-name")) || !bytes.Contains(body, []byte("timing")) {
			t.Fatalf("legacy response lost item details: %s", body)
		}
	}
	put(JobItemInput{SourceID: "failed", Status: JobItemStatusSucceeded})
	put(JobItemInput{SourceID: "wait", Status: JobItemStatusRunning})
	summaryGET(t, router, summaryPath, 200, &result)
	if next := result.Jobs[0]; next.WaitingForSession || next.ItemsRevision == job.ItemsRevision || next.ItemCount != 5 || next.FirstFailedItem == nil || next.FirstFailedItem.ErrorCode != "later" {
		t.Fatalf("stale summary: %+v", next)
	}
	if _, err := m.store.Complete(ctx, id, JobStatusPartial, JobResult{}, "", ""); err != nil {
		t.Fatal(err)
	}
	summaryGET(t, router, summaryPath, 200, &result)
	if len(result.Jobs) != 0 {
		t.Fatal("terminal job in active list")
	}
	summaryGET(t, router, "/api/v1/jobs?summary=true", 200, &result)
	if len(result.Jobs) != 1 || result.Jobs[0].WaitingForSession || result.Jobs[0].Transfer != nil {
		t.Fatalf("terminal job has live state: %+v", result.Jobs)
	}
}

func TestItemPageBoundsOrderRevisionAndVisibility(t *testing.T) {
	m, router, id := summaryAPI(t)
	ctx := context.Background()
	path := "/api/v1/jobs/" + id + "/items"
	page := func(query string) JobItemsPage {
		t.Helper()
		var result JobItemsPage
		body := summaryGET(t, router, path+query, 200, &result)
		for _, key := range []string{`"timing"`, `"relativePath"`, `"attempt"`} {
			if bytes.Contains(body, []byte(key)) {
				t.Fatalf("detail page leaked non-display field %s", key)
			}
		}
		return result
	}
	if empty := page(""); empty.Items == nil || len(empty.Items) != 0 || empty.Revision != "0" || empty.Total != 0 {
		t.Fatalf("empty page: %+v", empty)
	}
	for _, bad := range []string{"?limit=0", "?limit=101", "?offset=-1", "?offset=abc", "?limit=", "?limit=1e2", "?offset=999999999999999999999"} {
		summaryGET(t, router, path+bad, 400, nil)
	}
	summaryGET(t, router, "/api/v1/jobs?summary=wrong", 400, nil)
	summaryGET(t, router, "/api/v1/jobs?summary=true&limit=101", 400, nil)
	summaryGET(t, router, "/api/v1/jobs/missing/items", 404, nil)

	var ids []string
	for i := 0; i < 103; i++ {
		item, err := m.store.UpsertItem(ctx, id, JobItemInput{
			SourceID: strconv.Itoa(i), Name: fmt.Sprintf("song %d", i), Status: JobItemStatusRunning,
			Timing: &transfer.TrackTiming{Fragments: 3}, RelativePath: "not-for-display.m4a",
		})
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, item.ID)
	}
	if _, err := m.store.db.Exec("UPDATE job_items SET created_at=1 WHERE job_id=?", id); err != nil {
		t.Fatal(err)
	}
	sort.Strings(ids)
	if first := page(""); len(first.Items) != 50 || first.Total != 103 {
		t.Fatalf("default page:%d/%d", len(first.Items), first.Total)
	}
	head, tail := page("?offset=0&limit=100"), page("?offset=100&limit=100")
	if len(head.Items) != 100 || len(tail.Items) != 3 || head.Revision == "0" || head.Revision != tail.Revision || head.Total != 103 || tail.Total != 103 {
		t.Fatalf("bad boundaries: %d/%d totals:%d/%d", len(head.Items), len(tail.Items), head.Total, tail.Total)
	}
	for i, item := range append(head.Items, tail.Items...) {
		if item.ID != ids[i] {
			t.Fatalf("page order at %d: %s want %s", i, item.ID, ids[i])
		}
	}
	if beyond := page("?offset=103"); beyond.Items == nil || len(beyond.Items) != 0 || beyond.Total != 103 || beyond.Revision != head.Revision {
		t.Fatalf("past-end page: %+v", beyond)
	}
	if _, err := m.store.UpsertItem(ctx, id, JobItemInput{SourceID: head.Items[0].SourceID, Name: "renamed", Status: JobItemStatusRunning}); err != nil {
		t.Fatal(err)
	}
	newPage := page("?limit=1")
	summaries, err := m.ListSummaries(ctx, false, 1)
	if err != nil || len(summaries) != 1 || summaries[0].ItemsRevision != newPage.Revision || newPage.Revision == head.Revision || newPage.Items[0].ID != ids[0] || newPage.Items[0].Name != "renamed" {
		t.Fatalf("revision/name mismatch: %+v, %+v, %v", newPage, summaries, err)
	}
	if _, err := m.store.db.Exec("UPDATE jobs SET deleted_at=1 WHERE id=?", id); err != nil {
		t.Fatal(err)
	}
	summaryGET(t, router, path, 404, nil)
	hidden := summaryGET(t, router, "/api/v1/jobs?summary=true", 200, nil)
	if bytes.Contains(hidden, []byte(id)) {
		t.Fatalf("soft-deleted job visible: %s", hidden)
	}
}

func TestSummaryQueriesUsePartialIndexes(t *testing.T) {
	store, id := summaryFixture(t)
	for _, probe := range []struct {
		sql, index string
		arg        any
	}{
		{"SELECT id FROM job_items WHERE job_id=? AND status IN ('failed','unavailable') ORDER BY created_at,id LIMIT 1", "job_items_first_problem", id},
		{"SELECT 1 FROM job_items WHERE job_id=? AND status='interrupted' AND error_code='session_verification_pending'", "job_items_waiting", id},
		{jobSelect + " INDEXED BY jobs_visible_by_time WHERE deleted_at IS NULL ORDER BY created_at DESC,id DESC LIMIT ?", "jobs_visible_by_time", 50},
		{jobSelect + " INDEXED BY jobs_active_by_time WHERE deleted_at IS NULL AND status IN ('queued','running','cancelling') ORDER BY created_at,id LIMIT ?", "jobs_active_by_time", 50},
	} {
		rows, err := store.db.Query("EXPLAIN QUERY PLAN "+probe.sql, probe.arg)
		if err != nil {
			t.Fatal(err)
		}
		var plan string
		for rows.Next() {
			var step, parent, unused int
			var detail string
			if err := rows.Scan(&step, &parent, &unused, &detail); err != nil {
				rows.Close()
				t.Fatal(err)
			}
			plan += detail + "\n"
		}
		err = rows.Err()
		rows.Close()
		if err != nil || !strings.Contains(plan, probe.index) || strings.Contains(plan, "USE TEMP B-TREE") {
			t.Fatalf("%s: %s, %v", probe.index, plan, err)
		}
	}
}

func TestSummaryManagerBoundsAndLegacyAggregate(t *testing.T) {
	m, _, id := summaryAPI(t)
	ctx := context.Background()
	for _, limit := range []int{-1, 0, 101} {
		var invalid inputError
		if _, err := m.ListSummaries(ctx, false, limit); !errors.As(err, &invalid) {
			t.Errorf("summary limit %d: %v", limit, err)
		}
	}
	for _, bounds := range [][2]int{{-1, 1}, {0, 0}, {0, -1}, {0, 101}} {
		var invalid inputError
		if _, err := m.ItemPage(ctx, id, bounds[0], bounds[1]); !errors.As(err, &invalid) {
			t.Errorf("page bounds %v: %v", bounds, err)
		}
	}
	if _, err := m.store.Complete(ctx, id, JobStatusSucceeded, JobResult{Total: 17, Succeeded: 17}, "", ""); err != nil {
		t.Fatal(err)
	}
	summaries, err := m.ListSummaries(ctx, false, 10)
	if err != nil || len(summaries) != 1 {
		t.Fatalf("missing job: %v", err)
	}
	if s := summaries[0]; s.Total != 17 || s.Succeeded != 17 || s.ItemCount != 0 || s.ItemsRevision != "0" || s.WaitingForSession || s.FirstFailedItem != nil {
		t.Fatalf("aggregate-only job incorrectly turned into item rows: %+v", s)
	}
}
