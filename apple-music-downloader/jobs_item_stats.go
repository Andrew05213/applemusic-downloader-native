package main

import (
	"context"
	"time"
)

// This projection follows all item writes, including bulk retry/recovery SQL.
// Backfill and trigger installation commit together; reopening does not rescan.
func (s *JobStore) migrateItemStats(ctx context.Context) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer rollback(tx)
	var applied bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version=10)`).Scan(&applied); err != nil {
		return err
	}
	if applied {
		return nil
	}
	for _, stmt := range []string{
		`CREATE TABLE job_item_stats (
			job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
			revision INTEGER NOT NULL, item_count INTEGER NOT NULL,
			succeeded INTEGER NOT NULL, failed INTEGER NOT NULL, skipped INTEGER NOT NULL, unavailable INTEGER NOT NULL
		)`,
		`INSERT INTO job_item_stats SELECT job_id,1,count(*),sum(status='succeeded'),sum(status='failed'),sum(status='skipped'),sum(status='unavailable') FROM job_items GROUP BY job_id`,
		`CREATE INDEX job_items_first_problem ON job_items(job_id,created_at,id) WHERE status IN ('failed','unavailable')`,
		`CREATE INDEX job_items_waiting ON job_items(job_id) WHERE status='interrupted' AND error_code='session_verification_pending'`,
		`CREATE INDEX jobs_visible_by_time ON jobs(created_at,id) WHERE deleted_at IS NULL`,
		`CREATE INDEX jobs_active_by_time ON jobs(created_at,id) WHERE deleted_at IS NULL AND status IN ('queued','running','cancelling')`,
		`CREATE TRIGGER job_items_stats_insert AFTER INSERT ON job_items BEGIN
			INSERT INTO job_item_stats VALUES (NEW.job_id,1,1,NEW.status='succeeded',NEW.status='failed',NEW.status='skipped',NEW.status='unavailable')
			ON CONFLICT(job_id) DO UPDATE SET revision=revision+1,item_count=item_count+1,
				succeeded=succeeded+excluded.succeeded,failed=failed+excluded.failed,
				skipped=skipped+excluded.skipped,unavailable=unavailable+excluded.unavailable;
		END`,
		`CREATE TRIGGER job_items_stats_update AFTER UPDATE ON job_items BEGIN
			UPDATE job_item_stats SET revision=revision+1,
				succeeded=succeeded+(NEW.status='succeeded')-(OLD.status='succeeded'),
				failed=failed+(NEW.status='failed')-(OLD.status='failed'),
				skipped=skipped+(NEW.status='skipped')-(OLD.status='skipped'),
				unavailable=unavailable+(NEW.status='unavailable')-(OLD.status='unavailable')
			WHERE job_id=NEW.job_id;
		END`,
		`CREATE TRIGGER job_items_stats_delete AFTER DELETE ON job_items BEGIN
			UPDATE job_item_stats SET revision=revision+1,item_count=item_count-1,
				succeeded=succeeded-(OLD.status='succeeded'),failed=failed-(OLD.status='failed'),
				skipped=skipped-(OLD.status='skipped'),unavailable=unavailable-(OLD.status='unavailable')
			WHERE job_id=OLD.job_id;
		END`,
	} {
		if _, err := tx.ExecContext(ctx, stmt); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO schema_migrations(version,applied_at) VALUES(10,?)`, time.Now().UTC().UnixNano()); err != nil {
		return err
	}
	return tx.Commit()
}
