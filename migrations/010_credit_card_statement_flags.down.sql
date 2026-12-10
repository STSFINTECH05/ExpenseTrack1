-- =========================================================================
-- STS FINTECH PRIVATE LIMITED
-- Migration 010 Rollback: Per-Card Credit Card Statement Upload Flag
-- =========================================================================

BEGIN;

DROP INDEX IF EXISTS idx_cc_statement_flags_user_card;
DROP TABLE IF EXISTS credit_card_statement_flags;

DELETE FROM schema_migrations
WHERE filename = '010_credit_card_statement_flags.sql';

COMMIT;
