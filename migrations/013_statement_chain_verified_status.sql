-- =========================================================================
-- STS FINTECH PRIVATE LIMITED
-- Migration 013: Phase 3C Add 'chain_verified' Gate Level to statement_files
-- Target Database: sts_fintech_test first; sts_fintech only upon user backup + approval
-- =========================================================================

BEGIN;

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
                  'statement_files_reconciliation_status_check',
                  'chk_statement_files_reconciliation_status'
              )
              OR pg_get_constraintdef(oid) ~* '\(\(reconciliation_status\)'
          )
    LOOP
        EXECUTE format('ALTER TABLE statement_files DROP CONSTRAINT %I', r.conname);
    END LOOP;
END $$;

ALTER TABLE statement_files
    ADD CONSTRAINT chk_statement_files_reconciliation_status
        CHECK (reconciliation_status IN (
            'verified',
            'chain_verified',
            'mismatch',
            'not_verifiable',
            'unverified'
        ));

COMMIT;
