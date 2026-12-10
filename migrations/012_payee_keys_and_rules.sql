-- =========================================================================
-- STS FINTECH PRIVATE LIMITED
-- Migration 012: Phase 4C Payee Display/Keys, VPA Handles & Rule Provenance
-- Target Database: sts_fintech_test first; sts_fintech only upon user backup + approval
-- =========================================================================

BEGIN;

-- -------------------------------------------------------------------------
-- STEP 1: Extend extracted_rows with counterparty_display, counterparty_key,
--         vpa_handle, and applied_rule_id (for safe rule-delete reversion)
-- -------------------------------------------------------------------------
ALTER TABLE extracted_rows
    ADD COLUMN IF NOT EXISTS counterparty_display VARCHAR(160) NULL,
    ADD COLUMN IF NOT EXISTS counterparty_key VARCHAR(160) NULL,
    ADD COLUMN IF NOT EXISTS vpa_handle VARCHAR(160) NULL,
    ADD COLUMN IF NOT EXISTS applied_rule_id UUID NULL REFERENCES category_rules(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_extracted_rows_user_cp_key
    ON extracted_rows(user_id, counterparty_key)
    WHERE counterparty_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_extracted_rows_user_vpa_handle
    ON extracted_rows(user_id, LOWER(vpa_handle))
    WHERE vpa_handle IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_extracted_rows_applied_rule
    ON extracted_rows(user_id, applied_rule_id)
    WHERE applied_rule_id IS NOT NULL;

-- -------------------------------------------------------------------------
-- STEP 2: Extend category_rules for counterparty_key / vpa_handle rules
--         and human-readable display_label for "My rules" UI
-- -------------------------------------------------------------------------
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

ALTER TABLE category_rules
    ADD CONSTRAINT chk_category_rules_pattern_type
        CHECK (pattern_type IN (
            'exact_merchant',
            'token_contains',
            'regex_safe',
            'counterparty_key',
            'vpa_handle'
        )),
    ADD COLUMN IF NOT EXISTS display_label VARCHAR(160) NULL;

COMMIT;
