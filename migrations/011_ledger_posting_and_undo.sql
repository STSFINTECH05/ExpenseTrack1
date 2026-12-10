-- =========================================================================
-- STS FINTECH PRIVATE LIMITED
-- Migration 011: Phase 4B Ledger Posting, Skipped Review State, Witness Keys & Undo Audit
-- Target Database: sts_fintech_test first; sts_fintech only upon user backup + approval
-- =========================================================================

BEGIN;

-- -------------------------------------------------------------------------
-- STEP 1: Extend import_jobs for ledger_post jobs, counts, & undone state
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
            'ready_for_review', 'partial_ready', 'confirmed', 'undone', 'failed', 'cancelled'
        )),
    ADD COLUMN IF NOT EXISTS job_kind VARCHAR(24) NOT NULL DEFAULT 'upload'
        CHECK (job_kind IN ('upload', 'ledger_post')),
    ADD COLUMN IF NOT EXISTS statement_file_id UUID NULL REFERENCES statement_files(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS rows_posted INTEGER NOT NULL DEFAULT 0 CHECK (rows_posted >= 0),
    ADD COLUMN IF NOT EXISTS rows_skipped_duplicate INTEGER NOT NULL DEFAULT 0 CHECK (rows_skipped_duplicate >= 0),
    ADD COLUMN IF NOT EXISTS rows_skipped_review INTEGER NOT NULL DEFAULT 0 CHECK (rows_skipped_review >= 0),
    ADD COLUMN IF NOT EXISTS undone_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS undone_by INTEGER NULL REFERENCES users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_import_jobs_user_stmt_kind
    ON import_jobs(user_id, statement_file_id, job_kind)
    WHERE statement_file_id IS NOT NULL;

-- -------------------------------------------------------------------------
-- STEP 2: Track last posted import job on statement_files
-- -------------------------------------------------------------------------
ALTER TABLE statement_files
    ADD COLUMN IF NOT EXISTS last_posted_import_job_id UUID NULL REFERENCES import_jobs(id) ON DELETE SET NULL;

-- -------------------------------------------------------------------------
-- STEP 3: Extend segregation with import_job_id and refund_of_segregation_id
--         (Raw narrations stay strictly in extracted_rows, NOT segregation)
-- -------------------------------------------------------------------------
ALTER TABLE segregation
    ADD COLUMN IF NOT EXISTS import_job_id UUID NULL REFERENCES import_jobs(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS refund_of_segregation_id INTEGER NULL REFERENCES segregation(id) ON DELETE SET NULL;

ALTER TABLE segregation DROP CONSTRAINT IF EXISTS chk_segregation_no_self_refund;
ALTER TABLE segregation
    ADD CONSTRAINT chk_segregation_no_self_refund
    CHECK (refund_of_segregation_id IS NULL OR refund_of_segregation_id <> id);

CREATE INDEX IF NOT EXISTS idx_segregation_user_import_job
    ON segregation(user_id, import_job_id)
    WHERE import_job_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_segregation_refund_of
    ON segregation(refund_of_segregation_id)
    WHERE refund_of_segregation_id IS NOT NULL;

-- -------------------------------------------------------------------------
-- STEP 4: Extend extracted_rows with explicit skipped state & witness_key
-- -------------------------------------------------------------------------
ALTER TABLE extracted_rows
    ADD COLUMN IF NOT EXISTS is_skipped BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS skipped_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS witness_key CHAR(64) NULL;

CREATE INDEX IF NOT EXISTS idx_extracted_rows_user_witness_key
    ON extracted_rows(user_id, witness_key)
    WHERE witness_key IS NOT NULL;

-- -------------------------------------------------------------------------
-- STEP 5: Extend statement_transaction_witnesses with witness_key & row_fingerprint
-- -------------------------------------------------------------------------
ALTER TABLE statement_transaction_witnesses
    ADD COLUMN IF NOT EXISTS witness_key CHAR(64) NULL,
    ADD COLUMN IF NOT EXISTS row_fingerprint CHAR(64) NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_witness_user_witness_key_unique
    ON statement_transaction_witnesses(user_id, witness_key)
    WHERE witness_key IS NOT NULL;

-- -------------------------------------------------------------------------
-- STEP 6: Create statement_import_audit for posting & undo audit trail
-- -------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS statement_import_audit (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    statement_file_id UUID NULL REFERENCES statement_files(id) ON DELETE SET NULL,
    import_job_id UUID NULL REFERENCES import_jobs(id) ON DELETE SET NULL,
    action VARCHAR(24) NOT NULL CHECK (action IN ('post', 'undo')),
    rows_posted INTEGER NOT NULL DEFAULT 0,
    rows_skipped_duplicate INTEGER NOT NULL DEFAULT 0,
    rows_skipped_review INTEGER NOT NULL DEFAULT 0,
    rows_removed INTEGER NOT NULL DEFAULT 0,
    edited_rows_affected INTEGER NOT NULL DEFAULT 0,
    unlinked_refunds_count INTEGER NOT NULL DEFAULT 0,
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_stmt_import_audit_user_stmt
    ON statement_import_audit(user_id, statement_file_id, created_at DESC);

COMMIT;
