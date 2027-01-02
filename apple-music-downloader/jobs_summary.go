package main

import (
	"context"
	"database/sql"
	"errors"
	"strconv"
	"strings"

	"github.com/Andrew05213/applemusic_downloader/internal/transfer"
)

type itemProblem struct {
	ErrorCode    string `json:"errorCode,omitempty"`
	ErrorMessage string `json:"errorMessage,omitempty"`
}

// Job totals are also used by non-itemized jobs; ItemCount specifically counts
// durable detail rows. A revision is opaque to clients (not a JS timestamp).
type JobSummary struct {
	Job
	ItemCount         int          `json:"itemCount"`
	ItemsRevision     string       `json:"itemsRevision"`
	WaitingForSession bool         `json:"waitingForSession"`
	FirstFailedItem   *itemProblem `json:"firstFailedItem,omitempty"`
}

type displayItem struct {
	FirstErrorCode string                    `json:"firstErrorCode,omitempty"`
	ID             string                    `json:"id"`
	SourceID       string                    `json:"sourceId"`
	Name           string                    `json:"name"`
	Status         JobItemStatus             `json:"status"`
	AudioIntegrity *audioIntegrityDiagnostic `json:"audioIntegrity,omitempty"`
	itemProblem
}

type JobItemsPage struct {
	Items    []displayItem `json:"items"`
	Total    int           `json:"total"`
	Revision string        `json:"revision"`
}

// Pick the bounded job page first. Both per-job probes use partial indexes;
// neither materializes track lists or diagnostic timing blobs.
func (m *JobManager) ListSummaries(ctx context.Context, active bool, limit int) ([]JobSummary, error) {
	jobs, _, err := m.SummaryPage(ctx, active, limit, 0, "")
	return jobs, err
}

type retryTarget struct {
	ID      string `json:"id"`
	Attempt int    `json:"attempt"`
}

// A single SQLite statement fixes membership before the confirmation dialog.
// Return no partial selection if a pathological queue exceeds the IPC budget.
func (m *JobManager) RetryTargets(ctx context.Context) ([]retryTarget, error) {
	const maxTargets = 10000
	rows, err := m.store.db.QueryContext(ctx, `SELECT id,attempt FROM jobs
		WHERE deleted_at IS NULL AND status IN ('partial','failed') AND failed>0
		AND EXISTS (SELECT 1 FROM job_items i WHERE i.job_id=jobs.id AND i.status='failed')
		AND NOT EXISTS (SELECT 1 FROM job_items i WHERE i.job_id=jobs.id AND i.status='interrupted')
		ORDER BY created_at DESC,id DESC LIMIT ?`, maxTargets+1)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	targets := []retryTarget{}
	for rows.Next() {
		if len(targets) == maxTargets {
			return nil, newInputError("too many retry targets")
		}
		var target retryTarget
		if err := rows.Scan(&target.ID, &target.Attempt); err != nil {
			return nil, err
		}
		targets = append(targets, target)
	}
	return targets, rows.Err()
}

func (m *JobManager) SummaryPage(ctx context.Context, active bool, limit, offset int, filter string) ([]JobSummary, bool, error) {
	if offset < 0 || (active && filter != "") {
		return nil, false, newInputError("invalid job page")
	}
	var condition string
	switch filter {
	case "":
	case "active":
		condition = " AND status IN ('queued','running','cancelling')"
	case "partial", "failed", "succeeded", "interrupted", "cancelled":
		condition = " AND status='" + filter + "'"
	default:
		return nil, false, newInputError("invalid job filter")
	}
	if limit < 1 || limit > 100 {
		return nil, false, newInputError("summary limit must be between 1 and 100")
	}
	jobs, err := m.readSummaryPage(ctx, active, limit+1, offset, condition)
	if len(jobs) > limit {
		return jobs[:limit], true, err
	}
	return jobs, false, err
}

