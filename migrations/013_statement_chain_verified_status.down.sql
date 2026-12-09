-- =========================================================================
-- STS FINTECH PRIVATE LIMITED
-- Migration 013 Rollback: Remove 'chain_verified' from statement_files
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

UPDATE statement_files
SET reconciliation_status = 'not_verifiable',
    updated_at = NOW()
WHERE reconciliation_status = 'chain_verified';

ALTER TABLE statement_files
    ADD CONSTRAINT chk_statement_files_reconciliation_status
        CHECK (reconciliation_status IN (
            'verified',
            'mismatch',
            'not_verifiable',
            'unverified'
        ));

DELETE FROM schema_migrations
WHERE filename = '013_statement_chain_verified_status.sql';

COMMIT;
