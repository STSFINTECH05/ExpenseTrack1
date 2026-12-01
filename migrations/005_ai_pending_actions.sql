-- =========================================================================
-- STS FINTECH PRIVATE LIMITED
-- Migration 005: AI Transaction Assistant - Secure Pending Actions
-- Target Database: PostgreSQL 14+ (Local sts_fintech & Production)
-- =========================================================================

BEGIN;

-- -------------------------------------------------------------------------
-- STEP 1: Verify schema_migrations table exists and record migration
-- -------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS schema_migrations (
    id SERIAL PRIMARY KEY,
    filename VARCHAR(255) UNIQUE NOT NULL,
    applied_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

-- -------------------------------------------------------------------------
-- STEP 2: Create ai_pending_actions Table
-- Ephemeral, single-use, server-validated pending financial action proposals
-- -------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ai_pending_actions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    conversation_id UUID REFERENCES ai_conversations(id) ON DELETE SET NULL,
    action_type VARCHAR(50) NOT NULL,
    record_type VARCHAR(50),
    target_id INTEGER,
    payload JSONB NOT NULL,
    original_record JSONB,
    status VARCHAR(30) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'executing', 'executed', 'cancelled', 'expired')),
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    executed_at TIMESTAMPTZ,
    cancelled_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_ai_pending_actions_user_status
    ON ai_pending_actions(user_id, status);

CREATE INDEX IF NOT EXISTS idx_ai_pending_actions_expires_at
    ON ai_pending_actions(expires_at);

CREATE INDEX IF NOT EXISTS idx_ai_pending_actions_user_expires
    ON ai_pending_actions(user_id, expires_at);

-- -------------------------------------------------------------------------
-- STEP 3: Record Migration
-- -------------------------------------------------------------------------
INSERT INTO schema_migrations (filename)
VALUES ('005_ai_pending_actions.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
