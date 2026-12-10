# STS Fintech Development — Phase 0 Full-Workspace Audit Report

**Audit Date:** 2026-12-04  
**Workspace Root:** `/Users/stsfintech/Desktop/STS-Fintech-Development`  
**Audit Mode:** Phase 0 Read-Only Audit + Phase 0.5 Security & Foundation Fixes (`phase-0.5-fixes` branches in `ExpenseTrack`, `ExpenseTrack1`, and `STS-Fintech-AI-Financial-Intelligence`).

---

## 1. Executive Summary

- **Project Type:** Web SPA + Node.js API + Python ML Microservice (3 independent Git repositories; **not** a native Android app—`.idea/` metadata exists only at the workspace root).
- **Overall Stage:** **S2 — Partly Integrated**
  - Core manual ledger CRUD (`SegregationView`), auth/session cookies + CSRF, `Split & Collect`, `Goal Target`, `Financial Intelligence` analytics/charts, and `AI Financial Chatbot` persistence are backed by PostgreSQL (`ExpenseTrack1`).
  - However, **Bank Statement Upload** (`DashboardView.jsx`) is a **100% simulated client-side UI widget** (`setInterval` progress bar, zero file bytes sent or parsed, false `"256-Bit Bank-Grade Encryption"` and `"Password-protected bank statements are supported"` claims), 9 sidebar/settings modules rely exclusively on `localStorage` or static data (`UI ONLY`), 4 legacy backend endpoints (`/api/transactions`, `/api/categories`, `/api/accounts`, `/api/budgets`) query missing PostgreSQL tables, and the Python ML microservice test suite cannot run because `.venv` points to a stale pre-move interpreter path.
- **Audited Component Completion (32 audited modules/endpoints across Frontend, Node API, and Python ML):**
  - `DONE`: **11 / 32 (34.4%)**
  - `PARTIAL`: **7 / 32 (21.9%)**
  - `UI ONLY`: **9 / 32 (28.1%)**
  - `MISSING` / `BROKEN`: **4 / 32 (12.5%)**
  - `NOT VERIFIED`: **1 / 32 (3.1%)**
  - **Weighted Functional Completion:** `(11 + 0.5 × 7) / 32 =` **45.3%** (strictly `DONE`-only: **34.4%**).

---

## 2. Repository & Technology Inventory

| Repository | Stack & Entry Points | Git Branch / HEAD | Working Tree |
|---|---|---|---|
| `ExpenseTrack/` | React `18.3.1` + Vite `5.4.11` + Tailwind CSS `3.4.16` (`package.json`, `src/App.jsx`, `src/utils/apiClient.js`) | `main` @ `185a41a` | Clean |
| `ExpenseTrack1/` | Node.js Express `4.21.2` + PostgreSQL (`pg` `8.13.1`, `connect-pg-simple` `10.0.0`, `argon2`, `helmet`, `express-rate-limit`, `zod`, `openai` SDK for GroqCloud) (`server.js`, `db.js`) | `main` @ `032d2c4` | Clean |
| `STS-Fintech-AI-Financial-Intelligence/` | Python `3.9.6` + FastAPI (`ml/service/main.py`) + `scikit-learn` (`1.4.0–1.5.2`) + `pandas` / `numpy` / `joblib` + `psycopg2-binary` | `feature/step-7-3b-1-v2-models` @ `796a3a5` | Clean |

### Recent Git History & Observed Repo Divergence
- **`ExpenseTrack` (`main` @ `185a41a`):** Recent commits `185a41a`, `61b290e`, `846c8d7`, `86c693b`, `9de6253`, `ad8b8ff`, `ef22866`, `7c60d75`. Only `.env.example` is tracked.
- **`ExpenseTrack1` (`main` @ `032d2c4`):** Recent commits `032d2c4` (HEAD), `197ec07`, `3a9f428`, `952b1cd`, `702e11b`, `06fa53c`, `078cc00`, `7482010`. Tracks `.env.example`, `db.js.phase1-backup`, and `server.js.phase1-backup`.
- **`STS-Fintech-AI-Financial-Intelligence` (`feature/step-7-3b-1-v2-models` @ `796a3a5`):** Recent commits `796a3a5`, `e34608a`, `c3ebc43`, `195e4cf (main)`.
- **Frontend vs. Backend Divergence on Disk:** While `ExpenseTrack1` HEAD (`032d2c4`) implements `/api/ai/recurring-expenses`, `/api/ai/spending-anomalies`, `/api/ai/microservice/suggest-category`, and `sts_navigate_tab` chatbot actions, `ExpenseTrack` HEAD (`185a41a`) contains **zero references** to `suggest-category`, `recurring-expenses`, `spending-anomalies`, or `sts_navigate_tab`. All conclusions below strictly reflect the files currently on disk.

---

## 3. Build, Lint, and Test Verification (Actual Observed Output)

