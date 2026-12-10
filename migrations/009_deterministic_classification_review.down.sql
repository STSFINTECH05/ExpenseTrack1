-- =========================================================================
-- STS FINTECH PRIVATE LIMITED
-- Migration 009 Rollback: Phase 4A Deterministic Classification & Review
-- =========================================================================

BEGIN;

ALTER TABLE statement_files
    DROP COLUMN IF EXISTS classification_summary,
    DROP COLUMN IF EXISTS classified_at;

DROP INDEX IF EXISTS idx_recurring_series_user_acct_kind_merchant;

-- Collapse any multi-account recurring_series collisions safely before restoring 006 index
DELETE FROM recurring_series a
USING recurring_series b
WHERE a.ctid < b.ctid
  AND a.user_id = b.user_id
  AND a.series_kind = b.series_kind
  AND a.normalized_merchant = b.normalized_merchant;

CREATE UNIQUE INDEX IF NOT EXISTS idx_recurring_series_user_kind_merchant
    ON recurring_series(user_id, series_kind, normalized_merchant);

ALTER TABLE recurring_series
    DROP COLUMN IF EXISTS metadata,
    DROP COLUMN IF EXISTS amount_variability,
    DROP COLUMN IF EXISTS review_status;

DROP INDEX IF EXISTS idx_extracted_rows_stmt_needs_review;
DROP INDEX IF EXISTS idx_extracted_rows_user_acct_date;

-- Map any Phase 4A classification_source values back to 006 allowed set before restoring constraint
UPDATE extracted_rows
SET classification_source = 'heuristic'
WHERE classification_source IN (
    'merchant_dictionary',
    'regex_rule',
    'transfer_matcher',
    'refund_matcher',
    'uncategorised'
);

ALTER TABLE extracted_rows
    DROP CONSTRAINT IF EXISTS chk_extracted_rows_classification_source;

ALTER TABLE extracted_rows
    ADD CONSTRAINT chk_extracted_rows_classification_source
        CHECK (
            classification_source IS NULL
            OR classification_source IN (
                'category_rule',
                'merchant_memory',
                'recurring_series',
                'ml_microservice',
                'heuristic',
                'user_edited'
            )
        );

ALTER TABLE extracted_rows
    DROP COLUMN IF EXISTS refund_of_extracted_row_id,
    DROP COLUMN IF EXISTS needs_review,
    DROP COLUMN IF EXISTS classification_reason,
    DROP COLUMN IF EXISTS normalized_counterparty,
    DROP COLUMN IF EXISTS detected_channel;

DELETE FROM schema_migrations
WHERE filename = '009_deterministic_classification_review.sql';

COMMIT;
