-- =========================================================================
-- STS FINTECH PRIVATE LIMITED
-- Migration 011 Rollback: Phase 4B Ledger Posting, Witness Keys & Undo Audit
-- =========================================================================

BEGIN;

DROP INDEX IF EXISTS idx_stmt_import_audit_user_stmt;
DROP TABLE IF EXISTS statement_import_audit;

DROP INDEX IF EXISTS idx_witness_user_witness_key_unique;
ALTER TABLE statement_transaction_witnesses
    DROP COLUMN IF EXISTS witness_key,
    DROP COLUMN IF EXISTS row_fingerprint;

DROP INDEX IF EXISTS idx_extracted_rows_user_witness_key;
ALTER TABLE extracted_rows
    DROP COLUMN IF EXISTS is_skipped,
    DROP COLUMN IF EXISTS skipped_at,
    DROP COLUMN IF EXISTS witness_key;

DROP INDEX IF EXISTS idx_segregation_refund_of;
DROP INDEX IF EXISTS idx_segregation_user_import_job;
ALTER TABLE segregation DROP CONSTRAINT IF EXISTS chk_segregation_no_self_refund;
ALTER TABLE segregation
    DROP COLUMN IF EXISTS refund_of_segregation_id,
    DROP COLUMN IF EXISTS import_job_id;

ALTER TABLE statement_files
    DROP COLUMN IF EXISTS last_posted_import_job_id;

DROP INDEX IF EXISTS idx_import_jobs_user_stmt_kind;

DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'import_jobs'::regclass
          AND contype = 'c'
          AND (
              conname IN ('import_jobs_status_check', 'chk_import_jobs_status')
              OR pg_get_constraintdef(oid) ~* '\(\(status\)'
          )
    LOOP
        EXECUTE format('ALTER TABLE import_jobs DROP CONSTRAINT %I', r.conname);
    END LOOP;
END $$;

UPDATE import_jobs SET status = 'cancelled' WHERE status = 'undone';

ALTER TABLE import_jobs
    ADD CONSTRAINT chk_import_jobs_status
        CHECK (status IN (
            'queued', 'processing', 'uploaded', 'awaiting_password',
            'ready_for_review', 'partial_ready', 'confirmed', 'failed', 'cancelled'
        )),
    DROP COLUMN IF EXISTS undone_by,
    DROP COLUMN IF EXISTS undone_at,
    DROP COLUMN IF EXISTS rows_skipped_review,
    DROP COLUMN IF EXISTS rows_skipped_duplicate,
    DROP COLUMN IF EXISTS rows_posted,
    DROP COLUMN IF EXISTS statement_file_id,
    DROP COLUMN IF EXISTS job_kind;

DELETE FROM schema_migrations
WHERE filename = '011_ledger_posting_and_undo.sql';

COMMIT;