| Component | Command | Result | Exact Output / Notes |
|---|---|---|---|
| **Frontend Build** (`ExpenseTrack`) | `npm run build` | **PASS** (`exitCode: 0`) | Built in `4.65s`; `1,619` modules transformed; outputs `dist/assets/index-CpontrME.js 930.04 kB` (triggers Vite `>500 kB` chunk-size warning). |
| **Frontend Lint** (`ExpenseTrack`) | — | **MISSING** | No `lint` script in `ExpenseTrack/package.json` and no ESLint configuration in repo. |
| **Backend Syntax** (`ExpenseTrack1`) | `node --check server.js db.js routes/*.js services/*.js middleware/*.js` | **PASS** (`exitCode: 0`) | Zero syntax errors across all JS entry points, routes, services, and middleware. |
| **Backend Hermetic Tests** (`ExpenseTrack1`) | `node scripts/test_step2_6_provider_fallback.js` | **PASS** (`exitCode: 0`) | `10 passed, 0 failed` |
| **Backend Hermetic Tests** (`ExpenseTrack1`) | `node scripts/test_step2_7_category_suggestion.js` | **PASS** (`exitCode: 0`) | `8 passed, 0 failed` |
| **Backend Hermetic Tests** (`ExpenseTrack1`) | `node scripts/test_step2_9_conversational_recurring.js` | **PASS** (`exitCode: 0`) | `7 passed, 0 failed` |
| **Backend Hermetic Tests** (`ExpenseTrack1`) | `node scripts/test_step3_2_merchant_memory.js` | **PASS** (`exitCode: 0`) | `7 passed, 0 failed` |
| **Backend Integration Scripts** (`ExpenseTrack1`) | Remaining 14 scripts in `ExpenseTrack1/scripts/` (`test_isolation.js`, `test_phase5_master.js`, `test_milestone2_*`, `test_action_execution.js`, `test_step2_3_*`, etc.) | **NOT VERIFIED** | Require live PostgreSQL / running local server / LLM API keys; not executed in Phase 0. |
| **Python ML Tests** (`STS-Fintech-AI-Financial-Intelligence`) | `.venv/bin/pytest -q` | **FAIL** (`exitCode: 126`) | `bad interpreter: /Users/stsfintech/STS-Fintech-AI-Financial-Intelligence/.venv/bin/python3: No such file or directory` (`.venv` points to pre-move path). |
| **Python ML Tests (System)** (`STS-Fintech-AI-Financial-Intelligence`) | `python3 -m pytest -q` | **FAIL** (`exitCode: 1`) | `/usr/bin/python3` (`3.9.6`): `No module named pytest`. All `tests/*.py` and `ml/service/tests/*.py` remain `NOT VERIFIED`. |

---

## 4. Component Status Matrix (Evidence-Backed)

### 4.1 Frontend Screens, Modals, Navigation & Widgets (`ExpenseTrack/src/`)

