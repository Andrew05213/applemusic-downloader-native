package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestLargePlaylistDiagnosticExport(t *testing.T) {
	ctx := context.Background()
	store := openItemManagerTestStore(t)
	for i := 0; i < 32; i++ {
		jobs, err := store.Create(ctx, CreateJobsRequest{URLs: []string{fmt.Sprintf("https://music.apple.com/us/album/example/%d", 100+i)}})
		if err != nil {
			t.Fatal(err)
		}
		_, err = store.db.ExecContext(ctx, `WITH RECURSIVE n(k) AS (VALUES(1) UNION ALL SELECT k+1 FROM n WHERE k<500)
    INSERT INTO job_items(id,job_id,source_id,name,status,error_code,first_error_code,created_at,updated_at,timing)
    SELECT ?||'-'||k,?,k,?,'failed','download_result_missing','manifest_failed',k,k,'{"requests":1}' FROM n`,
			jobs[0].ID, jobs[0].ID, strings.Repeat("PRIVATE", 40))
		if err != nil {
			t.Fatal(err)
		}
		if _, err = store.db.ExecContext(ctx, `UPDATE jobs SET status='failed',failed=500,total=500 WHERE id=?`, jobs[0].ID); err != nil {
			t.Fatal(err)
		}
	}
	jobs, err := store.diagnosticJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	writeJSON(rec, 200, map[string]any{"jobs": jobs})
	t.Logf("response: %d bytes", rec.Body.Len())
	if rec.Body.Len() >= 4<<20 {
		t.Fatalf("response %d bytes exceeds Electron limit", rec.Body.Len())
	}
	var result struct {
		Jobs []struct {
			Failed         int
			Items          []json.RawMessage
			OmittedReasons map[string]int
			OmittedTimings int
		}
	}
	if err = json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if len(result.Jobs) != 32 || strings.Contains(rec.Body.String(), "PRIVATE") {
		t.Fatal("missing jobs or private data leaked")
	}
	for _, job := range result.Jobs {
		if job.Failed != 500 || job.OmittedReasons["download_result_missing"] != 436 || job.OmittedTimings <= 0 {
			t.Fatalf("lost counts: %+v", job.OmittedReasons)
		}
	}
}
