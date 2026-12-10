-- =========================================================================
-- STS FINTECH PRIVATE LIMITED
-- Migration 010: Per-Card Credit Card Statement Upload Flag for CC Bill Treatment
-- Target Database: sts_fintech_test first; sts_fintech only upon user backup + approval
-- =========================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS credit_card_statement_flags (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    card_key VARCHAR(80) NOT NULL,
    card_label VARCHAR(160) NOT NULL,
    statements_uploaded BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_cc_statement_flags_user_card
    ON credit_card_statement_flags(user_id, card_key);

COMMIT;
