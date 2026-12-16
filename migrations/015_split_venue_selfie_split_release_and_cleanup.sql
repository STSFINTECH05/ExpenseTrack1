-- =========================================================================
-- STS FINTECH PRIVATE LIMITED
-- Migration 015: Venue Selfie Proof, 30%/70% Split-Release Hold,
--                and 30-Day Post-Settlement Receipt Image Cleanup
-- =========================================================================

BEGIN;

-- 1. Allow 'venue_photo' alongside 'receipt_photo', 'upi_sms', 'bank_statement', 'manual'
ALTER TABLE split_expenses DROP CONSTRAINT IF EXISTS chk_split_expenses_verified_source;
ALTER TABLE split_expenses
  ADD CONSTRAINT chk_split_expenses_verified_source
  CHECK (verified_source IN ('receipt_photo', 'venue_photo', 'upi_sms', 'bank_statement', 'manual'));

-- 2. Track when raw receipt/venue image URLs were purged (30 days post-settlement) while preserving receipt_hash
ALTER TABLE split_expenses ADD COLUMN IF NOT EXISTS receipt_purged_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_split_expenses_unpurged_images
  ON split_expenses(group_id)
  WHERE receipt_image_url IS NOT NULL AND receipt_purged_at IS NULL;

-- 3. Track immediate (30% Free/Silver, 100% Gold/Elite) vs 7-day held (70% Free/Silver) trip reward points
ALTER TABLE trip_reward_claims ADD COLUMN IF NOT EXISTS immediate_points INTEGER NOT NULL DEFAULT 0 CHECK (immediate_points >= 0);
ALTER TABLE trip_reward_claims ADD COLUMN IF NOT EXISTS held_points INTEGER NOT NULL DEFAULT 0 CHECK (held_points >= 0);

UPDATE trip_reward_claims
SET held_points = points_awarded
WHERE status = 'pending' AND immediate_points = 0 AND held_points = 0;

UPDATE trip_reward_claims
SET immediate_points = points_awarded
WHERE status = 'released' AND immediate_points = 0 AND held_points = 0;

INSERT INTO schema_migrations (filename)
VALUES ('015_split_venue_selfie_split_release_and_cleanup.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
