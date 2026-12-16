-- Rollback Migration 014: Split & Collect Invites, Receipt Proof & Trip Rewards

BEGIN;

DROP TABLE IF EXISTS trip_reward_claims;
DROP TABLE IF EXISTS trip_reward_wallet;

DROP INDEX IF EXISTS idx_split_expenses_receipt_hash;
ALTER TABLE split_expenses DROP CONSTRAINT IF EXISTS chk_split_expenses_verified_source;
ALTER TABLE split_expenses DROP COLUMN IF EXISTS merchant_name;
ALTER TABLE split_expenses DROP COLUMN IF EXISTS verified_source;
ALTER TABLE split_expenses DROP COLUMN IF EXISTS receipt_hash;
ALTER TABLE split_expenses DROP COLUMN IF EXISTS receipt_image_url;

DROP INDEX IF EXISTS idx_split_group_members_phone;
DROP INDEX IF EXISTS idx_split_group_members_confirm_token;
ALTER TABLE split_group_members DROP COLUMN IF EXISTS confirmed_at;
ALTER TABLE split_group_members DROP COLUMN IF EXISTS confirmed;
ALTER TABLE split_group_members DROP COLUMN IF EXISTS confirm_token;
ALTER TABLE split_group_members DROP COLUMN IF EXISTS phone;

ALTER TABLE split_groups DROP COLUMN IF EXISTS trip_end_date;
ALTER TABLE split_groups DROP COLUMN IF EXISTS trip_start_date;

DELETE FROM schema_migrations WHERE filename = '014_split_invites_receipts_and_trip_rewards.sql';

COMMIT;
