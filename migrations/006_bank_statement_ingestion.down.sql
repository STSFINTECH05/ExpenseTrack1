-- =========================================================================
-- STS FINTECH PRIVATE LIMITED
-- Migration 006 ROLLBACK: Bank Statement Ingestion & Provenance
-- Safety Rule: Refuses to run while imported ledger rows exist in segregation
-- unless explicit approval is provided via:
--   SET LOCAL app.confirm_delete_imported_rows = 'I_APPROVE_DELETING_IMPORTED_ROWS';
-- =========================================================================

BEGIN;

-- -------------------------------------------------------------------------
-- STEP 1: Safety Guard — Refuse rollback if imported ledger rows exist
-- -------------------------------------------------------------------------
DO $$
DECLARE
    has_source_type BOOLEAN;
    has_extracted_id BOOLEAN;
    imported_count INTEGER := 0;
    approval TEXT := current_setting('app.confirm_delete_imported_rows', true);
BEGIN
    SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'segregation' AND column_name = 'source_type'
    ) INTO has_source_type;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'segregation' AND column_name = 'source_extracted_row_id'
    ) INTO has_extracted_id;

    IF has_source_type AND has_extracted_id THEN
        SELECT COUNT(*)::int INTO imported_count
        FROM segregation
        WHERE source_type = 'bank_statement'
           OR source_extracted_row_id IS NOT NULL
           OR source_statement_id IS NOT NULL;
    ELSIF has_source_type THEN
        SELECT COUNT(*)::int INTO imported_count
        FROM segregation
        WHERE source_type = 'bank_statement';
    END IF;

    IF imported_count > 0 AND COALESCE(approval, '') <> 'I_APPROVE_DELETING_IMPORTED_ROWS' THEN
        RAISE EXCEPTION 'Refusing to run 006_bank_statement_ingestion.down.sql: % imported bank_statement row(s) exist in segregation. Explicit approval is required before removing imported ledger rows.', imported_count
            USING ERRCODE = 'P0001';
    END IF;
END $$;

-- -------------------------------------------------------------------------
-- STEP 2: Drop deferred link integrity triggers & sync trigger
-- -------------------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_verify_segregation_extracted_link ON segregation;
DROP TRIGGER IF EXISTS trg_verify_extracted_segregation_link ON extracted_rows;
DROP TRIGGER IF EXISTS trg_segregation_sync_flow ON segregation;

DROP FUNCTION IF EXISTS fn_verify_segregation_extracted_link();
DROP FUNCTION IF EXISTS fn_verify_extracted_segregation_link();
DROP FUNCTION IF EXISTS fn_segregation_sync_flow();

-- -------------------------------------------------------------------------
-- STEP 3: Remove imported statement rows ONLY (if guard approved above)
-- Manual/SMS/AI rows are never deleted
-- -------------------------------------------------------------------------
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'segregation' AND column_name = 'source_type'
    ) THEN
        DELETE FROM segregation
        WHERE source_type = 'bank_statement'
           OR source_extracted_row_id IS NOT NULL
           OR source_statement_id IS NOT NULL;
    END IF;
END $$;

-- -------------------------------------------------------------------------
-- STEP 4: Drop segregation foreign keys & constraints referencing Phase 1 tables
-- -------------------------------------------------------------------------
ALTER TABLE segregation DROP CONSTRAINT IF EXISTS fk_segregation_bank_account_user;
ALTER TABLE segregation DROP CONSTRAINT IF EXISTS fk_segregation_source_statement;
ALTER TABLE segregation DROP CONSTRAINT IF EXISTS fk_segregation_source_extracted_row;
ALTER TABLE segregation DROP CONSTRAINT IF EXISTS chk_segregation_source_type;
ALTER TABLE segregation DROP CONSTRAINT IF EXISTS chk_segregation_type_values;
ALTER TABLE segregation DROP CONSTRAINT IF EXISTS chk_segregation_flow_type;
ALTER TABLE segregation DROP CONSTRAINT IF EXISTS chk_segregation_flow_nature;
ALTER TABLE segregation DROP CONSTRAINT IF EXISTS chk_segregation_flow_consistency;
ALTER TABLE segregation DROP CONSTRAINT IF EXISTS chk_segregation_provenance_requires_user;

-- -------------------------------------------------------------------------
-- STEP 5: Drop Phase 1 tables in reverse dependency order
-- (Must happen before dropping idx_segregation_id_user_unique)
-- -------------------------------------------------------------------------
DROP TABLE IF EXISTS statement_transaction_witnesses;
DROP TABLE IF EXISTS extracted_rows;
DROP TABLE IF EXISTS category_rules;
DROP TABLE IF EXISTS recurring_series;
DROP TABLE IF EXISTS statement_pages;
DROP TABLE IF EXISTS statement_files;
DROP TABLE IF EXISTS import_jobs;
DROP TABLE IF EXISTS bank_layouts;
DROP TABLE IF EXISTS bank_accounts;

-- -------------------------------------------------------------------------
-- STEP 6: Drop segregation indexes and added columns
-- -------------------------------------------------------------------------
DROP INDEX IF EXISTS idx_segregation_id_user_unique;
DROP INDEX IF EXISTS idx_segregation_source_extracted_row_unique;
DROP INDEX IF EXISTS idx_segregation_user_statement;
DROP INDEX IF EXISTS idx_segregation_user_month_flow;

ALTER TABLE segregation
    DROP COLUMN IF EXISTS excluded_from_totals,
    DROP COLUMN IF EXISTS statement_month,
    DROP COLUMN IF EXISTS source_type,
    DROP COLUMN IF EXISTS source_statement_id,
    DROP COLUMN IF EXISTS source_extracted_row_id,
    DROP COLUMN IF EXISTS bank_account_id,
    DROP COLUMN IF EXISTS flow_type,
    DROP COLUMN IF EXISTS flow_nature,
    DROP COLUMN IF EXISTS is_user_edited,
    DROP COLUMN IF EXISTS updated_at;

-- -------------------------------------------------------------------------
-- STEP 6: Remove Migration Record
-- -------------------------------------------------------------------------
DELETE FROM schema_migrations
WHERE filename = '006_bank_statement_ingestion.sql';

COMMIT;
