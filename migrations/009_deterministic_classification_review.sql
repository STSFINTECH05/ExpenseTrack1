-- =========================================================================
-- STS FINTECH PRIVATE LIMITED
-- Migration 009: Phase 4A Deterministic Classification & Review Metadata
-- Target Database: sts_fintech_test first; sts_fintech only upon user backup + approval
-- =========================================================================

BEGIN;

-- -------------------------------------------------------------------------
-- STEP 1: Extend extracted_rows with channel, normalized counterparty,
--         reason, needs_review flag, refund linkage & expanded sources
-- -------------------------------------------------------------------------
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'extracted_rows'::regclass
          AND contype = 'c'
          AND (
              conname IN ('extracted_rows_classification_source_check', 'chk_extracted_rows_classification_source')
              OR pg_get_constraintdef(oid) ~* 'classification_source'
          )
    LOOP
        EXECUTE format('ALTER TABLE extracted_rows DROP CONSTRAINT %I', r.conname);
    END LOOP;
END $$;

ALTER TABLE extracted_rows
    ADD COLUMN IF NOT EXISTS detected_channel VARCHAR(32) NULL,
    ADD COLUMN IF NOT EXISTS normalized_counterparty VARCHAR(160) NULL,
    ADD COLUMN IF NOT EXISTS classification_reason VARCHAR(255) NULL,
    ADD COLUMN IF NOT EXISTS needs_review BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS refund_of_extracted_row_id UUID NULL REFERENCES extracted_rows(id) ON DELETE SET NULL;

ALTER TABLE extracted_rows
    ADD CONSTRAINT chk_extracted_rows_classification_source
        CHECK (
            classification_source IS NULL
            OR classification_source IN (
                'category_rule',
                'merchant_memory',
                'merchant_dictionary',
                'regex_rule',
                'recurring_series',
                'transfer_matcher',
                'refund_matcher',
                'ml_microservice',
                'heuristic',
                'uncategorised',
                'user_edited'
            )
        );

CREATE INDEX IF NOT EXISTS idx_extracted_rows_user_acct_date
    ON extracted_rows(user_id, bank_account_id, txn_date);

CREATE INDEX IF NOT EXISTS idx_extracted_rows_stmt_needs_review
    ON extracted_rows(statement_file_id, needs_review);

-- -------------------------------------------------------------------------
-- STEP 2: Extend recurring_series for per-bank-account uniqueness,
--         review_status (Confirm/Reject/Needs Confirmation),
--         amount_variability ("fixed, variable amount"), and metadata
-- -------------------------------------------------------------------------
DROP INDEX IF EXISTS idx_recurring_series_user_kind_merchant;

CREATE UNIQUE INDEX IF NOT EXISTS idx_recurring_series_user_acct_kind_merchant
    ON recurring_series(
        user_id,
        COALESCE(bank_account_id, '00000000-0000-0000-0000-000000000000'::uuid),
        series_kind,
        normalized_merchant
    );

ALTER TABLE recurring_series
    ADD COLUMN IF NOT EXISTS review_status VARCHAR(24) NOT NULL DEFAULT 'detected'
        CHECK (review_status IN ('detected', 'needs_confirmation', 'confirmed', 'rejected')),
    ADD COLUMN IF NOT EXISTS amount_variability VARCHAR(24) NOT NULL DEFAULT 'stable'
        CHECK (amount_variability IN ('stable', 'variable_amount')),
    ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

-- -------------------------------------------------------------------------
-- STEP 3: Track statement classification timestamps & summary
-- -------------------------------------------------------------------------
ALTER TABLE statement_files
    ADD COLUMN IF NOT EXISTS classified_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS classification_summary JSONB NULL;

COMMIT;
