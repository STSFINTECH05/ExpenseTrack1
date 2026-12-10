-- =========================================================================
-- STS FINTECH PRIVATE LIMITED
-- Migration 008 ROLLBACK: Phase 3A Statement Extraction & Accuracy Gate
-- =========================================================================

BEGIN;

DO $$
DECLARE
    blocking_rows INTEGER := 0;
BEGIN
    SELECT COUNT(*)::int INTO blocking_rows
    FROM extracted_rows
    WHERE txn_date IS NULL
       OR direction IS NULL
       OR amount IS NULL
       OR amount_paise IS NULL
       OR suggested_type IS NULL
       OR suggested_flow_type IS NULL
       OR suggested_flow_nature IS NULL
       OR suggested_category IS NULL
       OR classification_source IS NULL;

    IF blocking_rows > 0 THEN
        RAISE EXCEPTION 'Refusing to rollback 008_statement_extraction_preview.sql while % unposted/failed Phase 3A extracted_rows exist.', blocking_rows
            USING ERRCODE = 'P0001';
    END IF;

    SELECT COUNT(*)::int INTO blocking_rows
    FROM statement_files
    WHERE status = 'ai_extraction_not_available'
       OR reconciliation_status = 'not_verifiable'
       OR extraction_method IN ('xls_html', 'xls_tsv');

    IF blocking_rows > 0 THEN
        RAISE EXCEPTION 'Refusing to rollback 008_statement_extraction_preview.sql while % Phase 3A statement_files row(s) exist.', blocking_rows
            USING ERRCODE = 'P0001';
    END IF;
END $$;

ALTER TABLE extracted_rows
    DROP CONSTRAINT IF EXISTS chk_extracted_rows_amount_positive,
    DROP CONSTRAINT IF EXISTS chk_extracted_rows_amount_paise_positive,
    DROP COLUMN IF EXISTS accuracy_errors,
    DROP COLUMN IF EXISTS accuracy_status,
    DROP COLUMN IF EXISTS extraction_confidence,
    DROP COLUMN IF EXISTS precision_flagged,
    DROP COLUMN IF EXISTS raw_balance_text,
    DROP COLUMN IF EXISTS raw_amount_text,
    DROP COLUMN IF EXISTS raw_date_text,
    DROP COLUMN IF EXISTS page_number;

ALTER TABLE extracted_rows
    ALTER COLUMN txn_date SET NOT NULL,
    ALTER COLUMN direction SET NOT NULL,
    ALTER COLUMN amount SET NOT NULL,
    ALTER COLUMN amount_paise SET NOT NULL,
    ALTER COLUMN suggested_type SET NOT NULL,
    ALTER COLUMN suggested_flow_type SET NOT NULL,
    ALTER COLUMN suggested_flow_type SET DEFAULT 'expense',
    ALTER COLUMN suggested_flow_nature SET NOT NULL,
    ALTER COLUMN suggested_flow_nature SET DEFAULT 'additional',
    ALTER COLUMN suggested_category SET NOT NULL,
    ALTER COLUMN suggested_category SET DEFAULT 'General',
    ALTER COLUMN classification_source SET NOT NULL,
    ALTER COLUMN classification_source SET DEFAULT 'heuristic',
    ADD CONSTRAINT extracted_rows_amount_check CHECK (amount > 0),
    ADD CONSTRAINT extracted_rows_amount_paise_check CHECK (amount_paise > 0);

ALTER TABLE statement_files
    DROP CONSTRAINT IF EXISTS chk_statement_files_status,
    DROP CONSTRAINT IF EXISTS chk_statement_files_reconciliation_status,
    DROP CONSTRAINT IF EXISTS chk_statement_files_extraction_method,
    DROP COLUMN IF EXISTS extracted_at,
    DROP COLUMN IF EXISTS reconciliation_details,
    DROP COLUMN IF EXISTS row_count_failed,
    DROP COLUMN IF EXISTS detected_order,
    DROP COLUMN IF EXISTS reconciliation_delta_paise,
    DROP COLUMN IF EXISTS total_debits_paise,
    DROP COLUMN IF EXISTS total_credits_paise,
    DROP COLUMN IF EXISTS closing_balance_paise,
    DROP COLUMN IF EXISTS opening_balance_paise;

ALTER TABLE statement_files
    ADD CONSTRAINT chk_statement_files_status
        CHECK (status IN (
            'queued', 'processing', 'uploaded', 'needs_password',
            'ready_for_review', 'partially_confirmed', 'confirmed', 'failed'
        )),
    ADD CONSTRAINT statement_files_reconciliation_status_check
        CHECK (reconciliation_status IN ('verified', 'mismatch', 'unverified')),
    ADD CONSTRAINT statement_files_extraction_method_check
        CHECK (extraction_method IN ('csv_parser', 'excel_parser', 'pdf_text', 'pdf_ocr', 'image_ocr'));

ALTER TABLE bank_layouts
    DROP COLUMN IF EXISTS is_verified;

DELETE FROM schema_migrations
WHERE filename = '008_statement_extraction_preview.sql';

COMMIT;
