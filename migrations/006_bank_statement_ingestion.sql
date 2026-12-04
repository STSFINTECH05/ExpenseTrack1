-- =========================================================================
-- STS FINTECH PRIVATE LIMITED
-- Migration 006: Bank Statement Ingestion, Bank Accounts, Flow Types & Provenance
-- Target Database: PostgreSQL 14+ (sts_fintech_test, sts_fintech, Production)
-- =========================================================================

BEGIN;

-- -------------------------------------------------------------------------
-- STEP 1: Ensure schema_migrations exists
-- -------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS schema_migrations (
    id SERIAL PRIMARY KEY,
    filename VARCHAR(255) UNIQUE NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- -------------------------------------------------------------------------
-- STEP 2: Create bank_accounts (bank name + last 4 digits only)
-- -------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS bank_accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    bank_name VARCHAR(120) NOT NULL,
    account_last4 CHAR(4) NULL CHECK (account_last4 IS NULL OR account_last4 ~ '^[0-9]{4}$'),
    account_label VARCHAR(120) NULL,
    account_type VARCHAR(32) NOT NULL DEFAULT 'savings'
        CHECK (account_type IN ('savings', 'current', 'credit_card', 'wallet', 'other')),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_bank_accounts_id_user
    ON bank_accounts(id, user_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_bank_accounts_user_bank_last4
    ON bank_accounts(user_id, LOWER(BTRIM(bank_name)), COALESCE(account_last4, ''));

CREATE INDEX IF NOT EXISTS idx_bank_accounts_user_active
    ON bank_accounts(user_id, is_active);

-- -------------------------------------------------------------------------
-- STEP 3: Create bank_layouts (built-in + user-learned parser templates)
-- -------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS bank_layouts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id INTEGER NULL REFERENCES users(id) ON DELETE CASCADE,
    bank_code VARCHAR(64) NOT NULL,
    bank_name VARCHAR(120) NOT NULL,
    file_format VARCHAR(16) NOT NULL
        CHECK (file_format IN ('csv', 'xlsx', 'xls', 'pdf_text', 'pdf_ocr', 'image')),
    header_signature_hash CHAR(64) NOT NULL,
    column_mapping JSONB NOT NULL,
    date_format VARCHAR(32) NOT NULL DEFAULT 'DD/MM/YYYY',
    decimal_separator CHAR(1) NOT NULL DEFAULT '.',
    confidence_score NUMERIC(4, 3) NOT NULL DEFAULT 1.000,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_bank_layouts_scope_sig
    ON bank_layouts(COALESCE(user_id, 0), file_format, header_signature_hash);

-- -------------------------------------------------------------------------
-- STEP 4: Create import_jobs (batch tracking by total pages & size)
-- -------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS import_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    status VARCHAR(32) NOT NULL DEFAULT 'queued'
        CHECK (status IN (
            'queued', 'processing', 'awaiting_password',
            'ready_for_review', 'partial_ready', 'confirmed', 'failed', 'cancelled'
        )),
    total_statements INTEGER NOT NULL CHECK (total_statements >= 1),
    total_pages INTEGER NOT NULL CHECK (total_pages BETWEEN 1 AND 120),
    total_bytes BIGINT NOT NULL CHECK (total_bytes > 0 AND total_bytes <= 262144000),
    processed_statements INTEGER NOT NULL DEFAULT 0,
    failed_statements INTEGER NOT NULL DEFAULT 0,
    error_summary TEXT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    started_at TIMESTAMPTZ NULL,
    completed_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_import_jobs_user_created
    ON import_jobs(user_id, created_at DESC);

-- -------------------------------------------------------------------------
-- STEP 5: Create statement_files and statement_pages (photo grouping)
-- -------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS statement_files (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    import_job_id UUID NOT NULL REFERENCES import_jobs(id) ON DELETE CASCADE,
    bank_account_id UUID NULL,
    layout_id UUID NULL REFERENCES bank_layouts(id) ON DELETE SET NULL,
    original_filename VARCHAR(255) NOT NULL,
    file_format VARCHAR(20) NOT NULL
        CHECK (file_format IN ('pdf', 'csv', 'xlsx', 'xls', 'photo_group', 'jpg', 'png', 'heic')),
    mime_type VARCHAR(100) NOT NULL,
    file_size_bytes BIGINT NOT NULL CHECK (file_size_bytes > 0 AND file_size_bytes <= 262144000),
    page_count INTEGER NOT NULL DEFAULT 1 CHECK (page_count BETWEEN 1 AND 120),
    file_sha256 CHAR(64) NOT NULL,
    is_password_protected BOOLEAN NOT NULL DEFAULT FALSE,
    extraction_method VARCHAR(24) NULL
        CHECK (extraction_method IN ('csv_parser', 'excel_parser', 'pdf_text', 'pdf_ocr', 'image_ocr')),
    bank_name VARCHAR(120) NULL,
    account_last4 CHAR(4) NULL CHECK (account_last4 IS NULL OR account_last4 ~ '^[0-9]{4}$'),
    period_start DATE NULL,
    period_end DATE NULL,
    statement_months TEXT[] NOT NULL DEFAULT '{}',
    opening_balance NUMERIC(12, 2) NULL,
    closing_balance NUMERIC(12, 2) NULL,
    total_credits NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    total_debits NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    reconciliation_status VARCHAR(24) NOT NULL DEFAULT 'unverified'
        CHECK (reconciliation_status IN ('verified', 'mismatch', 'unverified')),
    reconciliation_delta NUMERIC(12, 2) NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'queued'
        CHECK (status IN (
            'queued', 'processing', 'needs_password',
            'ready_for_review', 'partially_confirmed', 'confirmed', 'failed'
        )),
    error_code VARCHAR(64) NULL,
    error_message VARCHAR(255) NULL,
    row_count_extracted INTEGER NOT NULL DEFAULT 0,
    row_count_confirmed INTEGER NOT NULL DEFAULT 0,
    confirmed_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_statement_files_bank_account_user
        FOREIGN KEY (bank_account_id, user_id) REFERENCES bank_accounts(id, user_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_statement_files_id_user
    ON statement_files(id, user_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_statement_files_user_sha256
    ON statement_files(user_id, file_sha256);

CREATE INDEX IF NOT EXISTS idx_statement_files_user_account
    ON statement_files(user_id, bank_account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS statement_pages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    statement_file_id UUID NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    page_number INTEGER NOT NULL CHECK (page_number >= 1),
    original_filename VARCHAR(255) NOT NULL,
    file_format VARCHAR(16) NOT NULL CHECK (file_format IN ('pdf', 'csv', 'xlsx', 'xls', 'jpg', 'png', 'heic')),
    mime_type VARCHAR(100) NOT NULL,
    file_size_bytes INTEGER NOT NULL CHECK (file_size_bytes > 0 AND file_size_bytes <= 26214400),
    file_sha256 CHAR(64) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_statement_pages_stmt_user
        FOREIGN KEY (statement_file_id, user_id) REFERENCES statement_files(id, user_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_statement_pages_stmt_page_num
    ON statement_pages(statement_file_id, page_number);

-- -------------------------------------------------------------------------
-- STEP 6: Create recurring_series and category_rules
-- -------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS recurring_series (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    bank_account_id UUID NULL,
    series_kind VARCHAR(20) NOT NULL CHECK (series_kind IN ('fixed_income', 'fixed_expense')),
    normalized_merchant VARCHAR(160) NOT NULL,
    display_name VARCHAR(160) NOT NULL,
    category VARCHAR(100) NOT NULL DEFAULT 'General',
    expected_amount NUMERIC(12, 2) NOT NULL CHECK (expected_amount >= 0),
    amount_tolerance_pct NUMERIC(5, 2) NOT NULL DEFAULT 5.00,
    cadence VARCHAR(24) NOT NULL DEFAULT 'monthly'
        CHECK (cadence IN ('weekly', 'biweekly', 'monthly', 'quarterly', 'yearly')),
    expected_day_of_month SMALLINT NULL CHECK (expected_day_of_month BETWEEN 1 AND 31),
    occurrence_count INTEGER NOT NULL DEFAULT 1,
    months_seen TEXT[] NOT NULL DEFAULT '{}',
    confidence_score NUMERIC(4, 3) NOT NULL DEFAULT 0.000,
    detection_source VARCHAR(32) NOT NULL DEFAULT 'statement_analyzer',
    is_user_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    last_seen_date DATE NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_recurring_series_bank_account_user
        FOREIGN KEY (bank_account_id, user_id) REFERENCES bank_accounts(id, user_id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_recurring_series_user_kind_merchant
    ON recurring_series(user_id, series_kind, normalized_merchant);

CREATE TABLE IF NOT EXISTS category_rules (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    pattern_type VARCHAR(24) NOT NULL CHECK (pattern_type IN ('exact_merchant', 'token_contains', 'regex_safe')),
    pattern_value VARCHAR(200) NOT NULL,
    direction VARCHAR(10) NOT NULL DEFAULT 'both' CHECK (direction IN ('credit', 'debit', 'both')),
    assigned_category VARCHAR(100) NOT NULL,
    assigned_type VARCHAR(30) NULL
        CHECK (assigned_type IN (
            'fixed_income', 'additional_income', 'fixed_expense', 'additional_expense',
            'bill', 'self_transfer', 'refund', 'investment', 'cc_bill_payment'
        )),
    hit_count INTEGER NOT NULL DEFAULT 1,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_category_rules_user_pattern
    ON category_rules(user_id, pattern_type, LOWER(pattern_value), direction);

-- -------------------------------------------------------------------------
-- STEP 7: Extend segregation with flow_type, flow_nature, generated
--         statement_month, excluded_from_totals & provenance columns
-- -------------------------------------------------------------------------
ALTER TABLE segregation
    ADD COLUMN IF NOT EXISTS source_type VARCHAR(30) NOT NULL DEFAULT 'manual',
    ADD COLUMN IF NOT EXISTS source_statement_id UUID NULL,
    ADD COLUMN IF NOT EXISTS source_extracted_row_id UUID NULL,
    ADD COLUMN IF NOT EXISTS bank_account_id UUID NULL,
    ADD COLUMN IF NOT EXISTS flow_type VARCHAR(30) NOT NULL DEFAULT 'expense',
    ADD COLUMN IF NOT EXISTS flow_nature VARCHAR(20) NOT NULL DEFAULT 'additional',
    ADD COLUMN IF NOT EXISTS is_user_edited BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'segregation' AND column_name = 'statement_month'
    ) THEN
        ALTER TABLE segregation
            ADD COLUMN statement_month CHAR(7) GENERATED ALWAYS AS (
                CASE
                    WHEN date IS NOT NULL
                    THEN LPAD(EXTRACT(YEAR FROM date)::int::text, 4, '0') || '-' || LPAD(EXTRACT(MONTH FROM date)::int::text, 2, '0')
                    ELSE NULL
                END
            ) STORED;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'segregation' AND column_name = 'excluded_from_totals'
    ) THEN
        ALTER TABLE segregation
            ADD COLUMN excluded_from_totals BOOLEAN GENERATED ALWAYS AS (
                flow_type IN ('self_transfer', 'refund', 'investment', 'cc_bill_payment')
            ) STORED;
    END IF;
END $$;

-- Backfill flow_type & flow_nature for all pre-existing segregation rows
UPDATE segregation
SET
    flow_type = CASE type
        WHEN 'fixed_income' THEN 'income'
        WHEN 'additional_income' THEN 'income'
        WHEN 'fixed_expense' THEN 'expense'
        WHEN 'additional_expense' THEN 'expense'
        WHEN 'bill' THEN 'bill'
        WHEN 'self_transfer' THEN 'self_transfer'
        WHEN 'refund' THEN 'refund'
        WHEN 'investment' THEN 'investment'
        WHEN 'cc_bill_payment' THEN 'cc_bill_payment'
        ELSE 'expense'
    END,
    flow_nature = CASE type
        WHEN 'fixed_income' THEN 'fixed'
        WHEN 'fixed_expense' THEN 'fixed'
        WHEN 'bill' THEN 'fixed'
        WHEN 'self_transfer' THEN 'neutral'
        WHEN 'refund' THEN 'neutral'
        WHEN 'investment' THEN 'neutral'
        WHEN 'cc_bill_payment' THEN 'neutral'
        ELSE 'additional'
    END;

-- Add CHECK constraints on segregation
ALTER TABLE segregation DROP CONSTRAINT IF EXISTS chk_segregation_source_type;
ALTER TABLE segregation ADD CONSTRAINT chk_segregation_source_type
    CHECK (source_type IN ('manual', 'sms_parser', 'ai_assistant', 'bank_statement'));

ALTER TABLE segregation DROP CONSTRAINT IF EXISTS chk_segregation_type_values;
ALTER TABLE segregation ADD CONSTRAINT chk_segregation_type_values
    CHECK (type IN (
        'fixed_income', 'additional_income', 'fixed_expense', 'additional_expense',
        'bill', 'self_transfer', 'refund', 'investment', 'cc_bill_payment'
    ));

ALTER TABLE segregation DROP CONSTRAINT IF EXISTS chk_segregation_flow_type;
ALTER TABLE segregation ADD CONSTRAINT chk_segregation_flow_type
    CHECK (flow_type IN ('income', 'expense', 'bill', 'self_transfer', 'refund', 'investment', 'cc_bill_payment'));

ALTER TABLE segregation DROP CONSTRAINT IF EXISTS chk_segregation_flow_nature;
ALTER TABLE segregation ADD CONSTRAINT chk_segregation_flow_nature
    CHECK (flow_nature IN ('fixed', 'additional', 'neutral'));

ALTER TABLE segregation DROP CONSTRAINT IF EXISTS chk_segregation_flow_consistency;
ALTER TABLE segregation ADD CONSTRAINT chk_segregation_flow_consistency
    CHECK (
        (flow_type IN ('self_transfer', 'refund', 'investment', 'cc_bill_payment') AND type = flow_type AND flow_nature = 'neutral')
        OR (flow_type = 'income' AND type IN ('fixed_income', 'additional_income') AND flow_nature IN ('fixed', 'additional'))
        OR (flow_type = 'expense' AND type IN ('fixed_expense', 'additional_expense') AND flow_nature IN ('fixed', 'additional'))
        OR (flow_type = 'bill' AND type = 'bill' AND flow_nature IN ('fixed', 'additional'))
    );

ALTER TABLE segregation DROP CONSTRAINT IF EXISTS chk_segregation_provenance_requires_user;
ALTER TABLE segregation ADD CONSTRAINT chk_segregation_provenance_requires_user
    CHECK (
        (source_statement_id IS NULL AND source_extracted_row_id IS NULL AND bank_account_id IS NULL)
        OR user_id IS NOT NULL
    );

CREATE UNIQUE INDEX IF NOT EXISTS idx_segregation_id_user_unique
    ON segregation(id, user_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_segregation_source_extracted_row_unique
    ON segregation(source_extracted_row_id)
    WHERE source_extracted_row_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_segregation_user_statement
    ON segregation(user_id, source_statement_id)
    WHERE source_statement_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_segregation_user_month_flow
    ON segregation(user_id, statement_month, flow_type)
    WHERE excluded_from_totals = FALSE;

-- Trigger to keep type, flow_type, and flow_nature synchronized for legacy and new writers
CREATE OR REPLACE FUNCTION fn_segregation_sync_flow()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.type IN ('self_transfer', 'refund', 'investment', 'cc_bill_payment') THEN
            NEW.flow_type := NEW.type;
            NEW.flow_nature := 'neutral';
        ELSIF NEW.flow_type IN ('self_transfer', 'refund', 'investment', 'cc_bill_payment') THEN
            NEW.type := NEW.flow_type;
            NEW.flow_nature := 'neutral';
        ELSE
            IF NEW.type = 'fixed_income' THEN
                NEW.flow_type := 'income';
                NEW.flow_nature := 'fixed';
            ELSIF NEW.type = 'additional_income' THEN
                NEW.flow_type := 'income';
                NEW.flow_nature := 'additional';
            ELSIF NEW.type = 'fixed_expense' THEN
                NEW.flow_type := 'expense';
                NEW.flow_nature := 'fixed';
            ELSIF NEW.type = 'additional_expense' THEN
                NEW.flow_type := 'expense';
                NEW.flow_nature := 'additional';
            ELSIF NEW.type = 'bill' THEN
                NEW.flow_type := 'bill';
                IF NEW.flow_nature = 'neutral' OR NEW.flow_nature IS NULL THEN
                    NEW.flow_nature := 'fixed';
                END IF;
            END IF;
        END IF;
        NEW.updated_at := CURRENT_TIMESTAMP;
        RETURN NEW;
    END IF;

    -- UPDATE path
    IF NEW.flow_type IS DISTINCT FROM OLD.flow_type THEN
        IF NEW.flow_type IN ('self_transfer', 'refund', 'investment', 'cc_bill_payment') THEN
            NEW.type := NEW.flow_type;
            NEW.flow_nature := 'neutral';
        ELSIF NEW.flow_type = 'bill' THEN
            NEW.type := 'bill';
            IF NEW.flow_nature = 'neutral' THEN
                NEW.flow_nature := 'fixed';
            END IF;
        ELSIF NEW.flow_type = 'income' THEN
            IF NEW.flow_nature = 'neutral' THEN
                NEW.flow_nature := 'additional';
            END IF;
            NEW.type := CASE WHEN NEW.flow_nature = 'fixed' THEN 'fixed_income' ELSE 'additional_income' END;
        ELSIF NEW.flow_type = 'expense' THEN
            IF NEW.flow_nature = 'neutral' THEN
                NEW.flow_nature := 'additional';
            END IF;
            NEW.type := CASE WHEN NEW.flow_nature = 'fixed' THEN 'fixed_expense' ELSE 'additional_expense' END;
        END IF;
    ELSIF NEW.type IS DISTINCT FROM OLD.type THEN
        IF NEW.type IN ('self_transfer', 'refund', 'investment', 'cc_bill_payment') THEN
            NEW.flow_type := NEW.type;
            NEW.flow_nature := 'neutral';
        ELSIF NEW.type = 'fixed_income' THEN
            NEW.flow_type := 'income';
            NEW.flow_nature := 'fixed';
        ELSIF NEW.type = 'additional_income' THEN
            NEW.flow_type := 'income';
            NEW.flow_nature := 'additional';
        ELSIF NEW.type = 'fixed_expense' THEN
            NEW.flow_type := 'expense';
            NEW.flow_nature := 'fixed';
        ELSIF NEW.type = 'additional_expense' THEN
            NEW.flow_type := 'expense';
            NEW.flow_nature := 'additional';
        ELSIF NEW.type = 'bill' THEN
            NEW.flow_type := 'bill';
            NEW.flow_nature := 'fixed';
        END IF;
    ELSIF NEW.flow_nature IS DISTINCT FROM OLD.flow_nature THEN
        IF NEW.flow_type = 'income' AND NEW.flow_nature IN ('fixed', 'additional') THEN
            NEW.type := CASE WHEN NEW.flow_nature = 'fixed' THEN 'fixed_income' ELSE 'additional_income' END;
        ELSIF NEW.flow_type = 'expense' AND NEW.flow_nature IN ('fixed', 'additional') THEN
            NEW.type := CASE WHEN NEW.flow_nature = 'fixed' THEN 'fixed_expense' ELSE 'additional_expense' END;
        END IF;
    END IF;

    NEW.updated_at := CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_segregation_sync_flow ON segregation;
CREATE TRIGGER trg_segregation_sync_flow
    BEFORE INSERT OR UPDATE ON segregation
    FOR EACH ROW
    EXECUTE FUNCTION fn_segregation_sync_flow();

-- -------------------------------------------------------------------------
-- STEP 8: Create extracted_rows & statement_transaction_witnesses
-- -------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS extracted_rows (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    statement_file_id UUID NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    bank_account_id UUID NULL,
    row_index INTEGER NOT NULL CHECK (row_index >= 0),
    txn_date DATE NOT NULL,
    statement_month CHAR(7) GENERATED ALWAYS AS (
        LPAD(EXTRACT(YEAR FROM txn_date)::int::text, 4, '0') || '-' || LPAD(EXTRACT(MONTH FROM txn_date)::int::text, 2, '0')
    ) STORED,
    direction VARCHAR(10) NOT NULL CHECK (direction IN ('credit', 'debit')),
    amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
    amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
    balance_after NUMERIC(12, 2) NULL,
    balance_after_paise BIGINT NULL,
    raw_description TEXT NOT NULL,
    clean_merchant VARCHAR(255) NOT NULL,
    bank_reference VARCHAR(120) NULL,
    suggested_type VARCHAR(30) NOT NULL
        CHECK (suggested_type IN (
            'fixed_income', 'additional_income', 'fixed_expense', 'additional_expense',
            'bill', 'self_transfer', 'refund', 'investment', 'cc_bill_payment'
        )),
    suggested_flow_type VARCHAR(30) NOT NULL DEFAULT 'expense'
        CHECK (suggested_flow_type IN ('income', 'expense', 'bill', 'self_transfer', 'refund', 'investment', 'cc_bill_payment')),
    suggested_flow_nature VARCHAR(20) NOT NULL DEFAULT 'additional'
        CHECK (suggested_flow_nature IN ('fixed', 'additional', 'neutral')),
    suggested_category VARCHAR(100) NOT NULL DEFAULT 'General',
    classification_source VARCHAR(32) NOT NULL DEFAULT 'heuristic'
        CHECK (classification_source IN (
            'category_rule', 'merchant_memory', 'recurring_series',
            'ml_microservice', 'heuristic', 'user_edited'
        )),
    classification_confidence NUMERIC(4, 3) NULL,
    recurring_series_id UUID NULL REFERENCES recurring_series(id) ON DELETE SET NULL,
    row_fingerprint CHAR(64) NOT NULL,
    duplicate_status VARCHAR(32) NOT NULL DEFAULT 'unique'
        CHECK (duplicate_status IN ('unique', 'exact_statement_duplicate', 'potential_manual_duplicate')),
    duplicate_of_segregation_id INTEGER NULL REFERENCES segregation(id) ON DELETE SET NULL,
    is_included BOOLEAN NOT NULL DEFAULT TRUE,
    is_user_edited BOOLEAN NOT NULL DEFAULT FALSE,
    posted_segregation_id INTEGER NULL REFERENCES segregation(id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED,
    posted_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_extracted_rows_stmt_user
        FOREIGN KEY (statement_file_id, user_id) REFERENCES statement_files(id, user_id) ON DELETE CASCADE,
    CONSTRAINT fk_extracted_rows_bank_account_user
        FOREIGN KEY (bank_account_id, user_id) REFERENCES bank_accounts(id, user_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_extracted_rows_id_user
    ON extracted_rows(id, user_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_extracted_rows_stmt_idx
    ON extracted_rows(statement_file_id, row_index);

CREATE UNIQUE INDEX IF NOT EXISTS idx_extracted_rows_posted_segregation_unique
    ON extracted_rows(posted_segregation_id)
    WHERE posted_segregation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_extracted_rows_user_fingerprint
    ON extracted_rows(user_id, row_fingerprint);

CREATE INDEX IF NOT EXISTS idx_extracted_rows_user_account_month
    ON extracted_rows(user_id, bank_account_id, statement_month);

CREATE TABLE IF NOT EXISTS statement_transaction_witnesses (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    statement_file_id UUID NOT NULL,
    extracted_row_id UUID NOT NULL,
    segregation_id INTEGER NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_witness_stmt_user
        FOREIGN KEY (statement_file_id, user_id) REFERENCES statement_files(id, user_id) ON DELETE CASCADE,
    CONSTRAINT fk_witness_extracted_row_user
        FOREIGN KEY (extracted_row_id, user_id) REFERENCES extracted_rows(id, user_id) ON DELETE CASCADE,
    CONSTRAINT fk_witness_segregation_user
        FOREIGN KEY (segregation_id, user_id) REFERENCES segregation(id, user_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_witness_extracted_row_unique
    ON statement_transaction_witnesses(extracted_row_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_witness_stmt_seg_unique
    ON statement_transaction_witnesses(statement_file_id, segregation_id);

-- -------------------------------------------------------------------------
-- STEP 9: Add segregation FKs & Deferred Two-Way Link Integrity Triggers
-- -------------------------------------------------------------------------
ALTER TABLE segregation DROP CONSTRAINT IF EXISTS fk_segregation_bank_account_user;
ALTER TABLE segregation ADD CONSTRAINT fk_segregation_bank_account_user
    FOREIGN KEY (bank_account_id, user_id) REFERENCES bank_accounts(id, user_id) ON DELETE RESTRICT;

ALTER TABLE segregation DROP CONSTRAINT IF EXISTS fk_segregation_source_statement;
ALTER TABLE segregation ADD CONSTRAINT fk_segregation_source_statement
    FOREIGN KEY (source_statement_id) REFERENCES statement_files(id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE segregation DROP CONSTRAINT IF EXISTS fk_segregation_source_extracted_row;
ALTER TABLE segregation ADD CONSTRAINT fk_segregation_source_extracted_row
    FOREIGN KEY (source_extracted_row_id) REFERENCES extracted_rows(id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED;

CREATE OR REPLACE FUNCTION fn_verify_segregation_extracted_link()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.source_extracted_row_id IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1
            FROM extracted_rows er
            WHERE er.id = NEW.source_extracted_row_id
              AND er.posted_segregation_id = NEW.id
              AND er.user_id = NEW.user_id
              AND (NEW.source_statement_id IS NULL OR er.statement_file_id = NEW.source_statement_id)
        ) THEN
            RAISE EXCEPTION 'Two-way link integrity violation on segregation(id=%): source_extracted_row_id=% must point symmetrically to an extracted_rows row with matching posted_segregation_id, user_id, and statement_file_id.',
                NEW.id, NEW.source_extracted_row_id
                USING ERRCODE = '23514';
        END IF;
    END IF;

    IF (TG_OP = 'DELETE' AND OLD.source_extracted_row_id IS NOT NULL)
       OR (TG_OP = 'UPDATE' AND OLD.source_extracted_row_id IS NOT NULL AND (
            NEW.source_extracted_row_id IS DISTINCT FROM OLD.source_extracted_row_id
            OR NEW.id IS DISTINCT FROM OLD.id
            OR NEW.user_id IS DISTINCT FROM OLD.user_id
       )) THEN
        IF EXISTS (
            SELECT 1
            FROM extracted_rows er
            WHERE er.id = OLD.source_extracted_row_id
              AND er.posted_segregation_id = OLD.id
        ) THEN
            RAISE EXCEPTION 'Two-way link integrity violation on segregation(id=%): extracted_rows(id=%) still references posted_segregation_id=%.',
                OLD.id, OLD.source_extracted_row_id, OLD.id
                USING ERRCODE = '23514';
        END IF;
    END IF;

    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION fn_verify_extracted_segregation_link()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.posted_segregation_id IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1
            FROM segregation s
            WHERE s.id = NEW.posted_segregation_id
              AND s.source_extracted_row_id = NEW.id
              AND s.user_id = NEW.user_id
              AND (s.source_statement_id IS NULL OR s.source_statement_id = NEW.statement_file_id)
        ) THEN
            RAISE EXCEPTION 'Two-way link integrity violation on extracted_rows(id=%): posted_segregation_id=% must point symmetrically to a segregation row with matching source_extracted_row_id, user_id, and source_statement_id.',
                NEW.id, NEW.posted_segregation_id
                USING ERRCODE = '23514';
        END IF;
    END IF;

    IF (TG_OP = 'DELETE' AND OLD.posted_segregation_id IS NOT NULL)
       OR (TG_OP = 'UPDATE' AND OLD.posted_segregation_id IS NOT NULL AND (
            NEW.posted_segregation_id IS DISTINCT FROM OLD.posted_segregation_id
            OR NEW.id IS DISTINCT FROM OLD.id
            OR NEW.user_id IS DISTINCT FROM OLD.user_id
       )) THEN
        IF EXISTS (
            SELECT 1
            FROM segregation s
            WHERE s.id = OLD.posted_segregation_id
              AND s.source_extracted_row_id = OLD.id
        ) THEN
            RAISE EXCEPTION 'Two-way link integrity violation on extracted_rows(id=%): segregation(id=%) still references source_extracted_row_id=%.',
                OLD.id, OLD.posted_segregation_id, OLD.id
                USING ERRCODE = '23514';
        END IF;
    END IF;

    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_verify_segregation_extracted_link ON segregation;
CREATE CONSTRAINT TRIGGER trg_verify_segregation_extracted_link
    AFTER INSERT OR UPDATE OR DELETE ON segregation
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    EXECUTE FUNCTION fn_verify_segregation_extracted_link();

DROP TRIGGER IF EXISTS trg_verify_extracted_segregation_link ON extracted_rows;
CREATE CONSTRAINT TRIGGER trg_verify_extracted_segregation_link
    AFTER INSERT OR UPDATE OR DELETE ON extracted_rows
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    EXECUTE FUNCTION fn_verify_extracted_segregation_link();

-- -------------------------------------------------------------------------
-- STEP 10: Seed Built-in Global Bank Layout Templates
-- -------------------------------------------------------------------------
INSERT INTO bank_layouts (
    user_id, bank_code, bank_name, file_format, header_signature_hash,
    column_mapping, date_format, decimal_separator, confidence_score
)
VALUES
    (
        NULL, 'GENERIC_CSV', 'Generic Indian Bank CSV', 'csv',
        '0000000000000000000000000000000000000000000000000000000000000001',
        '{"date": ["Date", "Txn Date", "Transaction Date", "Value Date"], "narration": ["Narration", "Description", "Particulars", "Details"], "debit": ["Withdrawal Amt.", "Debit", "Dr", "Withdrawal"], "credit": ["Deposit Amt.", "Credit", "Cr", "Deposit"], "balance": ["Closing Balance", "Balance"]}'::jsonb,
        'DD/MM/YYYY', '.', 0.900
    ),
    (
        NULL, 'HDFC', 'HDFC Bank', 'csv',
        '0000000000000000000000000000000000000000000000000000000000000002',
        '{"date": ["Date"], "narration": ["Narration"], "reference": ["Chq./Ref.No."], "debit": ["Withdrawal Amt."], "credit": ["Deposit Amt."], "balance": ["Closing Balance"]}'::jsonb,
        'DD/MM/YY', '.', 0.980
    ),
    (
        NULL, 'ICICI', 'ICICI Bank', 'csv',
        '0000000000000000000000000000000000000000000000000000000000000003',
        '{"date": ["Transaction Date"], "narration": ["Transaction Remarks"], "reference": ["Cheque Number"], "debit": ["Withdrawal Amount (INR )"], "credit": ["Deposit Amount (INR )"], "balance": ["Balance (INR )"]}'::jsonb,
        'DD/MM/YYYY', '.', 0.980
    ),
    (
        NULL, 'SBI', 'State Bank of India', 'csv',
        '0000000000000000000000000000000000000000000000000000000000000004',
        '{"date": ["Txn Date"], "narration": ["Description"], "reference": ["Ref No./Cheque No."], "debit": ["Debit"], "credit": ["Credit"], "balance": ["Balance"]}'::jsonb,
        'DD MMM YYYY', '.', 0.980
    )
ON CONFLICT (COALESCE(user_id, 0), file_format, header_signature_hash) DO NOTHING;

-- -------------------------------------------------------------------------
-- STEP 11: Record Migration
-- -------------------------------------------------------------------------
INSERT INTO schema_migrations (filename)
VALUES ('006_bank_statement_ingestion.sql')
ON CONFLICT (filename) DO NOTHING;

COMMIT;