| # | Component / Feature | Status | File Path & Code Evidence |
|---|---|---|---|
| 1 | Landing Page | **DONE** | `ExpenseTrack/src/components/LandingPage.jsx` — static marketing & navigation to `/login` / `/signup`. |
| 2 | Authentication (`/login`, `/signup`) | **DONE** | `ExpenseTrack/src/components/Auth.jsx`, `ExpenseTrack/src/utils/apiClient.js` — integrates `/api/auth/login`, `/api/auth/register`, `/api/auth/csrf`, `/api/auth/me` with `credentials: 'include'` and CSRF token header. |
| 3 | Dashboard — Statement Upload Card | **UI ONLY** | `ExpenseTrack/src/components/DashboardView.jsx` (`L80–L152`, `L406–L585`) — fake `setInterval` progress (`10%→100%` in ~720ms), `.pdf,.csv` only, single file only, zero backend upload, zero 25MB enforcement, zero password prompt. |
| 4 | Dashboard — Manual Quick Highlights Card | **PARTIAL** | `ExpenseTrack/src/components/DashboardView.jsx` (`L157–L300`) — fetches `/api/segregation?type=bill`, `/api/wallets`, `/api/splits/groups`, but falls back to `localStorage` (`sts_bills`, `sts_splits`, `sts_goals`) and relies on `youOwe`/`owedToYou` field assumptions. |
| 5 | Segregation Ledger & CRUD Modals | **PARTIAL** | `ExpenseTrack/src/components/SegregationView.jsx`, `AddIncomeModal.jsx`, `EditIncomeModal.jsx` — CRUD against `/api/segregation` is DB-backed; however, Smart SMS Parser (`SegregationView.jsx` `L140–L365`) uses client-side regex only, silently invents fake local IDs (`sms-${Date.now()}`) on API failure (`L345–L360`), and is not wired to `/api/ai/microservice/suggest-category` on HEAD. |
| 6 | Financial Intelligence Dashboard | **PARTIAL** | `ExpenseTrack/src/components/FinancialIntelligenceView.jsx` + `FinancialSummaryCards.jsx`, `SpendingCategoryBreakdown.jsx`, `FinancialTrendSection.jsx`, `FinancialComparison.jsx`, `FinancialInsights.jsx`, `FinancialPeriodFilter.jsx` — reads `/api/ai/analytics`, `/api/ai/comparison/*`, `/api/ai/insights`; `FinancialSummaryCards.jsx` keeps `localStorage` fallback; backend `/api/ai/recurring-expenses` and `/api/ai/spending-anomalies` have no mounted UI cards on HEAD. |
| 7 | AI Financial Chatbot | **PARTIAL** | `ExpenseTrack/src/components/AIFinancialChatbot.jsx` — integrates `/api/ai/health`, `/api/ai/conversations`, `/api/ai/chat`, and voice STT/TTS; lacks rich rendering for structured `recurring_expenses` / `spending_variance` cards or `sts_navigate_tab` deep-links on HEAD. |
| 8 | Split & Collect | **DONE** | `ExpenseTrack/src/components/SplitAndCollectPlaceholder.jsx` — backed by `/api/splits/*` PostgreSQL tables (`split_groups`, `split_group_members`, `split_expenses`, `split_expense_shares`, `split_settlements`), with minor `localStorage` (`sts_participant_phones`) metadata. |
| 9 | Goal Target | **DONE** | `ExpenseTrack/src/components/GoalTargetView.jsx` — backed by `/api/wallets` & `goal_wallets` PostgreSQL tables. |
| 10 | Bills & Reminders | **PARTIAL** | `ExpenseTrack/src/components/BillsAndRemindersView.jsx` — fetches/creates bills via `/api/segregation?type=bill`, but `"All clear"` state persists only in `localStorage` (`sts_reminders_cleared`). |
| 11 | Wallets / Bank Accounts | **UI ONLY** | `ExpenseTrack/src/components/WalletsView.jsx` (`L58–L165`) — stores unmasked bank account numbers and IFSC codes in `localStorage` (`sts_bank_accounts`); never calls `/api/accounts` or PostgreSQL. |
| 12 | Income Streams | **UI ONLY** | `ExpenseTrack/src/components/IncomeStreamsView.jsx` — renders static benchmark rates + optional external bullion/metals fetches; zero user ledger or DB integration. |
| 13 | Live Worth | **UI ONLY** | `ExpenseTrack/src/components/LiveWorthView.jsx` — stores assets/liabilities solely in `localStorage` (`sts_live_worth_*`). |
| 14 | Organisation Maintainer | **UI ONLY** | `ExpenseTrack/src/components/OrganisationMaintainer.jsx` — stores members/roles solely in `localStorage` (`sts_org_members`). |
| 15 | Rewards | **UI ONLY** | `ExpenseTrack/src/components/Rewards.jsx`, `ExpenseTrack/src/context/RewardContext.jsx` — points/tier state persisted solely in `localStorage` (`sts_rewards_v1`). |
| 16 | Wealth Academy | **UI ONLY** | `ExpenseTrack/src/components/WealthAcademyView.jsx` — hardcoded `INITIAL_COURSES` static content. |
| 17 | Subscription Plans & Tier Gating | **UI ONLY** | `ExpenseTrack/src/components/SubscriptionPlansView.jsx` (`L31–L90`), `Sidebar.jsx`, `App.jsx` — stores plan in `localStorage` (`sts_active_subscription`); client-only gating with zero server verification. |
| 18 | Contact Us | **UI ONLY** | `ExpenseTrack/src/components/ContactUsView.jsx` — `setTimeout` generating fake `STS-XXXXXX` ticket IDs; no backend ticket API. |
| 19 | Settings (Profile, Theme, Language) | **UI ONLY** | `ExpenseTrack/src/components/Settings.jsx` (`L283–L512`) — saves profile edits (including plaintext `password`) to `localStorage` (`sts_user`) with zero `/api/auth` or `/api/users` backend call; theme/language also `localStorage`-only. |
| 20 | Right Utility Dock & Drawer | **PARTIAL** | `ExpenseTrack/src/components/RightUtilityDock.jsx`, `SlideOverUtilityDrawer.jsx` — Calendar tab queries `/api/segregation?type=bill` (with `DEFAULT_BILLS` seed), while Calculator and Notes tabs are `localStorage`-only. |

### 4.2 Backend APIs & Microservices (`ExpenseTrack1/` & `STS-Fintech-AI-Financial-Intelligence/`)

