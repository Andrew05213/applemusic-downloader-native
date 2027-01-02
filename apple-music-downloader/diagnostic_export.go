package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"regexp"

	"github.com/Andrew05213/applemusic_downloader/internal/transfer"
)

// Bound the projection before the Electron transport, not just the saved file.
// No title, path, free-form message or source ID is required by the exporter.
type diagnosticJob struct {
	ID             string           `json:"-"`
	Status         JobStatus        `json:"status"`
	Total          int              `json:"total"`
	Succeeded      int              `json:"succeeded"`
	Failed         int              `json:"failed"`
	Skipped        int              `json:"skipped"`
	Unavailable    int              `json:"unavailable"`
	ErrorCode      string           `json:"errorCode,omitempty"`
	Items          []diagnosticItem `json:"items"`
	OmittedReasons map[string]int   `json:"omittedReasons,omitempty"`
	OmittedTimings int              `json:"omittedTimings,omitempty"`
}
type diagnosticItem struct {
	Position       int                       `json:"position"`
	Status         JobItemStatus             `json:"status,omitempty"`
	ErrorCode      string                    `json:"errorCode,omitempty"`
	FirstErrorCode string                    `json:"firstErrorCode,omitempty"`
	Timing         *transfer.TrackTiming     `json:"timing,omitempty"`
	AudioIntegrity *audioIntegrityDiagnostic `json:"audioIntegrity,omitempty"`
}

var diagnosticKey = regexp.MustCompile(`^[a-z0-9_]{1,64}$`)

func diagnosticCode(s string) string {
	if s != "" && !diagnosticKey.MatchString(s) {
		return "unknown"
	}
	return s
}

func (s *JobStore) diagnosticJobs(ctx context.Context) ([]diagnosticJob, error) {
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer rollback(tx)
	rows, err := tx.QueryContext(ctx, `SELECT id,status,total,succeeded,failed,skipped,unavailable,error_code FROM jobs WHERE deleted_at IS NULL
 ORDER BY (failed>0 OR status IN ('failed','partial','interrupted')) DESC,updated_at DESC,id DESC LIMIT 32`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	jobs := make([]diagnosticJob, 0, 32)
	for rows.Next() {
		var j diagnosticJob
		if err := rows.Scan(&j.ID, &j.Status, &j.Total, &j.Succeeded, &j.Failed, &j.Skipped, &j.Unavailable, &j.ErrorCode); err != nil {
			return nil, err
		}
		j.ErrorCode = diagnosticCode(j.ErrorCode)
		j.Status = JobStatus(diagnosticCode(string(j.Status)))
		jobs = append(jobs, j)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// At most 3072 fixed-field timing samples plus 2048 failure details.
	for i := range jobs {
		if err := jobs[i].collect(ctx, tx, min(1024, 3072/len(jobs))); err != nil {
			return nil, err
		}
	}
	return jobs, tx.Commit()
}

func (j *diagnosticJob) collect(ctx context.Context, tx *sql.Tx, timingLimit int) error {
	rows, err := tx.QueryContext(ctx, `SELECT status,error_code,first_error_code,timing,audio_integrity FROM job_items WHERE job_id=? ORDER BY created_at,id`, j.ID)
	if err != nil {
		return err
	}
	defer rows.Close()
	j.OmittedReasons = make(map[string]int)
	details, timed := 0, 0
	for pos := 1; rows.Next(); pos++ {
		var status JobItemStatus
		var code, first, timing, integrityRaw string
		if err := rows.Scan(&status, &code, &first, &timing, &integrityRaw); err != nil {
			return err
		}
		item := diagnosticItem{Position: pos}
		integrity := decodeStoredAudioIntegrity(integrityRaw)
		if status == JobItemStatusFailed || status == JobItemStatusUnavailable || status == JobItemStatusInterrupted || (status == JobItemStatusSkipped && code != "") {
			code = diagnosticCode(code)
			if details < 64 {
				item.Status, item.ErrorCode, item.FirstErrorCode = status, code, diagnosticCode(first)
				item.AudioIntegrity = integrity
				details++
			} else {
				if _, ok := j.OmittedReasons[code]; !ok && len(j.OmittedReasons) >= 64 {
					code = "unknown"
				}
				j.OmittedReasons[code]++
			}
		} else if status == JobItemStatusSucceeded && integrity != nil && integrity.RepairApplied {
			if details < 64 {
				item.Status = status
				item.AudioIntegrity = integrity
				details++
			}
		}
		if timing != "" {
			if timed >= timingLimit || len(timing) > 2048 || json.Unmarshal([]byte(timing), &item.Timing) != nil || item.Timing == nil {
				item.Timing = nil
				j.OmittedTimings++
			} else {
				timed++
			}
		}
		if item.Status != "" || item.Timing != nil || item.AudioIntegrity != nil {
			j.Items = append(j.Items, item)
		}
	}
	return rows.Err()
}
