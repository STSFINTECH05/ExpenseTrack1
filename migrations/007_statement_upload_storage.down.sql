-- =========================================================================
-- STS FINTECH PRIVATE LIMITED
-- Migration 007 ROLLBACK: Phase 2 Encrypted Statement Upload Storage
-- =========================================================================

BEGIN;

DO $$
DECLARE
    active_upload_count INTEGER := 0;
BEGIN
    SELECT COUNT(*)::int INTO active_upload_count
    FROM statement_files
    WHERE status = 'uploaded';

    IF active_upload_count > 0 THEN
        RAISE EXCEPTION 'Refusing to rollback 007_statement_upload_storage.sql while % uploaded statement_files row(s) exist.', active_upload_count
            USING ERRCODE = 'P0001';
    END IF;
END $$;

DROP INDEX IF EXISTS idx_statement_pages_expires_active;
ALTER TABLE statement_pages
    DROP COLUMN IF EXISTS deleted_from_storage_at,
    DROP COLUMN IF EXISTS expires_at,
    DROP COLUMN IF EXISTS encryption_tag,
    DROP COLUMN IF EXISTS encryption_iv,
    DROP COLUMN IF EXISTS storage_rel_path;

DROP INDEX IF EXISTS idx_statement_files_expires_active;
ALTER TABLE statement_files
    DROP CONSTRAINT IF EXISTS chk_statement_files_status,
    DROP CONSTRAINT IF EXISTS statement_files_status_check,
    DROP COLUMN IF EXISTS deleted_from_storage_at,
    DROP COLUMN IF EXISTS expires_at,
    DROP COLUMN IF EXISTS encryption_tag,
    DROP COLUMN IF EXISTS encryption_iv,
    DROP COLUMN IF EXISTS storage_rel_path;

ALTER TABLE statement_files
    ADD CONSTRAINT statement_files_status_check
        CHECK (status IN (
            'queued', 'processing', 'needs_password',
            'ready_for_review', 'partially_confirmed', 'confirmed', 'failed'
        ));

ALTER TABLE import_jobs
    DROP CONSTRAINT IF EXISTS fk_import_jobs_bank_account_user,
    DROP CONSTRAINT IF EXISTS chk_import_jobs_status,
    DROP CONSTRAINT IF EXISTS import_jobs_status_check,
    DROP COLUMN IF EXISTS last_error_message,
    DROP COLUMN IF EXISTS last_error_code,
    DROP COLUMN IF EXISTS retry_count,
    DROP COLUMN IF EXISTS bank_account_id;

ALTER TABLE import_jobs
    ADD CONSTRAINT import_jobs_status_check
        CHECK (status IN (
            'queued', 'processing', 'awaiting_password',
            'ready_for_review', 'partial_ready', 'confirmed', 'failed', 'cancelled'
        ));

DELETE FROM schema_migrations
WHERE filename = '007_statement_upload_storage.sql';

COMMIT;