| # | Service / Endpoint Group | Status | File Path & Code Evidence |
|---|---|---|---|
| 21 | Auth, Sessions & CSRF (`/api/auth/*`) | **DONE** | `ExpenseTrack1/routes/auth.routes.js`, `middleware/auth.js`, `middleware/csrf.js`, `middleware/rateLimit.js` — `argon2id` hashing, PG-backed `user_sessions`, `timingSafeEqual` CSRF validation, rate limiting. |
| 22 | Core Ledger, Wallets & Summary (`/api/payments`, `/api/segregation`, `/api/finance-records`, `/api/wallets`, `/api/goal-wallets`, `/api/dashboard/summary`) | **DONE** | `ExpenseTrack1/server.js`, `ExpenseTrack1/db.js` — PostgreSQL-backed, `authenticate` middleware, `WHERE user_id = $1` scoped, `NUMERIC(12,2)` DB columns (converted via `parseFloat` in JSON responses). Note: `POST /api/segregation` dual-writes to `finance_records`. |
| 23 | Split & Collect API (`/api/splits/*`) | **DONE** | `ExpenseTrack1/routes/splits.routes.js` — PG-backed with `verifyGroupAccess` membership enforcement. |
| 24 | AI Analytics, Comparison, Recurring & Variance (`/api/ai/analytics`, `/insights`, `/comparison/*`, `/recurring-expenses`, `/spending-anomalies`) | **DONE** | `ExpenseTrack1/routes/ai.routes.js`, `services/aiAnalytics.service.js`, `services/recurringExpense.service.js`, `services/spendingAnomaly.service.js` — deterministic PG queries scoped by `user_id`. |
| 25 | AI Chatbot & Action Execution (`/api/ai/chat`, `/conversations`, `/actions/*`, `/health`) | **DONE** | `ExpenseTrack1/routes/ai.routes.js`, `services/aiChatbot.service.js` — GroqCloud/OpenAI tool-calling + fallback logic + PG `ai_conversations` / `ai_chat_messages` persistence. |
| 26 | AI Category Suggestion & Merchant Memory (`/api/ai/microservice/*`) | **DONE** | `ExpenseTrack1/routes/aiMicroservice.routes.js` — `stripPiiFromDescription`, `segregation`-only `WHERE user_id = $1` merchant history lookup, HMAC-signed Python ML fallback (`test_step2_7` 8/8 & `test_step3_2` 7/7 passing). |
| 27 | Legacy Transaction/Category/Account/Budget Routes (`/api/transactions`, `/api/categories`, `/api/accounts`, `/api/budgets`) | **MISSING / BROKEN** | `ExpenseTrack1/server.js` (`L947–L1182`) — queries `transactions`, `categories`, `accounts`, and `budgets` tables which **do not exist** in `ExpenseTrack1/db.js` or `ExpenseTrack1/migrations/` (only an incompatible corporate `transactions` table exists in `STS-Fintech-AI-Financial-Intelligence/database/schema.sql`). Calling these routes returns HTTP `500` relation-does-not-exist errors. |
| 28 | Bank Statement Upload, Parsing & Job API (`/api/statements/*`) | **MISSING** | Zero upload routes, multipart middleware (`multer`/`busboy`), PDF/OCR/CSV/Excel parsers, or job tracking exist in `ExpenseTrack1/`. |
| 29 | Bank Statement DB Schema (`bank_accounts`, `statement_files`, `recurring_series`, `category_rules`, `bank_layouts`, `import_jobs`) | **MISSING** | Absent from `ExpenseTrack1/db.js` and `ExpenseTrack1/migrations/`. |
| 30 | Fixed vs. Additional Auto-Classification & Recurring Detection for Imported Statements | **MISSING** | `recurringExpense.service.js` detects recurring obligations on existing `segregation` rows, but there is no statement ingestion pipeline, fixed-income salary detector, or rule-based/ML monthly expense classifier for imported rows. |
| 31 | ML Microservice FastAPI Endpoints (`ml/service/main.py`) | **NOT VERIFIED** | `STS-Fintech-AI-Financial-Intelligence/ml/service/main.py` — code implements `/health/live`, `/internal/v2/health`, `/models/status`, `/classify`, `/anomaly/score`, `/forecast`, `/budget/predict`, `/internal/v1/personal/classify` with HMAC-SHA256 auth and artifact SHA-256 verification, but runtime/tests could not execute due to broken `.venv`. |
| 32 | Frontend ESLint / Code Quality Tooling | **MISSING** | `ExpenseTrack/package.json` defines `dev`, `build`, `preview` only; no linter configured. |

---

## 5. End-to-End Trace: Bank Statement Upload & Encryption Claim

1. **File Selection (`DashboardView.jsx` `L446–L452`):**
   - `<input type="file" accept=".pdf,.csv" />` has **no `multiple` attribute** (user cannot upload 11–12 monthly files together).
   - Rejects **photos** (`JPG`, `PNG`, `HEIC`), **Excel** (`XLS`, `XLSX`), and **scanned PDFs** have no OCR path.
2. **Client Validation (`validateAndProcessFile`, `L80–L112`):**
   - Checks only `fileName.endsWith('.pdf' | '.csv')`.
   - **25MB limit is NOT enforced** despite UI text `"up to 25MB"` (`L479`).
   - **Magic bytes are NOT checked** (renaming any file to `.pdf` or `.csv` passes).