func (m *JobManager) readSummaryPage(ctx context.Context, active bool, limit, offset int, condition string) ([]JobSummary, error) {
	where, order, pageOrder := " INDEXED BY jobs_visible_by_time WHERE deleted_at IS NULL", "created_at DESC, id DESC", "p.created_at DESC, p.id DESC"
	if active {
		where = " INDEXED BY jobs_active_by_time WHERE deleted_at IS NULL AND status IN ('queued','running','cancelling')"
		order, pageOrder = "created_at, id", "p.created_at, p.id"
	}
	query := `SELECT p.*,COALESCE(s.item_count,0),COALESCE(s.revision,0),
		p.status='running' AND EXISTS(SELECT 1 FROM job_items w WHERE w.job_id=p.id AND w.status='interrupted' AND w.error_code='session_verification_pending'),
		f.error_code,f.error_message
		FROM (` + jobSelect + where + condition + " ORDER BY " + order + ` LIMIT ? OFFSET ?) p
		LEFT JOIN job_item_stats s ON s.job_id=p.id
		LEFT JOIN job_items f ON f.id=(SELECT id FROM job_items e WHERE e.job_id=p.id AND e.status IN ('failed','unavailable') ORDER BY e.created_at,e.id LIMIT 1)
		ORDER BY ` + pageOrder
	tx, err := m.store.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer rollback(tx)
	rows, err := tx.QueryContext(ctx, query, limit, offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := make([]JobSummary, 0)
	for rows.Next() {
		var entry JobSummary
		var rev int64
		var code, message sql.NullString
		entry.Job, err = scanJob(rows, &entry.ItemCount, &rev, &entry.WaitingForSession, &code, &message)
		if err != nil {
			return nil, err
		}
		entry.ItemsRevision = strconv.FormatInt(rev, 10)
		if code.Valid {
			entry.FirstFailedItem = &itemProblem{code.String, message.String}
		}
		result = append(result, entry)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	for i := range result {
		entry := &result[i]
		entry.Job = m.withTelemetry(entry.Job)
		if entry.Transfer != nil && len(entry.Transfer.Items) > 0 {
			if err := filterTerminalProgress(ctx, tx, entry.ID, entry.Transfer); err != nil {
				return nil, err
			}
		}
	}
	return result, tx.Commit()
}

// The meter can lag a committed terminal receipt by a tick. Probe only the
// bounded set of current transfer IDs, not all completed songs in the job.
func filterTerminalProgress(ctx context.Context, tx *sql.Tx, id string, value *JobTransfer) error {
	args := make([]any, 1, len(value.Items)+1)
	args[0] = id
	for _, item := range value.Items {
		args = append(args, item.SourceID)
	}
	rows, err := tx.QueryContext(ctx, `SELECT source_id FROM job_items WHERE job_id=? AND source_id IN (`+strings.TrimSuffix(strings.Repeat("?,", len(value.Items)), ",")+`) AND status NOT IN ('queued','running')`, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	terminal := make(map[string]bool)
	for rows.Next() {
		var source string
		if err := rows.Scan(&source); err != nil {
			return err
		}
		terminal[source] = true
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if len(terminal) > 0 {
		// withTelemetry copied the snapshot, not its shared slice.
		live := make([]transfer.ItemProgress, 0, len(value.Items))
		for _, item := range value.Items {
			if !terminal[item.SourceID] {
				live = append(live, item)
			}
		}
		value.Items = live
	}
	return nil
}

func (m *JobManager) ItemPage(ctx context.Context, id string, offset, limit int) (JobItemsPage, error) {
	var page JobItemsPage
	if offset < 0 || limit < 1 || limit > 100 {
		return page, newInputError("invalid item page offset or limit")
	}
	tx, err := m.store.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return page, err
	}
	defer rollback(tx)
	var revision int64
	err = tx.QueryRowContext(ctx, `SELECT COALESCE(s.item_count,0),COALESCE(s.revision,0) FROM jobs j LEFT JOIN job_item_stats s ON s.job_id=j.id WHERE j.id=? AND j.deleted_at IS NULL`, id).Scan(&page.Total, &revision)
	if errors.Is(err, sql.ErrNoRows) {
		return page, ErrJobNotFound
	}
	if err != nil {
		return page, err
	}
	page.Revision = strconv.FormatInt(revision, 10)
	page.Items = []displayItem{}
	if offset < page.Total {
		rows, err := tx.QueryContext(ctx, `SELECT id, source_id, name, status, error_code, error_message, first_error_code, audio_integrity FROM job_items WHERE job_id=? ORDER BY created_at,id LIMIT ? OFFSET ?`, id, limit, offset)
		if err != nil {
			return page, err
		}
		defer rows.Close()
		for rows.Next() {
			var item displayItem
			var integrity string
			if err := rows.Scan(&item.ID, &item.SourceID, &item.Name, &item.Status, &item.ErrorCode, &item.ErrorMessage, &item.FirstErrorCode, &integrity); err != nil {
				return page, err
			}
			item.AudioIntegrity = decodeStoredAudioIntegrity(integrity)
			page.Items = append(page.Items, item)
		}
		if err := rows.Err(); err != nil {
			return page, err
		}
		if err := rows.Close(); err != nil {
			return page, err
		}
	}
	return page, tx.Commit()
}
