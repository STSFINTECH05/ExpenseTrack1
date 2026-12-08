-- =========================================================================
-- STS FINTECH PRIVATE LIMITED
-- Migration 012 Rollback: Phase 4C Payee Display/Keys, VPA Handles & Rule Provenance
-- =========================================================================

BEGIN;

DROP INDEX IF EXISTS idx_extracted_rows_applied_rule;
DROP INDEX IF EXISTS idx_extracted_rows_user_vpa_handle;
DROP INDEX IF EXISTS idx_extracted_rows_user_cp_key;

ALTER TABLE extracted_rows
    DROP COLUMN IF EXISTS applied_rule_id,
    DROP COLUMN IF EXISTS vpa_handle,
    DROP COLUMN IF EXISTS counterparty_key,
    DROP COLUMN IF EXISTS counterparty_display;

DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT conname
        FROM pg_constraint
        WHERE conrelid = 'category_rules'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) ~* 'pattern_type'
    LOOP
        EXECUTE format('ALTER TABLE category_rules DROP CONSTRAINT %I', r.conname);
    END LOOP;
END $$;

DELETE FROM category_rules a
USING category_rules b
WHERE a.ctid < b.ctid
  AND a.user_id = b.user_id
  AND LOWER(a.pattern_value) = LOWER(b.pattern_value)
  AND a.direction = b.direction
  AND (
      a.pattern_type IN ('counterparty_key', 'vpa_handle')
      OR b.pattern_type IN ('counterparty_key', 'vpa_handle')
  );

UPDATE category_rules
SET pattern_type = 'exact_merchant'
WHERE pattern_type IN ('counterparty_key', 'vpa_handle');

ALTER TABLE category_rules
    ADD CONSTRAINT chk_category_rules_pattern_type
        CHECK (pattern_type IN ('exact_merchant', 'token_contains', 'regex_safe')),
    DROP COLUMN IF EXISTS display_label;

DELETE FROM schema_migrations
WHERE filename = '012_payee_keys_and_rules.sql';

COMMIT;