3. **Simulated Processing (`L98–L111`):**
   - Runs a local `setInterval(..., 180)` incrementing `uploadProgress` by `+25` from `10` to `100` (~720 ms).
   - **Zero network request** is made (`apiClient` / `fetch` is never called for statement upload).
   - **Zero parsing, zero deduplication, zero bank/month detection, and zero PostgreSQL persistence** occur.
   - Always displays `"Statement parsed successfully! Ready for ledger synchronization."` (`L534`). Clicking `"View Extracted Ledger"` (`L551`) merely switches the active tab to `segregation`.
4. **Password-Protected PDFs (`L484`):**
   - UI advertises `"Password-protected bank statements are supported"`, but **no password input modal or PDF decryption routine exists anywhere in frontend or backend**.
5. **Audit of `"256-Bit Bank-Grade Encryption"` Claim (`L579`):**
   - **FALSE / UNVERIFIED ON DISK.** No client-side WebCrypto AES-256-GCM encryption, no server-side AES-256-GCM encrypted blob storage, and no KMS/envelope key management exist for uploaded statements. The file never leaves browser memory. (PostgreSQL connection SSL in `ExpenseTrack1/db.js` `L9–L13` applies only to remote `DATABASE_URL` transport, not file/column AES-256 encryption.)

---

## 6. Security & Privacy Audit

### 6.1 Authentication & Session Management
- **Backend (`ExpenseTrack1`):** Solid session architecture—`argon2id` (`auth.routes.js`), `express-session` persisted in PostgreSQL `user_sessions` (`httpOnly: true`, `sameSite: 'lax'`, `secure` in production), `crypto.timingSafeEqual` CSRF protection (`middleware/csrf.js`), `helmet`, and endpoint rate limiting (`middleware/rateLimit.js`).
- **Findings:**
  1. **Legacy plaintext password fallback (`auth.routes.js` `L154–L160`):** If `user.password_hash` does not start with `$argon2`, login performs `user.password_hash === parsed.data.password` plaintext comparison.
  2. **Plaintext password & hardcoded default in `localStorage` (`ExpenseTrack/src/components/Settings.jsx` `L290–L302`, `L471–L505`):** `Settings.jsx` initializes default fallback credentials (`'santhosh.stsfintech@gmail.com'` + hardcoded default password literal `[REDACTED]`) and `handleSaveProfile` writes `password` in plaintext into `localStorage.getItem('sts_user')` without calling any backend API.
  3. **Client-side Subscription Gating (`SubscriptionPlansView.jsx`, `Sidebar.jsx`, `App.jsx`):** Plan tier (`sts_active_subscription`) lives entirely in `localStorage` and can be trivially forged via DevTools; backend routes do not verify subscription tier.

### 6.2 Multi-User Data Isolation
- **Verified Isolated:** Core PG endpoints (`/api/segregation`, `/api/finance-records`, `/api/wallets`, `/api/goal-wallets`, `/api/payments`, `/api/splits/*`, `/api/ai/*`, `/api/ai/microservice/suggest-category`) enforce `authenticate` and filter queries by `req.user.id` (`WHERE user_id = $1`).
- **Risks:**
  1. **Cross-user `localStorage` leakage on shared browsers:** `DashboardView.jsx`, `WalletsView.jsx`, `LiveWorthView.jsx`, `Settings.jsx`, `Rewards.jsx`, `BillsAndRemindersView.jsx`, and `FinancialSummaryCards.jsx` read/write global un-namespaced `localStorage` keys (`sts_bank_accounts`, `sts_bills`, `sts_user`, etc.) rather than keying by user ID or clearing all keys on logout.
  2. **Unmasked Bank Account Storage (`WalletsView.jsx`):** Stores full raw bank account numbers and IFSC codes in browser `localStorage` (`sts_bank_accounts`).

### 6.3 Secrets, `.gitignore`, `.aiexclude`, and Backup Files
- `.env` is listed in `.gitignore` across all 3 repos and is **not tracked** in Git history/index.
- **Missing protections:**
  1. **No `.aiexclude` file** exists in workspace root or any of the 3 repos (needed before uploading real user bank statements / `sample-data/` so AI assistants never ingest raw statements or `.env`).
  2. **Missing statement/sample-data ignore rules:** `ExpenseTrack/.gitignore` and `ExpenseTrack1/.gitignore` do not exclude `uploads/`, `statements/`, `sample-data/`, or `*.pdf`/`*.csv`/`*.xlsx` test fixtures.
  3. **Tracked backup files in `ExpenseTrack1`:** `db.js.phase1-backup` and `server.js.phase1-backup` are committed in Git.

### 6.4 Upload Safety
- **Non-existent (`MISSING`):** No server-side multipart parser, file-size cap (`25MB`), magic-byte MIME verification, filename sanitization, PDF password-in-memory unlocking (zero password logging/persistence), zip/bomb or formula-injection (`CSV =cmd`) sanitization, or virus/macro protection exists.

