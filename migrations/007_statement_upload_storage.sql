-- =========================================================================
-- STS FINTECH PRIVATE LIMITED
-- Migration 007: Phase 2 Encrypted Statement Upload Storage, Job Retries & Retention
-- Target Database: sts_fintech_test first; sts_fintech only upon user approval
-- =========================================================================

BEGIN;

-- -------------------------------------------------------------------------
-- STEP 1: Extend import_jobs status & add retry / error / account metadata
-- -------------------------------------------------------------------------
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

ALTER TABLE import_jobs
    ADD CONSTRAINT chk_import_jobs_status
        CHECK (status IN (
            'queued', 'processing', 'uploaded', 'awaiting_password',
            'ready_for_review', 'partial_ready', 'confirmed', 'failed', 'cancelled'
        )),
    ADD COLUMN IF NOT EXISTS bank_account_id UUID NULL,
    ADD COLUMN IF NOT EXISTS retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
    ADD COLUMN IF NOT EXISTS last_error_code VARCHAR(64) NULL,
    ADD COLUMN IF NOT EXISTS last_error_message VARCHAR(255) NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'import_jobs'::regclass AND conname = 'fk_import_jobs_bank_account_user'
    ) THEN
        ALTER TABLE import_jobs
            ADD CONSTRAINT fk_import_jobs_bank_account_user
            FOREIGN KEY (bank_account_id, user_id) REFERENCES bank_accounts(id, user_id) ON DELETE SET NULL;
    END IF;
END $$;

-- -------------------------------------------------------------------------
-- STEP 2: Extend statement_files status & add AES-256-GCM storage / retention fields
-- -------------------------------------------------------------------------
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'statement_files'::regclass
          AND contype = 'c'
          AND (
              conname IN ('statement_files_status_check', 'chk_statement_files_status')
              OR pg_get_constraintdef(oid) ~* '\(\(status\)'
          )
    LOOP
        EXECUTE format('ALTER TABLE statement_files DROP CONSTRAINT %I', r.conname);
    END LOOP;
END $$;

ALTER TABLE statement_files
    ADD CONSTRAINT chk_statement_files_status
        CHECK (status IN (
            'queued', 'processing', 'uploaded', 'needs_password',
            'ready_for_review', 'partially_confirmed', 'confirmed', 'failed'
        )),
    ADD COLUMN IF NOT EXISTS storage_rel_path VARCHAR(255) NULL,
    ADD COLUMN IF NOT EXISTS encryption_iv CHAR(24) NULL,
    ADD COLUMN IF NOT EXISTS encryption_tag CHAR(32) NULL,
    ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS deleted_from_storage_at TIMESTAMPTZ NULL;

CREATE INDEX IF NOT EXISTS idx_statement_files_expires_active
    ON statement_files(expires_at)
    WHERE expires_at IS NOT NULL AND deleted_from_storage_at IS NULL;

-- -------------------------------------------------------------------------
-- STEP 3: Add AES-256-GCM storage / retention fields to statement_pages
-- -------------------------------------------------------------------------
ALTER TABLE statement_pages
    ADD COLUMN IF NOT EXISTS storage_rel_path VARCHAR(255) NULL,
    ADD COLUMN IF NOT EXISTS encryption_iv CHAR(24) NULL,
    ADD COLUMN IF NOT EXISTS encryption_tag CHAR(32) NULL,
    ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS deleted_from_storage_at TIMESTAMPTZ NULL;

CREATE INDEX IF NOT EXISTS idx_statement_pages_expires_active
    ON statement_pages(expires_at)
    WHERE expires_at IS NOT NULL AND deleted_from_storage_at IS NULL;

COMMIT;
