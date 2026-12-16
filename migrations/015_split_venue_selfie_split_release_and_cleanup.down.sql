-- Rollback Migration 015: Venue Selfie Proof, 30%/70% Split-Release & Receipt Cleanup

BEGIN;

ALTER TABLE trip_reward_claims DROP COLUMN IF EXISTS held_points;
ALTER TABLE trip_reward_claims DROP COLUMN IF EXISTS immediate_points;

DROP INDEX IF EXISTS idx_split_expenses_unpurged_images;
ALTER TABLE split_expenses DROP COLUMN IF EXISTS receipt_purged_at;

UPDATE split_expenses
SET verified_source = 'manual'
WHERE verified_source = 'venue_photo';

ALTER TABLE split_expenses DROP CONSTRAINT IF EXISTS chk_split_expenses_verified_source;
ALTER TABLE split_expenses
  ADD CONSTRAINT chk_split_expenses_verified_source
  CHECK (verified_source IN ('receipt_photo', 'upi_sms', 'bank_statement', 'manual'));

DELETE FROM schema_migrations WHERE filename = '015_split_venue_selfie_split_release_and_cleanup.sql';

COMMIT;