### 6.5 PII in Logs
- `ExpenseTrack1/routes/aiMicroservice.routes.js` sanitizes identifiers (`SAFE_IDENTIFIER_REGEX`) and strips PII (`stripPiiFromDescription`) before ML inference.
- `ExpenseTrack1/server.js` request logger logs only `${req.method} ${req.url}` (low PII risk).
- **Caution:** `ExpenseTrack1/server.js`, `routes/ai.routes.js`, and `routes/auth.routes.js` log raw `err.message` / CSRF session error objects (`console.error(..., err.message)`). New statement ingestion routes must avoid logging raw statement text, account numbers, filenames, or PDF passwords in error handlers.

---

## 7. Prioritized "Not Done" Backlog (Aligned with Master Plan Phases 1–7)

1. **P0 — Repo Hygiene, `.aiexclude` & Python `.venv` Repair (Phase 1):**
   - Add `.aiexclude` and update `.gitignore` across repos to block `.env`, `sample-data/`, `uploads/`, and statement artifacts from Git and AI indexing.
   - Recreate/repair `STS-Fintech-AI-Financial-Intelligence/.venv` and verify Python `pytest` passes; verify Node integration tests against local PostgreSQL.
2. **P0 — Bank Statement Database Schema & Security Foundation (Phase 2):**
   - Design and migrate user-isolated tables (`bank_accounts`, `statement_files` with SHA-256 dedup & metadata, `import_jobs`, `recurring_series`, `category_rules`, `bank_layouts`, plus statement linkage & dedup fingerprint on ledger rows) using `NUMERIC(12,2)` (never float math for money).
   - Remove false `"256-Bit Bank-Grade Encryption"` UI copy until/unless real encryption is implemented, or implement real AES-256-GCM at-rest storage/ephemeral zero-retention memory processing.
3. **P0 — Real Multi-Format Statement Extraction Engine (Phase 3):**
   - Build server-side ingestion supporting up to 12 files, **CSV**, **Excel (`.xls`/`.xlsx`)**, **text PDF**, **scanned PDF (OCR)**, **photos (`JPG`/`PNG`/`HEIC`)**, and **password-protected PDFs** (prompted in memory, never logged or stored).
   - Enforce magic-byte validation, 25MB size cap, CSV formula-injection neutralization, duplicate-statement and duplicate-transaction detection, and month-wise extraction accuracy checks (debit/credit balance reconciliation).
4. **P1 — Month-Wise Storage & Fixed vs. Additional Income/Expense Intelligence (Phase 4):**
   - Persist extracted rows month-wise per user/bank account (`statement_month`, `bank_account_id`, `transaction_fingerprint`).
   - Implement recurring fixed-income detection (large recurring monthly credit from same source vs. additional income) and fixed vs. additional expense classification using transaction history + descriptions + ML classifier.
5. **P1 — Spending Intelligence, Upload UI & Review Workflow (Phase 5):**
   - Replace the fake `DashboardView.jsx` uploader with multi-file upload, password prompt when encrypted, job progress polling, extraction preview/correction, month coverage grid (e.g., 11/12 months), and real `"Where the Money Goes"` spending breakdown.
6. **P2 — Remediate Existing Security & Persistence Gaps (Phase 6):**
   - Fix `Settings.jsx` plaintext `localStorage` password + connect to backend profile API; replace `WalletsView.jsx` `localStorage` bank storage with masked PostgreSQL `bank_accounts`; remove or fix broken `/api/transactions`, `/api/categories`, `/api/accounts`, `/api/budgets` routes; add ESLint to `ExpenseTrack`.
7. **P2 — End-to-End Verification & Fixture Benchmarks (Phase 7):**
   - Run full regression tests across PDF, scanned PDF, photo, CSV, Excel, password-protected PDF, and multi-month 11–12 statement aggregation scenarios.

---

## 8. Phase 0.5 Security & Foundation Fixes (Completed on `phase-0.5-fixes`)

**Branches Created (Not pushed or merged):** `phase-0.5-fixes` in `ExpenseTrack`, `ExpenseTrack1`, and `STS-Fintech-AI-Financial-Intelligence`.

