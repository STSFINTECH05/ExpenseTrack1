# STS Fintech Development — Phase 1 Bank Statement Ingestion & Spending Intelligence Design

**Status:** Approved with Review Updates — Phase 1 Data Model & Date Semantics Ready for Implementation  
**Target Branch:** `phase-1-data-model` (branched from `phase-0.5-fixes`)  
**Authoring Basis:** Verified against `ExpenseTrack`, `ExpenseTrack1`, `STS-Fintech-AI-Financial-Intelligence`, and local PostgreSQL (`sts_fintech`, `sts_fintech1`, `sts_fintech_test`).

### Phase 1 Design Review Updates (Cross-Reference Index)
| Review Item | Summary of Update | Target Section |
|---|---|---|
| **1. `bank_accounts` & Fingerprint** | Added `bank_accounts` (`user_id`, `bank_name`, `account_last4` only), linked `statement_files` & `extracted_rows` via composite `(bank_account_id, user_id)` FK, and included account + running balance (`balance_after_paise` when available) in `row_fingerprint`. | [Section 3.2](#32-new-tables-schema), [Section 5.1](#51-three-layer-duplicate-protection) |
| **2. Non-Income / Non-Expense Flows** | Added `flow_type` (`income`, `expense`, `bill`, `self_transfer`, `refund`, `investment`, `cc_bill_payment`), `flow_nature` (`fixed`, `additional`, `neutral`), `excluded_from_totals`, sync trigger, and full inventory of every screen, API, AI tool, and Python reader. | [Section 3.1](#31-additive-columns--flow-classification-on-segregation), [Section 3.3](#33-readers-required-to-respect-flow_type--excluded_from_totals) |
| **3. Manual Match Flagging Only** | Possible manual-entry matches (`potential_manual_duplicate`) are **only flagged** for user review (`is_included` stays `TRUE`) — never auto-skipped, merged, or deleted. | [Section 5.1](#51-three-layer-duplicate-protection) |
| **4. Statement Deletion Preservation** | Added `statement_transaction_witnesses`; deletion preserves any transaction witnessed by another remaining statement, warns before deleting user-edited entries, and never deletes manual entries. | [Section 3.2](#32-new-tables-schema), [Section 5.2](#52-idempotent-statement-deletion-delete-apistatementsid) |
| **5. One-Time Posting, Link Symmetry & Derived `statement_month`** | Added `UNIQUE` posting constraints on both `extracted_rows.posted_segregation_id` and `segregation.source_extracted_row_id`, a `DEFERRABLE INITIALLY DEFERRED` constraint trigger preventing two-way link disagreement, and `GENERATED ALWAYS AS (...) STORED` `statement_month`. | [Section 3.1](#31-additive-columns--flow-classification-on-segregation), [Section 3.2](#32-new-tables-schema) |
| **6. Photo Statement Grouping & Page Limits** | Added `statement_pages` so multi-page photos group into a logical `statement_files` record; replaced 12-file cap with `120` total pages / `250 MB` batch cap while retaining `25 MB` per file. | [Section 3.2](#32-new-tables-schema), [Section 7.1](#71-upload-limits--security-controls) |
| **7. Safe Down Migration Guard** | `006_bank_statement_ingestion.down.sql` refuses to execute while imported `segregation` rows exist unless explicit approval (`app.confirm_delete_imported_rows`) is supplied. | [Section 8.3](#83-rollback-plan-006_bank_statement_ingestiondownsql) |

---

## 1. Local Database Identification (`sts_fintech` vs. `sts_fintech1`)

| Database | Active App Usage | Observed Active Connections (`pg_stat_database.numbackends`) | Schema & Data State | Role |
|---|---|---|---|---|
| **`sts_fintech`** | **Active runtime database** configured in `ExpenseTrack1/.env` and connected to the running Express server on `:5000` | `1` (active app pool) | All 7 tables present (`users = 112`, `segregation = 32`, `finance_records = 14`, `expenses = 0`, `bills = 0`, `wallets = 0`, `goal_wallets = 0`, `goal_targets = 0`, `user_sessions = 1`); all `user_id` columns are `INTEGER` | **Canonical local development database** |
| **`sts_fintech1`** | Legacy / stale database | `0` | Incomplete schema (`segregation = 1`, `finance_records = 1`, `wallets = 0`, `goal_wallets = 0`, `users = 1`, `user_sessions = 1`; `expenses`, `bills`, and `goal_targets` **do not exist**); `user_id` columns are `VARCHAR` | **Do not use** (legacy pre-`002` artifact; `ExpenseTrack1/scripts/migrate.js` previously hardcoded a guard for `sts_fintech1` and is updated in Phase 1 to read target DB from `DATABASE_URL`) |
| **`sts_fintech_test`** | Isolated local test database created in Phase 0.5 | `0` (used transiently during test runs) | Full schema matching `sts_fintech`, guarded by `ExpenseTrack1/scripts/testDbGuard.js` | **Isolated integration test target** |

> **Rule:** All Phase 1 schema migrations target **`sts_fintech_test`** first for verification, then **`sts_fintech`** upon user approval. Never print or commit `DATABASE_URL` credentials.

---

## 2. Current Table Map, Money Types, Readers/Writers, and Row Counts (`sts_fintech`)

All monetary columns across all 7 existing tables in `sts_fintech` are defined as PostgreSQL **`NUMERIC(12, 2)`** (exact fixed-point decimal, max `9,999,999,999.99`).

| Table | `sts_fintech` Rows | Exact Columns (with Money Types Highlighted) | Readers | Writers | Notes |
|---|---|---|---|---|---|
| **`segregation`** | **32** | `id INTEGER PK`, `name VARCHAR(255) NOT NULL`, `description TEXT`, `date DATE`, `time VARCHAR(50)`, `category VARCHAR(100)`, `wallet_id VARCHAR(100)`, `associated_wallet VARCHAR(100)`, **`amount NUMERIC(12,2) NOT NULL`**, `schedule VARCHAR(100)`, `type VARCHAR(50) NOT NULL`, `user_id INTEGER`, `user_email VARCHAR(255)`, `created_at TIMESTAMPTZ` | **Frontend:** `SegregationView.jsx`, `BillsAndRemindersView.jsx` (`?type=bill`), `DashboardView.jsx` (`?type=bill`), `CalendarModal.jsx` (`?type=bill`), `FinancialSummaryCards.jsx`, `Header.jsx`, `FinancialIntelligenceView.jsx` / `FinancialComparison.jsx` (via `/api/ai/*`)<br>**Backend:** `server.js`, `aiIntelligence.service.js`, `personalAnomaly.service.js`, `recurringExpense.service.js`, `transactionIntent.service.js`, `actionExecution.service.js`, `aiMicroservice.routes.js`<br>**ML:** `ml/data/export_verified_personal_ledger.py` | **Frontend:** `AddIncomeModal.jsx`, `EditIncomeModal.jsx`, `SegregationView.jsx`, `BillsAndRemindersView.jsx`<br>**Backend:** `server.js`, `actionExecution.service.js` | Primary live personal finance ledger |
| **`finance_records`** | **14** | `id INTEGER PK`, `type VARCHAR(50) NOT NULL`, `name VARCHAR(255) NOT NULL`, `description TEXT`, `date DATE`, `time VARCHAR(50)`, `schedule VARCHAR(100)`, `category VARCHAR(100)`, `associated_wallet VARCHAR(100)`, `wallet_id VARCHAR(100)`, **`amount NUMERIC(12,2) NOT NULL`**, `user_id INTEGER`, `user_email VARCHAR(255)`, `created_at TIMESTAMPTZ` | `server.js` (`GET /api/segregation` / `/api/finance-records` fallback when `segregation` has 0 rows) | `server.js` (`POST/PUT/DELETE /api/segregation` / `/api/finance-records`), `actionExecution.service.js` | Historical row/ID drift (`32` vs `14`; 2 unmatched attribute rows, 12 unmatched ID rows). Read-only report produced in Phase 1; untouched until user approves removal. |
| **`expenses`** | **0** | `id INTEGER PK`, `name`, `description`, `date`, `time`, `category`, `associated_wallet`, **`amount NUMERIC(12,2)`**, `type`, `user_id`, `user_email`, `created_at` | **None** | **None** (`db.js` `initDatabase` only) | Unused legacy table; leave untouched |
| **`bills`** | **0** | `id INTEGER PK`, `name`, `description`, `date`, `due_date`, `time`, `schedule`, `category`, `associated_wallet`, **`amount NUMERIC(12,2)`**, `status`, `user_id`, `user_email`, `created_at` | **None** (`BillsAndRemindersView.jsx` uses `segregation WHERE type = 'bill'`) | **None** (`db.js` `initDatabase` only) | **Keep separate and untouched** |
| **`wallets`** | **0** | `id INTEGER PK`, `name`, `type`, **`balance NUMERIC(12,2)`**, **`target_amount NUMERIC(12,2)`**, **`saved_amount NUMERIC(12,2)`**, `description`, `status`, `user_id`, `user_email`, `created_at` | `server.js` (`/api/wallets`, `/api/goal-wallets` fallback) | `server.js` (`add-cash`, `DELETE`) | Legacy fallback for `goal_wallets` |
| **`goal_wallets`** | **0** | `id INTEGER PK`, `name`, **`target_amount NUMERIC(12,2)`**, **`saved_amount NUMERIC(12,2)`**, `description`, `status`, `type`, **`balance NUMERIC(12,2)`**, `user_id`, `user_email`, `created_at` | `GoalTargetView.jsx`, `DashboardView.jsx`, `server.js` (`/api/dashboard/summary`) | `server.js` (`/api/wallets`, `add-cash`, `DELETE`) | Active goal-target persistence |
| **`goal_targets`** | **0** | `id INTEGER PK`, `name`, **`target_amount NUMERIC(12,2)`**, **`saved_amount NUMERIC(12,2)`**, `description`, `status`, `type`, **`balance NUMERIC(12,2)`**, `user_id`, `user_email`, `created_at` | **None** | **None** (`db.js` `initDatabase` only) | Unused legacy table; leave untouched |

### Money Arithmetic Requirement (Phase 1+)
- Store all currency values in PostgreSQL as `NUMERIC(12, 2)` and/or exact integer **`BIGINT` paise** (`1 INR = 100 paise`).
- **Never** use IEEE-754 floating-point arithmetic (`parseFloat(a) + parseFloat(b)`) for statement balance reconciliation (opening balance + credits − debits = closing balance) or monthly totals. Perform extraction, checksum reconciliation, and deduplication comparisons in **integer paise (`BigInt` / `Number.isSafeInteger`)** in Node/Python and `NUMERIC(12, 2)` in SQL.

---

## 3. Target Data Model (Single Ledger `segregation` + Statement Tables)

### Architectural Rules
1. **`segregation` is the single canonical transaction ledger.**
2. **Keep `bills` separate and untouched.** Do not drop, merge, or repurpose `bills`, `expenses`, `finance_records`, or `goal_targets`.
3. **Staging vs. Posting Isolation & One-Time Posting:** Extracted statement rows land in `extracted_rows`. **Only user-confirmed, included rows are posted to `segregation`** inside an atomic `BEGIN ... COMMIT` transaction. One `extracted_row` can be posted at most once (`UNIQUE`), and PostgreSQL enforces symmetric two-way links via a `DEFERRABLE INITIALLY DEFERRED` constraint trigger so `extracted_rows.posted_segregation_id` and `segregation.source_extracted_row_id` can never disagree.
4. **Strict Per-User Isolation:** Every table includes `user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT` (or `NULL` only on global built-in `bank_layouts` templates), and composite `(id, user_id)` foreign keys prevent cross-tenant row linkage even at the database level.

### 3.1 Additive Columns & Flow Classification on `segregation`

To ensure **self transfers**, **refunds**, **investments**, and **credit card bill payments** never inflate income or expense while remaining 100% backward-compatible with existing `segregation.type` callers:

- **`flow_type VARCHAR(30) NOT NULL DEFAULT 'expense'`:**
  Allowed values: `'income'`, `'expense'`, `'bill'`, `'self_transfer'`, `'refund'`, `'investment'`, `'cc_bill_payment'`.
- **`flow_nature VARCHAR(20) NOT NULL DEFAULT 'additional'`:**
  Allowed values: `'fixed'`, `'additional'`, `'neutral'`.
  - Income/expense commitments use `'fixed'` (`fixed_income`, `fixed_expense`, `bill`) or `'additional'` (`additional_income`, `additional_expense`).
  - Non-income/non-expense flows (`self_transfer`, `refund`, `investment`, `cc_bill_payment`) **must** use `flow_nature = 'neutral'` and `type = flow_type`.
  - **Credit Card Bill Payment Treatment (Phase 4A Update):** By default during statement review, detected credit card bill payments from a bank account are treated as **Expense** (`flow_type = 'expense'`, `flow_nature = 'additional'`, `category = 'Credit Card Bill'`, `excluded_from_totals = FALSE`) so card spending is captured when card statements are not uploaded. Each detected card exposes a per-card toggle (`credit_card_statement_flags`) and auto-detection when `credit_card` statements are uploaded: marking a card's statements as uploaded switches its bill payments to neutral `cc_bill_payment` (`flow_nature = 'neutral'`, `excluded_from_totals = TRUE`) to prevent double counting.
- **`excluded_from_totals BOOLEAN GENERATED ALWAYS AS (flow_type IN ('self_transfer', 'refund', 'investment', 'cc_bill_payment')) STORED`:**
  Materialized boolean flag so every query can cleanly filter `AND excluded_from_totals = FALSE` alongside `flow_type IN ('income')` or `flow_type IN ('expense', 'bill')`.
- **Sync & Integrity Trigger (`trg_segregation_sync_flow`):**
  - If a legacy caller inserts/updates only `type` (`'fixed_income'`, `'additional_income'`, `'fixed_expense'`, `'additional_expense'`, `'bill'`), the trigger automatically populates `(flow_type, flow_nature)` (`('income','fixed')`, `('income','additional')`, `('expense','fixed')`, `('expense','additional')`, `('bill','fixed')`).
  - If a caller inserts/updates `flow_type IN ('self_transfer', 'refund', 'investment', 'cc_bill_payment')`, the trigger sets `type = flow_type` and `flow_nature = 'neutral'`, and raises an exception if someone tries to pair a neutral `flow_type` with an income/expense `type` (or vice versa).
- **Derived `statement_month` & Provenance Columns on `segregation`:**
  ```sql
  ALTER TABLE segregation
    ADD COLUMN IF NOT EXISTS source_type VARCHAR(30) NOT NULL DEFAULT 'manual'
      CHECK (source_type IN ('manual', 'sms_parser', 'ai_assistant', 'bank_statement')),
    ADD COLUMN IF NOT EXISTS source_statement_id UUID NULL,
    ADD COLUMN IF NOT EXISTS source_extracted_row_id UUID NULL,
    ADD COLUMN IF NOT EXISTS bank_account_id UUID NULL,
    ADD COLUMN IF NOT EXISTS statement_month CHAR(7) GENERATED ALWAYS AS (
      CASE
        WHEN date IS NOT NULL
        THEN LPAD(EXTRACT(YEAR FROM date)::int::text, 4, '0') || '-' || LPAD(EXTRACT(MONTH FROM date)::int::text, 2, '0')
        ELSE NULL
      END
    ) STORED,
    ADD COLUMN IF NOT EXISTS flow_type VARCHAR(30) NOT NULL DEFAULT 'expense'
      CHECK (flow_type IN ('income', 'expense', 'bill', 'self_transfer', 'refund', 'investment', 'cc_bill_payment')),
    ADD COLUMN IF NOT EXISTS flow_nature VARCHAR(20) NOT NULL DEFAULT 'additional'
      CHECK (flow_nature IN ('fixed', 'additional', 'neutral')),
    ADD COLUMN IF NOT EXISTS excluded_from_totals BOOLEAN GENERATED ALWAYS AS (
      flow_type IN ('self_transfer', 'refund', 'investment', 'cc_bill_payment')
    ) STORED,
    ADD COLUMN IF NOT EXISTS is_user_edited BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP;

  -- One extracted row can be posted to segregation at most once
  CREATE UNIQUE INDEX IF NOT EXISTS idx_segregation_source_extracted_row_unique
    ON segregation(source_extracted_row_id)
    WHERE source_extracted_row_id IS NOT NULL;

  -- Supports composite FK / user-scoped lookup
  CREATE UNIQUE INDEX IF NOT EXISTS idx_segregation_id_user_unique
    ON segregation(id, user_id);
  ```

### 3.2 New Tables Schema

#### 1. `bank_accounts`
User-owned bank/card metadata storing **only bank name and last 4 digits** (never full account numbers).
```sql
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
```

#### 2. `bank_layouts`
Reusable parser column/table mappings (built-in templates where `user_id IS NULL` + per-user learned templates).
```sql
CREATE TABLE IF NOT EXISTS bank_layouts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id INTEGER NULL REFERENCES users(id) ON DELETE CASCADE,
  bank_code VARCHAR(64) NOT NULL,
  bank_name VARCHAR(120) NOT NULL,
  file_format VARCHAR(16) NOT NULL CHECK (file_format IN ('csv', 'xlsx', 'xls', 'pdf_text', 'pdf_ocr', 'image')),
  header_signature_hash CHAR(64) NOT NULL,
  column_mapping JSONB NOT NULL,
  date_format VARCHAR(32) NOT NULL DEFAULT 'DD/MM/YYYY',
  decimal_separator CHAR(1) NOT NULL DEFAULT '.',
  confidence_score NUMERIC(4, 3) NOT NULL DEFAULT 1.000,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_bank_layouts_scope_sig
  ON bank_layouts (COALESCE(user_id, 0), file_format, header_signature_hash);
```

#### 3. `import_jobs`
Batch job tracker; capped by **total pages (`1..120`)** and **total batch bytes (`<= 250 MB`)** rather than a 12-file limit so multi-page photo statements are fully supported.
```sql
CREATE TABLE IF NOT EXISTS import_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  status VARCHAR(32) NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'awaiting_password', 'ready_for_review', 'partial_ready', 'confirmed', 'failed', 'cancelled')),
  total_statements INTEGER NOT NULL CHECK (total_statements >= 1),
  total_pages INTEGER NOT NULL CHECK (total_pages BETWEEN 1 AND 120),
  total_bytes BIGINT NOT NULL CHECK (total_bytes > 0 AND total_bytes <= 262144000), -- 250 MiB batch cap
  processed_statements INTEGER NOT NULL DEFAULT 0,
  failed_statements INTEGER NOT NULL DEFAULT 0,
  error_summary TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  started_at TIMESTAMPTZ NULL,
  completed_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_import_jobs_user_created
  ON import_jobs(user_id, created_at DESC);
```

#### 4. `statement_files` & `statement_pages`
- `statement_files` represents one logical bank statement (either a single PDF/CSV/XLS/XLSX/single-photo file, or a grouped multi-page photo statement) linked to `bank_accounts`.
- `statement_pages` stores each constituent page/file (`1..N`) with its `25 MB` per-file cap and `SHA-256` checksum so multi-page photo uploads group cleanly into one statement.
```sql
CREATE TABLE IF NOT EXISTS statement_files (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  import_job_id UUID NOT NULL REFERENCES import_jobs(id) ON DELETE CASCADE,
  bank_account_id UUID NULL,
  layout_id UUID NULL REFERENCES bank_layouts(id) ON DELETE SET NULL,
  original_filename VARCHAR(255) NOT NULL,
  file_format VARCHAR(20) NOT NULL CHECK (file_format IN ('pdf', 'csv', 'xlsx', 'xls', 'photo_group', 'jpg', 'png', 'heic')),
  mime_type VARCHAR(100) NOT NULL,
  file_size_bytes BIGINT NOT NULL CHECK (file_size_bytes > 0 AND file_size_bytes <= 262144000),
  page_count INTEGER NOT NULL DEFAULT 1 CHECK (page_count BETWEEN 1 AND 120),
  file_sha256 CHAR(64) NOT NULL, -- For photo_group: SHA-256 of ordered page SHA-256 hashes
  is_password_protected BOOLEAN NOT NULL DEFAULT FALSE,
  extraction_method VARCHAR(24) NULL CHECK (extraction_method IN ('csv_parser', 'excel_parser', 'pdf_text', 'pdf_ocr', 'image_ocr')),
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
    CHECK (status IN ('queued', 'processing', 'needs_password', 'ready_for_review', 'partially_confirmed', 'confirmed', 'failed')),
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
  file_size_bytes INTEGER NOT NULL CHECK (file_size_bytes > 0 AND file_size_bytes <= 26214400), -- 25 MiB per-file limit
  file_sha256 CHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_statement_pages_stmt_user
    FOREIGN KEY (statement_file_id, user_id) REFERENCES statement_files(id, user_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_statement_pages_stmt_page_num
  ON statement_pages(statement_file_id, page_number);
```

#### 5. `recurring_series` & `category_rules`
- `recurring_series` optionally links to `bank_account_id` and records confirmed fixed income/expense patterns.
- `category_rules` stores user-confirmed merchant/narration rules (highest-priority deterministic match before ML fallback), supporting both standard categories and non-income/non-expense `flow_type` overrides (`self_transfer`, `refund`, `investment`, `cc_bill_payment`).
```sql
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
  cadence VARCHAR(24) NOT NULL DEFAULT 'monthly' CHECK (cadence IN ('weekly', 'biweekly', 'monthly', 'quarterly', 'yearly')),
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
    CHECK (assigned_type IN ('fixed_income', 'additional_income', 'fixed_expense', 'additional_expense', 'bill', 'self_transfer', 'refund', 'investment', 'cc_bill_payment')),
  hit_count INTEGER NOT NULL DEFAULT 1,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_category_rules_user_pattern
  ON category_rules(user_id, pattern_type, LOWER(pattern_value), direction);
```

#### 6. `extracted_rows` & `statement_transaction_witnesses`
- `extracted_rows.bank_account_id` links each row to `bank_accounts`.
- `extracted_rows.statement_month` is `GENERATED ALWAYS AS (...) STORED` from `txn_date`.
- `extracted_rows.balance_after` + `balance_after_paise` store running balance when present in the statement and participate in `row_fingerprint`.
- `extracted_rows.posted_segregation_id` has a `UNIQUE` index so a posted ledger entry links 1-to-1 with its originating `extracted_row`, while `statement_transaction_witnesses` records every statement (including overlapping statements) that confirms the transaction.
- A **`DEFERRABLE INITIALLY DEFERRED` constraint trigger** (`trg_check_extracted_segregation_link`) verifies at transaction commit that whenever `segregation.source_extracted_row_id` or `extracted_rows.posted_segregation_id` is non-NULL, both sides agree (`s.source_extracted_row_id = r.id AND r.posted_segregation_id = s.id AND s.user_id = r.user_id`).
```sql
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
    CHECK (suggested_type IN ('fixed_income', 'additional_income', 'fixed_expense', 'additional_expense', 'bill', 'self_transfer', 'refund', 'investment', 'cc_bill_payment')),
  suggested_flow_type VARCHAR(30) NOT NULL DEFAULT 'expense'
    CHECK (suggested_flow_type IN ('income', 'expense', 'bill', 'self_transfer', 'refund', 'investment', 'cc_bill_payment')),
  suggested_flow_nature VARCHAR(20) NOT NULL DEFAULT 'additional'
    CHECK (suggested_flow_nature IN ('fixed', 'additional', 'neutral')),
  suggested_category VARCHAR(100) NOT NULL DEFAULT 'General',
  classification_source VARCHAR(32) NOT NULL DEFAULT 'heuristic'
    CHECK (classification_source IN ('category_rule', 'merchant_memory', 'recurring_series', 'ml_microservice', 'heuristic', 'user_edited')),
  classification_confidence NUMERIC(4, 3) NULL,
  recurring_series_id UUID NULL REFERENCES recurring_series(id) ON DELETE SET NULL,
  row_fingerprint CHAR(64) NOT NULL,
  duplicate_status VARCHAR(32) NOT NULL DEFAULT 'unique'
    CHECK (duplicate_status IN ('unique', 'exact_statement_duplicate', 'potential_manual_duplicate')),
  duplicate_of_segregation_id INTEGER NULL REFERENCES segregation(id) ON DELETE SET NULL,
  is_included BOOLEAN NOT NULL DEFAULT TRUE,
  is_user_edited BOOLEAN NOT NULL DEFAULT FALSE,
  posted_segregation_id INTEGER NULL,
  posted_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_extracted_rows_stmt_user
    FOREIGN KEY (statement_file_id, user_id) REFERENCES statement_files(id, user_id) ON DELETE CASCADE,
  CONSTRAINT fk_extracted_rows_bank_account_user
    FOREIGN KEY (bank_account_id, user_id) REFERENCES bank_accounts(id, user_id) ON DELETE RESTRICT,
  CONSTRAINT fk_extracted_rows_posted_seg_user
    FOREIGN KEY (posted_segregation_id, user_id) REFERENCES segregation(id, user_id) ON DELETE SET NULL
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
```

### 3.3 Readers Required to Respect `flow_type` & `excluded_from_totals`

Every reader of `segregation` across all 3 repositories must exclude `self_transfer`, `refund`, `investment`, and `cc_bill_payment` (`excluded_from_totals = FALSE`) from income and expense totals:

| Layer | Component / File | Required Behavior |
|---|---|---|
| **Frontend UI** (`ExpenseTrack/src/components/`) | `SegregationView.jsx` | Display neutral flows (`self_transfer`, `refund`, `investment`, `cc_bill_payment`) in a separate non-totaled section; never sum them into Fixed/Additional Income or Expense cards. |
| | `FinancialSummaryCards.jsx` | Filter `flow_type === 'income' && flow_nature === 'fixed'` (fallback `type === 'fixed_income'`) and exclude `excluded_from_totals`. |
| | `FinancialIntelligenceView.jsx`, `FinancialTrendSection.jsx`, `SpendingCategoryBreakdown.jsx`, `FinancialComparison.jsx`, `FinancialInsights.jsx` | Consume backend `/api/ai/*` figures which exclude neutral flows; never aggregate raw neutral items as spending. |
| | `DashboardView.jsx`, `BillsAndRemindersView.jsx`, `CalendarModal.jsx` | Only read `type === 'bill'` (`flow_type = 'bill'`) for reminders; dashboard totals rely on `/api/dashboard/summary`. |
| | `Header.jsx`, `AIFinancialChatbot.jsx` | Global search & chat cards label neutral flows clearly (`Self Transfer`, `Refund`, `Investment`, `CC Bill Payment`). |
| **Backend APIs & Services** (`ExpenseTrack1/`) | `server.js` (`GET /api/dashboard/summary`, `/api/summary`, `GET/POST/PUT/DELETE /api/segregation`) | Sum income strictly on `excluded_from_totals = FALSE AND flow_type = 'income'`; sum expenses strictly on `excluded_from_totals = FALSE AND flow_type IN ('expense', 'bill')`; validate `type` / `flow_type` / `flow_nature` on writes and mark `is_user_edited = TRUE` on user edits. |
| | `services/aiIntelligence.service.js` (`getIncomeSummary`, `getExpenseSummary`, `getDailySpending`, `getSpendingByCategory`, `getMonthlyHistory`, `getYearlyComparison`, `getMonthEndProjection`) | Every `SUM` / `COUNT` query on `segregation` filters `excluded_from_totals = FALSE` and `flow_type` (`'income'` vs `'expense','bill'`). |
| | `services/personalAnomaly.service.js` | Screen only `flow_type IN ('expense', 'bill')` (`excluded_from_totals = FALSE`) and income baselines on `flow_type = 'income'`; never flag a self-transfer or CC bill payment as a spending spike. |
| | `services/recurringExpense.service.js` | Detect recurring obligations on `flow_type IN ('expense', 'bill')` (`excluded_from_totals = FALSE`), optionally tracking recurring investments/SIPs separately without counting them as expense outflow. |
| | `services/transactionIntent.service.js`, `services/actionExecution.service.js` | Respect `flow_type` / `flow_nature` during transaction search, proposal, and execution; set `is_user_edited = TRUE` on AI edits. |
| | `routes/ai.routes.js`, `routes/aiMicroservice.routes.js` (`lookupPersonalMerchantMemory`) | Merchant memory queries only confirmed categories and distinguishes income vs. expense vs. neutral flow classes. |
| **AI Assistant Tools** (`financialTools.service.js` + `aiChatbot.service.js`) | `getFinancialOverview`, `getIncomeSummary`, `getExpenseSummary`, `getSavingsSummary`, `getSpendingByCategory`, `getTopSpendingCategories`, `getDailySpending`, `getMonthlyComparison`, `getMonthlyHistory`, `getYearlyComparison`, `getFinancialInsights`, `getFinancialHealthScore`, `getMonthEndProjection`, `getBudgetRecommendations`, `getRecurringExpenses`, `getSpendingVariances`, `search_transactions`, `propose_transaction_action` | All tool outputs inherit `excluded_from_totals = FALSE` totals from the deterministic services above so the chatbot never cites self-transfers/CC payments/refunds/investments as income or spending. |
| **Python ML Reader** (`STS-Fintech-AI-Financial-Intelligence/`) | `ml/data/export_verified_personal_ledger.py` (`export_verified_ledger`) | SQL `WHERE` clause filters strictly `type IN ('fixed_expense', 'additional_expense', 'bill', 'fixed_income', 'additional_income') AND COALESCE(excluded_from_totals, FALSE) = FALSE` so neutral flows never pollute the 19-class income/expense training export. |

---

## 4. Handling `finance_records` Dual-Writes (Zero Missed or Double-Counted Imports)

### Current Behaviour & Observed Problem
- `ExpenseTrack1/server.js` (`POST/PUT/DELETE /api/segregation`) and `actionExecution.service.js` dual-write `finance_records`.
- `sts_fintech` already shows historical drift (`segregation = 32` rows vs. `finance_records = 14` rows: 2 attribute-unmatched rows and 12 ID-unmatched rows).
- `GET /api/segregation` falls back to `finance_records` only when `segregation` returns 0 rows, while all AI services query only `segregation`.

### Phase 1 & Target Strategy
1. **Phase 1 Action (Read-Only Audit Only):** Produce a read-only report (`ExpenseTrack1/scripts/report_finance_records.js`) listing every `finance_records` row with no `segregation` match and every reader/writer. **Do not backfill, delete rows, or remove existing dual-writes until approved.**
2. **Phase 2+ Import Rule (Approved Behavior):** Statement imports (`POST /api/statements/:id/confirm`) write **ONLY to `segregation`** (never to `finance_records`), guaranteeing zero double-counting and zero missed rows across ledger, dashboard, and AI views.
3. **Post-Approval Cleanup:** Once the user approves the `finance_records` report, reconcile/backfill any approved orphan rows into `segregation` and remove runtime `finance_records` dual-writes and fallback reads (keeping `/api/finance-records` aliased to `segregation` without dropping the legacy table prematurely).

---

## 5. Duplicate Protection & Statement Deletion

### 5.1 Three-Layer Duplicate Protection

1. **Layer 1 — Exact File / Page Group Re-Upload (`statement_files.file_sha256`):**
   - Compute `SHA-256` of uploaded bytes (or ordered concatenation of page hashes for `photo_group`).
   - Enforce `UNIQUE (user_id, file_sha256)`. Re-uploads return `409 Conflict` (`DUPLICATE_STATEMENT_FILE`) referencing the existing statement.

2. **Layer 2 — Overlapping Statement Ranges (`row_fingerprint` with Account & Running Balance):**
   - Each extracted row computes:
     ```
     row_fingerprint = SHA256(
       user_id
       | COALESCE(bank_account_id::text, LOWER(BTRIM(bank_name)) || ':' || COALESCE(account_last4, ''))
       | txn_date
       | direction
       | amount_paise
       | normalized_narration
       | COALESCE(bank_reference, '')
       | COALESCE(balance_after_paise::text, '')
       | intra_day_occ
     )
     ```
   - Including **`bank_account_id`** ensures transactions on different accounts never collide.
   - Including **running balance (`balance_after_paise`) when available** makes sequential identical-amount transactions on the same day inherently distinct even before `intra_day_occ` (which handles statements without running balance or identical splits).
   - When an overlapping statement matches an already-confirmed `extracted_rows` entry (`posted_segregation_id IS NOT NULL`), it is marked `duplicate_status = 'exact_statement_duplicate'` with `duplicate_of_segregation_id` set and `is_included = FALSE` by default. If confirmed later as an overlap witness, it inserts into `statement_transaction_witnesses` instead of duplicating `segregation`.

3. **Layer 3 — Possible Matches with Manual Entries (`potential_manual_duplicate`):**
   - Compare extracted rows against manual `segregation` entries (`source_type IN ('manual', 'sms_parser', 'ai_assistant')`) within `txn_date ± 1 day`, exact `amount`, and matching polarity.
   - **Rule:** Possible manual matches are **ONLY flagged for the user** (`duplicate_status = 'potential_manual_duplicate'`, `duplicate_of_segregation_id = <seg.id>`). **`is_included` stays `TRUE`**, and rows are **never skipped, merged, or deleted automatically**. The user explicitly reviews the side-by-side flag before confirming.

### 5.2 Idempotent Statement Deletion (`DELETE /api/statements/:id`)

Deleting a statement must obey four strict invariants inside a single PostgreSQL transaction:
1. **Never delete manual entries:** Rows with `source_type IN ('manual', 'sms_parser', 'ai_assistant')` are never touched.
2. **Keep transactions corroborated by another remaining statement:** For every `segregation` row linked to statement `:id`:
   - Check `statement_transaction_witnesses` for any witness with `statement_file_id <> :id` belonging to `user_id`.
   - If another witness `r_other` exists: **do NOT delete the `segregation` row**! Reassign `segregation.source_statement_id = r_other.statement_file_id`, `segregation.source_extracted_row_id = r_other.extracted_row_id`, set `r_other.posted_segregation_id = seg.id`, and clear the deleting statement's `posted_segregation_id = NULL` before deleting the statement.
3. **Warn before deleting user-edited entries:**
   - Any `segregation` row exclusively owned by `:id` (no other statement witnesses) where `segregation.is_user_edited = TRUE` (or `extracted_rows.is_user_edited = TRUE`) must be surfaced in a warning pre-check.
   - Calling `DELETE /api/statements/:id` without `?confirmDeleteEdited=true` when `userEditedCount > 0` returns `409 Conflict` (`code: 'CONFIRM_DELETE_USER_EDITED'`, `{ userEditedCount, editedRowsPreview, preservedOverlapCount, willDeleteCount }`). Only when `confirmDeleteEdited=true` is passed are those user-edited rows removed.
4. **Clean deletion of statement-exclusive rows:** Delete uncontested `segregation` rows owned solely by `:id`, then delete `statement_files` (cascading to `statement_pages`, `extracted_rows`, and `statement_transaction_witnesses`), and refresh `recurring_series`.

---

## 6. Month Boundaries & `Asia/Kolkata` Date Semantics

### 6.1 Observed UTC vs. `Asia/Kolkata` Bugs Fixed in Phase 1
1. `ExpenseTrack1/server.js` (`L380`, `L599`): `new Date(row.date).toISOString().split('T')[0]` shifted `node-postgres` local `Date` values back 1 day in IST.
2. `ExpenseTrack1/server.js` (`L445–446`, `L541–542`), `routes/aiMicroservice.routes.js` (`L507`), `routes/splits.routes.js` (`L697`), `services/transactionIntent.service.js` (`L164`, `L173–182`, `L221`, `L496`, `L514`, `L612`, `L621`): used UTC `new Date().toISOString().split('T')[0]`, returning the wrong date between `00:00` and `05:29 IST`.
3. `ExpenseTrack1/services/aiIntelligence.service.js` (`L17–45`, `L273–290`, `L339`, `L366`, `L576–610`, `L976–988`): mixed OS-local `.getFullYear()/getMonth()/getDate()`, `new Date('YYYY-MM-DD')`, and PG `CURRENT_DATE`.
4. `ExpenseTrack1/services/financialTools.service.js` (`L36–51`): mixed UTC `todayStr` with local `now.getFullYear()/getMonth()`, causing `startDate > endDate` on the 1st of the month during `00:00–05:29 IST`.
5. `ExpenseTrack1/services/aiChatbot.service.js` (`L300–307`), `personalAnomaly.service.js` (`L68–80`, `L919–921`), `recurringExpense.service.js` (`L795–796`, `L832–836`): used `getUTC*` on server clocks or `pg` `Date` objects.

### 6.2 Canonical `Asia/Kolkata` Rules (Implemented in Phase 1)
- **`ExpenseTrack1/utils/istDate.js`:**
  - `getIstTodayString(now)` / `getIstCurrentTimeString(now)` / `getIstCalendarParts(now)` using `Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', ... })`.
  - `formatCalendarDate(val)` formatting `Date` objects using local calendar year/month/day (matching `pg` `DATE` OID 1082 parsing) and validating `'YYYY-MM-DD'` strings without UTC shifting.
  - Pure calendar arithmetic (`addCalendarDays`, `getDaysInCalendarMonth`, `getPreviousMonthBounds`, `getCalendarDaysInclusive`) using `Date.UTC(y, m - 1, d, 12, 0, 0)`.
- **PostgreSQL:** Use `(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date` instead of `CURRENT_DATE` for IST current-day rolling windows, and `statement_month` as a `GENERATED ALWAYS AS (...) STORED` column on both `segregation` and `extracted_rows`.

---

## 7. REST API Contract (`/api/statements/*` — Planned for Phase 2+)

All endpoints sit under `/api/statements`, enforce `authenticate`, `csrfProtection` (`X-CSRF-Token`), dedicated upload rate limits, and `req.user.id` scoping (`404` on cross-tenant access).

### 7.1 Upload Limits & Security Controls
- **Page & batch limits (replacing 12-file limit for photo statements):**
  - Up to **`120` total pages/files** per batch (`statement_groups` / individual files).
  - **`25 MB` (`26,214,400` bytes)** maximum **per individual file**.
  - **`250 MB` (`262,144,000` bytes)** maximum **total batch payload**.
  - Multi-page phone photos belonging to one statement can be grouped in a `statementGroups` manifest field into a single logical `statement_files` record with ordered `statement_pages`.
- **Magic-byte validation, CSV formula neutralization, in-memory-only PDF passwords (never logged or saved), randomized `0600` temp staging cleaned in `finally`.**

### 7.2 Endpoints
- `POST /api/statements/upload` — Multipart upload of statements and grouped photo pages (`1–120` pages total, `25 MB`/file, `250 MB` batch). Returns `202` `{ jobId, statements }`.
- `GET /api/statements/jobs/:jobId` — Poll async job & page-group extraction progress / `needs_password` state.
- `POST /api/statements/:id/unlock` — In-memory PDF password unlock (`422 INVALID_PDF_PASSWORD` on mismatch).
- `GET /api/statements` & `GET /api/bank-accounts` — List user statements, 12-month coverage, and masked bank accounts (`bank_name`, `account_last4` only).
- `GET /api/statements/:id/preview` — Extracted rows, reconciliation check, duplicate flags (`exact_statement_duplicate`, `potential_manual_duplicate` flagged with `is_included = TRUE`), and flow classification (`income`, `expense`, `bill`, `self_transfer`, `refund`, `investment`, `cc_bill_payment`).
- `PATCH /api/statements/:id/rows/:rowId` — Pre-confirmation user edits (marks `is_user_edited = TRUE`; optional `category_rules` save).
- `POST /api/statements/:id/confirm` — Atomic transaction posting unposted `is_included = TRUE` rows into `segregation`, enforcing 1-to-1 two-way link symmetry and inserting `statement_transaction_witnesses`.
- `GET /api/statements/:id` & `DELETE /api/statements/:id` — Statement metadata and safe deletion (preserves transactions witnessed by other statements, warns `409` on user-edited rows unless `confirmDeleteEdited=true`, never deletes manual rows).
- `GET /api/statements/analytics` — Month-wise Fixed vs. Additional Income & Expense Intelligence excluding neutral flows (`excluded_from_totals = FALSE`), plus `"Where the Money Goes"` category/merchant breakdown.

---

## 8. Migration & Rollback Plan

### 8.1 Environment-Driven Migration Runner (`ExpenseTrack1/scripts/migrate.js`)
- Reads `DATABASE_URL` from the environment (no hardcoded `sts_fintech1` check; refuses `NODE_ENV === 'production'` unless `ALLOW_PROD_MIGRATION=true` or `--allow-production`).
- Creates/maintains `schema_migrations (id, filename, applied_at)`.
- Supports `--baseline` to inspect existing tables (`users`/`user_sessions`, `segregation`/`finance_records`, `split_groups`, `ai_conversations`, `ai_pending_actions`) and idempotently record already-applied migrations `001`–`005` in `schema_migrations` without re-running DDL.
- Supports `up` (runs pending `migrations/[0-9][0-9][0-9]_*.sql` inside transactions), `down <id>` (runs `<name>.down.sql` inside a transaction), and `status`.

### 8.2 Phase 1 Additive Migration (`006_bank_statement_ingestion.sql`)
- Creates `bank_accounts`, `bank_layouts`, `import_jobs`, `statement_files`, `statement_pages`, `recurring_series`, `category_rules`, `extracted_rows`, and `statement_transaction_witnesses`.
- Adds provenance, generated `statement_month`, `flow_type`, `flow_nature`, `excluded_from_totals`, and `is_user_edited` columns to `segregation`, backfills `flow_type`/`flow_nature` on existing rows, installs `trg_segregation_sync_flow` and `DEFERRABLE INITIALLY DEFERRED` two-way link symmetry triggers, and seeds built-in `bank_layouts` templates.
- Zero destructive operations on `finance_records`, `bills`, `expenses`, `goal_targets`, `wallets`, or `goal_wallets`.

### 8.3 Rollback Plan (`006_bank_statement_ingestion.down.sql`)
- **Mandatory Safety Guard:** Before dropping any table or column, inspects `segregation` for any row where `source_type = 'bank_statement' OR source_extracted_row_id IS NOT NULL`.
- If any imported ledger rows exist, **raises an exception and aborts the transaction** unless explicit operator approval is set in-transaction (`SET LOCAL app.confirm_delete_imported_rows = 'I_APPROVE_DELETING_IMPORTED_ROWS'`, passed via `--confirm-delete-imported-rows` only after explicit user approval).
- Drops triggers/functions, `statement_transaction_witnesses`, `extracted_rows`, `category_rules`, `recurring_series`, `statement_pages`, `statement_files`, `import_jobs`, `bank_layouts`, `bank_accounts`, added `segregation` columns/indexes, and removes the `006_bank_statement_ingestion.sql` entry from `schema_migrations`.
