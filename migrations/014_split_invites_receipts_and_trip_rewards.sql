-- =========================================================================
-- STS FINTECH PRIVATE LIMITED
-- Migration 014: Split & Collect Invites, Co-Organizer Overlap, Receipt Proof,
--                and Anti-Spam Trip Reward Pool (Caps + 7-Day Pending Hold)
-- =========================================================================

BEGIN;

-- 1. Trip start/end dates on split_groups for ±2 day overlap & 7-day release hold
ALTER TABLE split_groups ADD COLUMN IF NOT EXISTS trip_start_date DATE;
ALTER TABLE split_groups ADD COLUMN IF NOT EXISTS trip_end_date DATE;

-- 2. Member phone, invite confirm_token, confirmation timestamps, and co_organizer role
ALTER TABLE split_group_members ADD COLUMN IF NOT EXISTS phone VARCHAR(30);
ALTER TABLE split_group_members ADD COLUMN IF NOT EXISTS confirm_token VARCHAR(128);
ALTER TABLE split_group_members ADD COLUMN IF NOT EXISTS confirmed BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE split_group_members ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ;

ALTER TABLE split_group_members DROP CONSTRAINT IF EXISTS chk_split_group_members_role;
ALTER TABLE split_group_members
  ADD CONSTRAINT chk_split_group_members_role
  CHECK (role IN ('owner', 'co_organizer', 'member', 'admin'));

UPDATE split_group_members
SET confirmed = TRUE,
    confirmed_at = COALESCE(confirmed_at, created_at)
WHERE role IN ('owner', 'co_organizer') OR is_self = TRUE;

CREATE UNIQUE INDEX IF NOT EXISTS idx_split_group_members_confirm_token
  ON split_group_members(confirm_token)
  WHERE confirm_token IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_split_group_members_phone
  ON split_group_members(phone)
  WHERE phone IS NOT NULL;

-- 3. Receipt photo proof, SHA-256 hash deduplication & verified source on split_expenses
ALTER TABLE split_expenses ADD COLUMN IF NOT EXISTS receipt_image_url TEXT;
ALTER TABLE split_expenses ADD COLUMN IF NOT EXISTS receipt_hash VARCHAR(64);
ALTER TABLE split_expenses ADD COLUMN IF NOT EXISTS verified_source VARCHAR(30) NOT NULL DEFAULT 'manual';
ALTER TABLE split_expenses ADD COLUMN IF NOT EXISTS merchant_name VARCHAR(255);

ALTER TABLE split_expenses DROP CONSTRAINT IF EXISTS chk_split_expenses_verified_source;
ALTER TABLE split_expenses
  ADD CONSTRAINT chk_split_expenses_verified_source
  CHECK (verified_source IN ('receipt_photo', 'upi_sms', 'bank_statement', 'manual'));

CREATE INDEX IF NOT EXISTS idx_split_expenses_receipt_hash
  ON split_expenses(receipt_hash)
  WHERE receipt_hash IS NOT NULL;

-- 4. Trip Reward Wallet (Pending 7-day settlement hold vs Available redeemable points)
CREATE TABLE IF NOT EXISTS trip_reward_wallet (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  pending_points INTEGER NOT NULL DEFAULT 0 CHECK (pending_points >= 0),
  available_points INTEGER NOT NULL DEFAULT 0 CHECK (available_points >= 0),
  total_claimed_points INTEGER NOT NULL DEFAULT 0 CHECK (total_claimed_points >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 5. Trip Reward Claims Ledger (tracks monthly cap usage and 7-day release schedule)
CREATE TABLE IF NOT EXISTS trip_reward_claims (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  group_id INTEGER NOT NULL REFERENCES split_groups(id) ON DELETE CASCADE,
  claim_month CHAR(7) NOT NULL,
  verified_spend NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
  points_awarded INTEGER NOT NULL DEFAULT 0 CHECK (points_awarded >= 0),
  plan_tier VARCHAR(30) NOT NULL DEFAULT 'free',
  status VARCHAR(30) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'released')),
  trip_end_date DATE,
  release_at TIMESTAMPTZ NOT NULL,
  released_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_trip_reward_claims_user_month
  ON trip_reward_claims(user_id, claim_month);

CREATE INDEX IF NOT EXISTS idx_trip_reward_claims_user_status
  ON trip_reward_claims(user_id, status);

CREATE INDEX IF NOT EXISTS idx_trip_reward_claims_group_id
  ON trip_reward_claims(group_id);

INSERT INTO schema_migrations (filename)
VALUES ('014_split_invites_receipts_and_trip_rewards.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
