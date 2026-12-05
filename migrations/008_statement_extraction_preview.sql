-- =========================================================================
-- STS FINTECH PRIVATE LIMITED
-- Migration 008: Phase 3A Deterministic Statement Extraction & Accuracy Gate
-- Target Database: sts_fintech_test first; sts_fintech only upon user backup + approval
-- =========================================================================

BEGIN;

-- -------------------------------------------------------------------------
-- STEP 1: Add is_verified flag to bank_layouts (built-in templates remain FALSE)
-- -------------------------------------------------------------------------
ALTER TABLE bank_layouts
    ADD COLUMN IF NOT EXISTS is_verified BOOLEAN NOT NULL DEFAULT FALSE;

-- -------------------------------------------------------------------------
-- STEP 2: Extend statement_files CHECK constraints and add paise / audit columns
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
              conname IN (
                  'statement_files_status_check',
                  'chk_statement_files_status',
                  'statement_files_reconciliation_status_check',
                  'chk_statement_files_reconciliation_status',
                  'statement_files_extraction_method_check',
                  'chk_statement_files_extraction_method'
              )
              OR pg_get_constraintdef(oid) ~* '\(\((status|reconciliation_status|extraction_method)\)'
          )
    LOOP
        EXECUTE format('ALTER TABLE statement_files DROP CONSTRAINT %I', r.conname);
    END LOOP;
END $$;

ALTER TABLE statement_files
    ADD CONSTRAINT chk_statement_files_status
        CHECK (status IN (
            'queued', 'processing', 'uploaded', 'needs_password',
            'ai_extraction_not_available',
            'ready_for_review', 'partially_confirmed', 'confirmed', 'failed'
        )),
    ADD CONSTRAINT chk_statement_files_reconciliation_status
        CHECK (reconciliation_status IN ('verified', 'mismatch', 'not_verifiable', 'unverified')),
    ADD CONSTRAINT chk_statement_files_extraction_method
        CHECK (extraction_method IN (
            'csv_parser', 'excel_parser', 'xls_html', 'xls_tsv',
            'pdf_text', 'pdf_ocr', 'image_ocr'
        )),
    ADD COLUMN IF NOT EXISTS opening_balance_paise BIGINT NULL,
    ADD COLUMN IF NOT EXISTS closing_balance_paise BIGINT NULL,
    ADD COLUMN IF NOT EXISTS total_credits_paise BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS total_debits_paise BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS reconciliation_delta_paise BIGINT NULL,
    ADD COLUMN IF NOT EXISTS detected_order VARCHAR(20) NULL
        CHECK (detected_order IS NULL OR detected_order IN ('oldest_first', 'newest_first', 'unknown')),
    ADD COLUMN IF NOT EXISTS row_count_failed INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS reconciliation_details JSONB NULL,
    ADD COLUMN IF NOT EXISTS extracted_at TIMESTAMPTZ NULL;

-- -------------------------------------------------------------------------
-- STEP 3: Extend extracted_rows for pre-classification Phase 3A preview
--         and saving precision-flagged / failed rows without silent rounding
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
          AND pg_get_constraintdef(oid) ~* '(amount|amount_paise|accuracy_status)'
    LOOP
        EXECUTE format('ALTER TABLE extracted_rows DROP CONSTRAINT %I', r.conname);
    END LOOP;
END $$;

ALTER TABLE extracted_rows
    ALTER COLUMN txn_date DROP NOT NULL,
    ALTER COLUMN direction DROP NOT NULL,
    ALTER COLUMN amount DROP NOT NULL,
    ALTER COLUMN amount_paise DROP NOT NULL,
    ALTER COLUMN suggested_type DROP NOT NULL,
    ALTER COLUMN suggested_flow_type DROP NOT NULL,
    ALTER COLUMN suggested_flow_type DROP DEFAULT,
    ALTER COLUMN suggested_flow_nature DROP NOT NULL,
    ALTER COLUMN suggested_flow_nature DROP DEFAULT,
    ALTER COLUMN suggested_category DROP NOT NULL,
    ALTER COLUMN suggested_category DROP DEFAULT,
    ALTER COLUMN classification_source DROP NOT NULL,
    ALTER COLUMN classification_source DROP DEFAULT;

ALTER TABLE extracted_rows
    ADD CONSTRAINT chk_extracted_rows_amount_positive
        CHECK (amount IS NULL OR amount > 0),
    ADD CONSTRAINT chk_extracted_rows_amount_paise_positive
        CHECK (amount_paise IS NULL OR amount_paise > 0),
    ADD COLUMN IF NOT EXISTS page_number INTEGER NOT NULL DEFAULT 1 CHECK (page_number >= 1),
    ADD COLUMN IF NOT EXISTS raw_date_text VARCHAR(64) NULL,
    ADD COLUMN IF NOT EXISTS raw_amount_text VARCHAR(64) NULL,
    ADD COLUMN IF NOT EXISTS raw_balance_text VARCHAR(64) NULL,
    ADD COLUMN IF NOT EXISTS precision_flagged BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS extraction_confidence NUMERIC(4, 3) NULL,
    ADD COLUMN IF NOT EXISTS accuracy_status VARCHAR(20) NOT NULL DEFAULT 'passed'
        CHECK (accuracy_status IN ('passed', 'failed')),
    ADD COLUMN IF NOT EXISTS accuracy_errors JSONB NOT NULL DEFAULT '[]'::jsonb;

COMMIT;