### 8.1 Summary of Implemented Fixes (Tasks 1–7)
1. **AI & Git Safety (Task 1):**
   - Added `.aiexclude` in `ExpenseTrack/`, `ExpenseTrack1/`, and `STS-Fintech-AI-Financial-Intelligence/` covering `.env*` (allowing `!.env.example`), keys/certificates (`*.pem`, `*.key`, `*.crt`, `*.p12`, `*.pfx`, `*.jks`, `secrets/`), real bank statements (`sample-data/`, `uploads/`, `statements/`, `bank-statements/`, `ml/data/personal/real/`, `*.pdf`, `*.xlsx`, `*.xls`, `*.heic`), and database dumps (`*.dump`, `*.sql.dump`, `*.bak`, `*.backup`, `*.phase1-backup`).
   - Updated `.gitignore` in all 3 repositories with matching rules (preserving `!.env.example` and ignoring `.venv.broken/` in the ML repo).
   - **Git History Secret Scan (Commits & File Names Only):**
     - `ExpenseTrack`: zero `.env`, keys, or secret patterns found in Git history.
     - `STS-Fintech-AI-Financial-Intelligence`: zero `.env`, keys, or live secrets found in Git history (only synthetic training/test CSVs under `ml/data/` and `data/`).
     - `ExpenseTrack1`: zero `.env` or live API keys found; commit `752fe58` tracked backup files `db.js.phase1-backup` and `server.js.phase1-backup`, and commits `647d271` (`scripts/test_milestone2_groq.js`), `39682c6` / `c21e311` (`.env.example`), `048cdd9` (`.github/workflows/ci.yml`), `e687676` / `da015bd` (`.github/workflows/main.yml`) contain placeholder `localhost`/dummy test PostgreSQL URLs only.
2. **Password Storage & Secure Password Change API (Task 2):**
   - Audited every `sts_user` reader/writer (`App.jsx`, `Settings.jsx`, `utils/api.js`, `SplitAndCollectPlaceholder.jsx`). Confirmed login relies strictly on server-side PostgreSQL sessions (`/api/auth/login` + `/api/auth/me`), not `sts_user.password`.
   - Added startup & storage sanitization in `ExpenseTrack/src/App.jsx` (`sanitizeLegacyStorageOnStartup`, `sanitizeUserForStorage`) to immediately strip any stored `password` / `password_hash` / `passwordHash` from `localStorage` (`sts_user`).
   - Removed password storage, plaintext password reveal, `"256-Bit Encrypted"` label, and hardcoded default password from `ExpenseTrack/src/components/Settings.jsx`; added a server-verified **Account Security & Password** form calling `POST /api/auth/change-password`.
   - Verified `ExpenseTrack1/routes/auth.routes.js` stores salted `argon2id` hashes on registration, upgraded legacy non-`$argon2` login verification to re-hash to `argon2id` upon valid login, and implemented `POST /api/auth/change-password` (`authenticate` + CSRF + rate limit + Zod `min(12)` policy + current password verification + `argon2id` re-hash + session & CSRF rotation).
3. **Bank Details Sanitization (`WalletsView.jsx` — Task 3):**
   - Updated `ExpenseTrack/src/components/WalletsView.jsx` (and `App.jsx` startup migration) to migrate any existing `sts_bank_accounts` entries in `localStorage` to retain **`last4` only** (stripping full `accountNumber`).
   - New accounts validate full account number in memory and persist only `last4`. Updated `"256-Bit Masked Encrypted Vault"` label to `"Last 4 Digits Stored Only"`.
   - **Feature Note:** No backend or payment feature uses `sts_bank_accounts`. Within `WalletsView.jsx` itself, the card `"Copy"` button and `"Edit Account"` modal previously used `acc.accountNumber`; updated Copy to copy the masked reference (`•••• •••• •••• <last4>`) and Edit to keep existing `last4` unless a new account number is entered.
4. **Upload Screen Disabled Honestly (`DashboardView.jsx` — Task 4):**
   - Removed simulated `setInterval` upload progress and fake success/ledger states in `ExpenseTrack/src/components/DashboardView.jsx`.
   - Disabled the upload dropzone/file input with a `"Coming soon"` badge/notice.
   - Removed all 4 unverified claims: `"256-Bit Bank-Grade Encryption"`, `"100% Confidential"`, `"Password-protected bank statements are supported"`, and `"Automated transaction extraction for all recognized banks"`.
5. **Broken Routes Audit (`/api/transactions`, `/api/categories`, `/api/accounts`, `/api/budgets` — Task 5, Pending User Decision):**
   - **Frontend callers:** **0** callers across `ExpenseTrack/src/`.
   - **Backend test callers:** `ExpenseTrack1/scripts/test_isolation.js`, `test_phase3_frontend_flow.js`, and `test_phase5_master.js` only.
   - **Working expense source of truth:** `segregation` table in `ExpenseTrack1/db.js` (used by `SegregationView.jsx`, `BillsAndRemindersView.jsx`, `RightUtilityDock`, `aiAnalytics.service.js`, `aiChatbot.service.js`, `recurringExpense.service.js`, `spendingAnomaly.service.js`, `aiMicroservice.routes.js`). Note: `server.js` currently dual-writes `segregation` and `finance_records`, and `db.js` also creates `bills`, `wallets`, `goal_wallets`, `goal_targets`, and `expenses`.
   - **Recommendation:** **Remove** all 4 broken route groups (`/api/transactions`, `/api/categories`, `/api/accounts`, `/api/budgets`) and update the 3 legacy test scripts (`test_isolation.js`, `test_phase3_frontend_flow.js`, `test_phase5_master.js`) to test `/api/segregation` (and consolidate `finance_records` / `expenses` / `bills` so `segregation` + future statement tables serve as the single source of truth). *Held without deletion pending user decision.*
6. **Python Service `.venv` Repair & Pytest Verification (Task 6):**
   - Renamed broken `.venv` → `.venv.broken` (kept on disk, excluded in `.gitignore`).
   - Created a new `.venv` using `/opt/homebrew/bin/python3.12` (`Python 3.12.16` — already installed; no user install required) and installed `requirements.txt`, `ml/service/requirements.txt`, `pytest>=8.0.0`, and `httpx`.
   - Ran `.venv/bin/pytest -q tests/ ml/service/tests/` → **324 passed, 0 failed** (`66.33s`).
7. **Backend Test Matrix & Isolated Local Test Run (Task 7):**
   - Created isolated local test DB `sts_fintech_test` (existing `sts_fintech` and `sts_fintech1` databases were untouched).
   - **Safe & Updated Integration Suites Passed Against `sts_fintech_test` (using `:5055` ephemeral server):**
     - `test_isolation.js`: **11/11 passed** (migrated to `/api/segregation`)
     - `test_phase3_frontend_flow.js`: **6/6 (A–F) passed** (migrated to `/api/segregation`)
     - `test_phase4_split_collect.js`: **10/10 passed**
     - `test_phase5_master.js`: **7/7 sections passed** (migrated to `/api/segregation`)
     - `test_step2_6_provider_fallback.js`: **10 passed, 0 failed**
     - `test_step2_7_category_suggestion.js`: **8 passed, 0 failed**
     - `test_step2_9_conversational_recurring.js`: **7 passed, 0 failed**
     - `test_step3_2_merchant_memory.js`: **7 passed, 0 failed**
     - `test_step2_2_conversational_analytics.js`: **10 passed, 0 failed**
     - `test_transaction_intent_detection.js`: **25 passed, 0 failed**
     - `test_action_execution.js`: **39 passed, 0 failed**
     - `test_step2_3_recurring_expenses.js`: **51 passed, 0 failed**
     - `test_step2_3_personal_anomaly.js`: **58 passed, 0 failed**
     - `POST /api/auth/change-password` integration check: **6 passed, 0 failed**
   - **Part A Route & Repo Cleanup (Completed on `phase-0.5-fixes`):**
     - Removed broken routes (`/api/transactions`, `/api/categories`, `/api/accounts`, `/api/budgets`) from `ExpenseTrack1/server.js`.
     - Untracked `db.js.phase1-backup` and `server.js.phase1-backup` from Git (`git rm --cached`).
   - **Pre-Existing Test Failure / Remaining Live-LLM Scripts:**
     - `test_milestone2_analytics.js`: failed at `TEST 3 & 4` (`assert.ok(mJson.summary.savingsRate > 0)`) on `2026-12-04` because `fiveDaysAgo`/`twentyDaysAgo` fixtures landed in November, leaving `currentMonth` (Dec) with ₹0 income and ₹3,500 expense.
     - `test_milestone2_chatbot.js`, `test_milestone2_groq.js`, `test_milestone2_ollama.js`, `test_milestone2_step5_frontend_integration.js`: require live Groq/Ollama LLM inference.

### 8.2 Open Issues (Awaiting User Approval Before Part B / Phase 1)
- **Risk Found — Removed `Settings.jsx` Hardcoded Default Password in Git History:** Found in `ExpenseTrack` commit history (`0b1e0f7`..`main` in `src/components/Settings.jsx`). **0** matches in `ExpenseTrack1`, `STS-Fintech-AI-Financial-Intelligence`, current seed/test files, or any local PostgreSQL `users` table.
- **Risk Found — Legacy Non-Argon2 Accounts & Plaintext Login Branch:** `ExpenseTrack1/routes/auth.routes.js` still accepts direct plaintext `user.password_hash === parsed.data.password` for any non-`$argon2` account. Audit across local DBs found `sts_fintech` has **4** `plaintext_or_other` accounts out of 112 (`id=1 demo@stsfintech.com`, `id=165 real_test_1794301118433@stsfintech.com`, `id=166 real_test_1794301132690@stsfintech.com`, `id=250 conv_step2_2_1795668294353@stsfintech.com`), while `sts_fintech1` (1/1) and `sts_fintech_test` (4/4) are 100% `argon2id`. Awaiting approval to force password reset / deactivation for those 4 accounts and remove the non-`$argon2` login path.
- **Deferred (`NOT NOW` — must fix before release):** Server-side subscription plan gating (currently `localStorage` only in `SubscriptionPlansView.jsx` / `App.jsx` / `Sidebar.jsx`), ESLint setup in `ExpenseTrack`, and Vite JS bundle splitting (`931.94 kB`).


