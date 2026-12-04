#!/usr/bin/env node
/**
 * STS FINTECH PRIVATE LIMITED
 * Phase 1 Verification Suite:
 * 1. Asia/Kolkata (IST) Date Semantics, Month-End & Year-End Boundaries
 * 2. Migration 006 Data Model Invariants (bank_accounts, photo grouping,
 *    one-time posting, two-way link integrity, generated statement_month,
 *    neutral flow_type non-inflation, witness preservation, down-migration guard)
 */

require('dotenv').config();
const assert = require('assert');
const crypto = require('crypto');
const pool = require('../db');
const { assertTestDatabase, createRandomArgon2Hash } = require('./testDbGuard');
const {
  getIstTodayString,
  getIstCurrentTimeString,
  getIstCalendarParts,
  formatCalendarDate,
  addCalendarDays,
  getMonthAndPreviousMonthBounds,
} = require('../utils/istDate');
const { getDateBoundaries } = require('../services/financialTools.service');
const { validateCalendarDate } = require('../services/transactionIntent.service');
const aiIntelligence = require('../services/aiIntelligence.service');
const { detectRecurringExpenses } = require('../services/recurringExpense.service');
const { getRecentSpendingVariance } = require('../services/personalAnomaly.service');
const { runDown, runUp } = require('./migrate');

async function main() {
  await assertTestDatabase(pool);
  console.log('=== PHASE 1 IST DATE & SCHEMA VERIFICATION ===\n');

  let userAId = null;
  let userBId = null;

  try {
    // -----------------------------------------------------------------------
    // PART 1: Pure Asia/Kolkata Date & Month-End / Year-End Boundary Unit Tests
    // -----------------------------------------------------------------------
    console.log('▶ [1/6] Testing Asia/Kolkata midnight, month-end, leap-year & year-end boundaries...');

    // 2026-12-31T18:45:00.000Z === 2027-01-01 00:15:00 Asia/Kolkata
    const newYearIstMidnight = new Date('2026-12-31T18:45:00.000Z');
    assert.strictEqual(getIstTodayString(newYearIstMidnight), '2027-01-01');
    assert.strictEqual(getIstCurrentTimeString(newYearIstMidnight), '00:15');
    assert.deepStrictEqual(getIstCalendarParts(newYearIstMidnight), {
      year: 2027,
      month: 1,
      day: 1,
      dateStr: '2027-01-01',
    });

    const nyCurrentMonth = getDateBoundaries('currentMonth', null, null, newYearIstMidnight);
    assert.strictEqual(nyCurrentMonth.startDate, '2027-01-01');
    assert.strictEqual(nyCurrentMonth.endDate, '2027-01-01');
    assert.ok(nyCurrentMonth.startDate <= nyCurrentMonth.endDate);

    const nyYearly = getDateBoundaries('yearly', null, null, newYearIstMidnight);
    assert.deepStrictEqual(nyYearly, { startDate: '2027-01-01', endDate: '2027-12-31' });

    const nyTodayVal = validateCalendarDate('today', { now: newYearIstMidnight });
    const nyYesterdayVal = validateCalendarDate('yesterday', { now: newYearIstMidnight });
    assert.strictEqual(nyTodayVal.date, '2027-01-01');
    assert.strictEqual(nyYesterdayVal.date, '2026-12-31');

    // 2026-01-31T18:40:00.000Z === 2026-02-01 00:10:00 Asia/Kolkata (month-end rollover)
    const monthEndIst = new Date('2026-01-31T18:40:00.000Z');
    assert.strictEqual(getIstTodayString(monthEndIst), '2026-02-01');
    assert.strictEqual(addCalendarDays('2026-02-01', -1), '2026-01-31');
    assert.strictEqual(addCalendarDays('2026-12-31', 1), '2027-01-01');

    // Leap Feb vs non-leap Feb & Jan -> Dec rollback
    assert.deepStrictEqual(getMonthAndPreviousMonthBounds(2027, 1), {
      monthStart: '2027-01-01',
      monthEnd: '2027-01-31',
      prevMonthStart: '2026-12-01',
      prevMonthEnd: '2026-12-31',
      totalDaysInMonth: 31,
    });
    assert.deepStrictEqual(getMonthAndPreviousMonthBounds(2024, 3), {
      monthStart: '2024-03-01',
      monthEnd: '2024-03-31',
      prevMonthStart: '2024-02-01',
      prevMonthEnd: '2024-02-29',
      totalDaysInMonth: 31,
    });
    assert.deepStrictEqual(getMonthAndPreviousMonthBounds(2026, 3), {
      monthStart: '2026-03-01',
      monthEnd: '2026-03-31',
      prevMonthStart: '2026-02-01',
      prevMonthEnd: '2026-02-28',
      totalDaysInMonth: 31,
    });

    // pg local-midnight Date object must format without UTC -1 day shift
    const pgLocalDate = new Date(2026, 11, 31, 0, 0, 0); // 2026-12-31 00:00 local
    assert.strictEqual(formatCalendarDate(pgLocalDate), '2026-12-31');
    console.log('  ✔ IST midnight, month-end, leap-year & year-end helpers passed.\n');

    // -----------------------------------------------------------------------
    // Setup 2 Isolated Test Users
    // -----------------------------------------------------------------------
    const pwHash = await createRandomArgon2Hash();
    const uARes = await pool.query(
      `INSERT INTO users (name, full_name, email, password_hash, role, is_active)
       VALUES ($1, $1, $2, $3, 'finance_member', TRUE) RETURNING id;`,
      ['Phase1 User A', `phase1_a_${Date.now()}@stsfintech.test`, pwHash]
    );
    const uBRes = await pool.query(
      `INSERT INTO users (name, full_name, email, password_hash, role, is_active)
       VALUES ($1, $1, $2, $3, 'finance_member', TRUE) RETURNING id;`,
      ['Phase1 User B', `phase1_b_${Date.now()}@stsfintech.test`, pwHash]
    );
    userAId = uARes.rows[0].id;
    userBId = uBRes.rows[0].id;

    // -----------------------------------------------------------------------
    // PART 2: Month-End & Year-End DB Analytics Integration
    // -----------------------------------------------------------------------
    console.log('▶ [2/6] Testing DB analytics across Dec 31 -> Jan 1 year rollover & Feb 29 leap...');
    await pool.query(
      `INSERT INTO segregation (user_id, type, name, amount, date, category, source_type)
       VALUES
         ($1, 'fixed_income', 'Dec Salary', 80000.00, '2026-12-31', 'Salary', 'manual'),
         ($1, 'additional_expense', 'Dec Year-End Dinner', 4000.00, '2026-12-31', 'Food & Dining', 'manual'),
         ($1, 'additional_expense', 'Jan Day-1 Coffee', 300.00, '2027-01-01', 'Food & Dining', 'manual'),
         ($1, 'additional_expense', 'Leap Day Taxi', 650.00, '2024-02-29', 'Operations & Travel', 'manual');`,
      [userAId]
    );

    // Check generated statement_month & flow classification backfill/sync on segregation
    const segMetaRes = await pool.query(
      `SELECT name, date::text AS d, statement_month, flow_type, flow_nature, excluded_from_totals
       FROM segregation WHERE user_id = $1 ORDER BY date ASC, id ASC;`,
      [userAId]
    );
    assert.strictEqual(segMetaRes.rows[0].statement_month, '2024-02');
    assert.strictEqual(segMetaRes.rows[1].statement_month, '2026-12');
    assert.strictEqual(segMetaRes.rows[1].flow_type, 'income');
    assert.strictEqual(segMetaRes.rows[1].flow_nature, 'fixed');
    assert.strictEqual(segMetaRes.rows[1].excluded_from_totals, false);
    assert.strictEqual(segMetaRes.rows[3].statement_month, '2027-01');

    const cmpYearEnd = await aiIntelligence.getMonthlyComparison(userAId, '2027-01-01');
    assert.strictEqual(cmpYearEnd.currentPeriod.startDate, '2027-01-01');
    assert.strictEqual(cmpYearEnd.currentPeriod.endDate, '2027-01-01');
    assert.strictEqual(cmpYearEnd.currentPeriod.totalExpenses, 300);
    assert.strictEqual(cmpYearEnd.previousPeriod.startDate, '2026-12-01');
    assert.strictEqual(cmpYearEnd.previousPeriod.endDate, '2026-12-31');
    assert.strictEqual(cmpYearEnd.previousPeriod.totalIncome, 80000);
    assert.strictEqual(cmpYearEnd.previousPeriod.totalExpenses, 4000);

    const overviewNewYear = await aiIntelligence.getFinancialOverview(userAId, {
      period: 'currentMonth',
      now: newYearIstMidnight,
    });
    assert.strictEqual(overviewNewYear.dateRange.startDate, '2027-01-01');
    assert.strictEqual(overviewNewYear.dateRange.endDate, '2027-01-01');
    assert.strictEqual(overviewNewYear.summary.totalExpenses, 300);
    assert.strictEqual(overviewNewYear.comparisons.previousPeriod.startDate, '2026-12-01');
    assert.strictEqual(overviewNewYear.comparisons.previousPeriod.endDate, '2026-12-31');
    assert.strictEqual(overviewNewYear.comparisons.previousPeriod.totalIncome, 80000);

    const leapProj = await aiIntelligence.getMonthEndProjection(userAId, { targetDate: '2024-02-29' });
    assert.strictEqual(leapProj.month, '2024-02');
    assert.strictEqual(leapProj.totalDaysInMonth, 29);
    assert.strictEqual(leapProj.elapsedDays, 29);
    assert.strictEqual(leapProj.actualExpenseToDate, 650);
    console.log('  ✔ Month-end, leap-year & year-end DB analytics passed.\n');

    // -----------------------------------------------------------------------
    // PART 3: Non-Income/Non-Expense Flow Non-Inflation
    // -----------------------------------------------------------------------
    console.log('▶ [3/6] Testing neutral flow types (self_transfer, refund, investment, cc_bill_payment)...');
    await pool.query(
      `INSERT INTO segregation (user_id, type, name, amount, date, category, source_type)
       VALUES
         ($1, 'self_transfer', 'Own Account Transfer', 50000.00, '2027-01-01', 'General', 'manual'),
         ($1, 'refund', 'Amazon Refund', 2500.00, '2027-01-01', 'General', 'manual'),
         ($1, 'investment', 'Nifty 50 SIP', 15000.00, '2027-01-01', 'Investment & Yield', 'manual'),
         ($1, 'cc_bill_payment', 'HDFC CC Bill Payment', 22000.00, '2027-01-01', 'Utilities & Bills', 'manual');`,
      [userAId]
    );

    const neutralCheck = await pool.query(
      `SELECT type, flow_type, flow_nature, excluded_from_totals
       FROM segregation
       WHERE user_id = $1 AND type IN ('self_transfer', 'refund', 'investment', 'cc_bill_payment')
       ORDER BY id ASC;`,
      [userAId]
    );
    assert.strictEqual(neutralCheck.rows.length, 4);
    for (const r of neutralCheck.rows) {
      assert.strictEqual(r.flow_type, r.type);
      assert.strictEqual(r.flow_nature, 'neutral');
      assert.strictEqual(r.excluded_from_totals, true);
    }

    const afterNeutralOverview = await aiIntelligence.getFinancialOverview(userAId, {
      period: 'currentMonth',
      now: newYearIstMidnight,
    });
    assert.strictEqual(afterNeutralOverview.summary.totalIncome, 0);
    assert.strictEqual(afterNeutralOverview.summary.totalExpenses, 300);

    const anomalyCheck = await getRecentSpendingVariance(userAId, {
      now: newYearIstMidnight,
      lookbackDays: 30,
      limit: 20,
    });
    const anomalyNames = anomalyCheck.evaluations.map((e) => e.transactionReference?.name);
    assert.strictEqual(anomalyNames.includes('Own Account Transfer'), false);
    assert.strictEqual(anomalyNames.includes('HDFC CC Bill Payment'), false);
    assert.strictEqual(anomalyNames.includes('Nifty 50 SIP'), false);

    const recurringCheck = await detectRecurringExpenses(userAId, { now: newYearIstMidnight });
    assert.strictEqual(recurringCheck.success, true);
    console.log('  ✔ Neutral flows properly marked excluded_from_totals=true and excluded from totals.\n');

    // -----------------------------------------------------------------------
    // PART 4: bank_accounts, Multi-Page Photo Grouping, Isolation & Fingerprints
    // -----------------------------------------------------------------------
    console.log('▶ [4/6] Testing bank_accounts, photo statement page grouping & tenant isolation...');
    const acctRes = await pool.query(
      `INSERT INTO bank_accounts (user_id, bank_name, account_last4, account_label, account_type)
       VALUES ($1, 'HDFC Bank', '4321', 'Primary Savings', 'savings')
       RETURNING id;`,
      [userAId]
    );
    const bankAccountAId = acctRes.rows[0].id;

    // Invalid last4 rejected
    await assert.rejects(
      () =>
        pool.query(
          `INSERT INTO bank_accounts (user_id, bank_name, account_last4) VALUES ($1, 'ICICI', '123456');`,
          [userAId]
        ),
      /value too long|check/i
    );

    // Group 18 photo pages into 1 logical statement_file (> 12 files limit removed)
    const jobRes = await pool.query(
      `INSERT INTO import_jobs (user_id, status, total_statements, total_pages, total_bytes)
       VALUES ($1, 'ready_for_review', 1, 18, 18000000) RETURNING id;`,
      [userAId]
    );
    const jobId = jobRes.rows[0].id;

    const stmtHash1 = crypto.createHash('sha256').update('stmt-a-1').digest('hex');
    const stmtARes = await pool.query(
      `INSERT INTO statement_files (
         user_id, import_job_id, bank_account_id, original_filename, file_format,
         mime_type, file_size_bytes, page_count, file_sha256, bank_name, account_last4, status
       )
       VALUES ($1, $2, $3, 'hdfc_dec_photos', 'photo_group', 'image/jpeg', 18000000, 18, $4, 'HDFC Bank', '4321', 'ready_for_review')
       RETURNING id;`,
      [userAId, jobId, bankAccountAId, stmtHash1]
    );
    const stmtAId = stmtARes.rows[0].id;

    for (let p = 1; p <= 18; p++) {
      const pHash = crypto.createHash('sha256').update(`page-${p}`).digest('hex');
      await pool.query(
        `INSERT INTO statement_pages (
           statement_file_id, user_id, page_number, original_filename, file_format, mime_type, file_size_bytes, file_sha256
         ) VALUES ($1, $2, $3, $4, 'jpg', 'image/jpeg', 1000000, $5);`,
        [stmtAId, userAId, p, `page_${p}.jpg`, pHash]
      );
    }

    // Cross-tenant FK prevention: User B cannot link a statement to User A's bank_account_id
    const jobBRes = await pool.query(
      `INSERT INTO import_jobs (user_id, status, total_statements, total_pages, total_bytes)
       VALUES ($1, 'queued', 1, 1, 1024) RETURNING id;`,
      [userBId]
    );
    await assert.rejects(
      () =>
        pool.query(
          `INSERT INTO statement_files (
             user_id, import_job_id, bank_account_id, original_filename, file_format,
             mime_type, file_size_bytes, page_count, file_sha256, status
           ) VALUES ($1, $2, $3, 'evil.csv', 'csv', 'text/csv', 1024, 1, $4, 'queued');`,
          [userBId, jobBRes.rows[0].id, bankAccountAId, crypto.randomBytes(32).toString('hex')]
        ),
      /fk_statement_files_bank_account_user|foreign key/i
    );
    console.log('  ✔ bank_accounts, 18-page photo grouping, and cross-tenant FK isolation passed.\n');

    // -----------------------------------------------------------------------
    // PART 5: One-Time Posting, Two-Way Link Symmetry & Witness Preservation
    // -----------------------------------------------------------------------
    console.log('▶ [5/6] Testing one-time posting, two-way link symmetry & overlap witnesses...');
    const fp1 = crypto.createHash('sha256').update('fp-1').digest('hex');
    const rowARes = await pool.query(
      `INSERT INTO extracted_rows (
         statement_file_id, user_id, bank_account_id, row_index, txn_date,
         direction, amount, amount_paise, balance_after, balance_after_paise,
         raw_description, clean_merchant, suggested_type, suggested_flow_type,
         suggested_flow_nature, suggested_category, row_fingerprint
       )
       VALUES (
         $1, $2, $3, 0, '2026-12-31',
         'debit', 1250.00, 125000, 48750.00, 4875000,
         'UPI/SWIGGY/1234', 'Swiggy', 'additional_expense', 'expense',
         'additional', 'General', $4
       )
       RETURNING id, statement_month;`,
      [stmtAId, userAId, bankAccountAId, fp1]
    );
    const rowAId = rowARes.rows[0].id;
    assert.strictEqual(rowARes.rows[0].statement_month, '2026-12');

    // Disagreement MUST fail at commit
    const badClient = await pool.connect();
    await badClient.query('BEGIN');
    await badClient.query(
      `INSERT INTO segregation (
         user_id, type, name, amount, date, category, source_type,
         source_statement_id, source_extracted_row_id, bank_account_id
       ) VALUES ($1, 'additional_expense', 'Broken Link', 1250.00, '2026-12-31', 'General', 'bank_statement', $2, $3, $4);`,
      [userAId, stmtAId, rowAId, bankAccountAId]
    );
    // Intentionally omit updating extracted_rows.posted_segregation_id
    await assert.rejects(() => badClient.query('COMMIT'), /Two-way link integrity violation/i);
    await badClient.query('ROLLBACK').catch(() => {});
    badClient.release();

    // Valid symmetric post inside single transaction
    const goodClient = await pool.connect();
    await goodClient.query('BEGIN');
    const segPosted = await goodClient.query(
      `INSERT INTO segregation (
         user_id, type, name, amount, date, category, source_type,
         source_statement_id, source_extracted_row_id, bank_account_id
       ) VALUES ($1, 'additional_expense', 'Swiggy', 1250.00, '2026-12-31', 'General', 'bank_statement', $2, $3, $4)
       RETURNING id;`,
      [userAId, stmtAId, rowAId, bankAccountAId]
    );
    const postedSegId = segPosted.rows[0].id;
    await goodClient.query(
      `UPDATE extracted_rows SET posted_segregation_id = $1, posted_at = CURRENT_TIMESTAMP WHERE id = $2;`,
      [postedSegId, rowAId]
    );
    await goodClient.query(
      `INSERT INTO statement_transaction_witnesses (user_id, statement_file_id, extracted_row_id, segregation_id)
       VALUES ($1, $2, $3, $4);`,
      [userAId, stmtAId, rowAId, postedSegId]
    );
    await goodClient.query('COMMIT');
    goodClient.release();

    // Duplicate posting of the SAME extracted_row must be rejected by UNIQUE index
    await assert.rejects(
      () =>
        pool.query(
          `INSERT INTO segregation (
             user_id, type, name, amount, date, category, source_type,
             source_statement_id, source_extracted_row_id, bank_account_id
           ) VALUES ($1, 'additional_expense', 'Swiggy Dup', 1250.00, '2026-12-31', 'General', 'bank_statement', $2, $3, $4);`,
          [userAId, stmtAId, rowAId, bankAccountAId]
        ),
      /idx_segregation_source_extracted_row_unique|duplicate key/i
    );

    // Create overlapping Statement B witnessing the same segregation row & verify safe provenance transfer
    const stmtBRes = await pool.query(
      `INSERT INTO statement_files (
         user_id, import_job_id, bank_account_id, original_filename, file_format,
         mime_type, file_size_bytes, page_count, file_sha256, bank_name, account_last4, status
       )
       VALUES ($1, $2, $3, 'hdfc_dec_jan.csv', 'csv', 'text/csv', 2048, 1, $4, 'HDFC Bank', '4321', 'confirmed')
       RETURNING id;`,
      [userAId, jobId, bankAccountAId, crypto.createHash('sha256').update('stmt-a-2').digest('hex')]
    );
    const stmtBId = stmtBRes.rows[0].id;
    const rowBRes = await pool.query(
      `INSERT INTO extracted_rows (
         statement_file_id, user_id, bank_account_id, row_index, txn_date,
         direction, amount, amount_paise, balance_after, balance_after_paise,
         raw_description, clean_merchant, suggested_type, suggested_flow_type,
         suggested_flow_nature, suggested_category, row_fingerprint, duplicate_status, duplicate_of_segregation_id
       )
       VALUES (
         $1, $2, $3, 0, '2026-12-31',
         'debit', 1250.00, 125000, 48750.00, 4875000,
         'UPI/SWIGGY/1234', 'Swiggy', 'additional_expense', 'expense',
         'additional', 'General', $4, 'exact_statement_duplicate', $5
       )
       RETURNING id;`,
      [stmtBId, userAId, bankAccountAId, fp1, postedSegId]
    );
    const rowBId = rowBRes.rows[0].id;
    await pool.query(
      `INSERT INTO statement_transaction_witnesses (user_id, statement_file_id, extracted_row_id, segregation_id)
       VALUES ($1, $2, $3, $4);`,
      [userAId, stmtBId, rowBId, postedSegId]
    );

    // Simulate deleting Statement A while keeping transaction corroborated by Statement B
    const txClient = await pool.connect();
    await txClient.query('BEGIN');
    await txClient.query(`UPDATE extracted_rows SET posted_segregation_id = NULL WHERE id = $1;`, [rowAId]);
    await txClient.query(
      `UPDATE segregation SET source_statement_id = $1, source_extracted_row_id = $2 WHERE id = $3;`,
      [stmtBId, rowBId, postedSegId]
    );
    await txClient.query(`UPDATE extracted_rows SET posted_segregation_id = $1 WHERE id = $2;`, [postedSegId, rowBId]);
    await txClient.query(`DELETE FROM statement_files WHERE id = $1 AND user_id = $2;`, [stmtAId, userAId]);
    await txClient.query('COMMIT');
    txClient.release();

    const keptSeg = await pool.query(
      `SELECT id, source_statement_id, source_extracted_row_id FROM segregation WHERE id = $1;`,
      [postedSegId]
    );
    assert.strictEqual(keptSeg.rows.length, 1);
    assert.strictEqual(keptSeg.rows[0].source_statement_id, stmtBId);
    assert.strictEqual(keptSeg.rows[0].source_extracted_row_id, rowBId);
    console.log('  ✔ One-time posting, deferred two-way link symmetry & overlap preservation passed.\n');

    // -----------------------------------------------------------------------
    // PART 6: Down-Migration Safety Guard Refusal When Imported Rows Exist
    // -----------------------------------------------------------------------
    console.log('▶ [6/6] Testing 006 down-migration refusal while imported segregation rows exist...');
    const guardClient = await pool.connect();
    try {
      await assert.rejects(
        () => runDown(guardClient, '006', { confirmDeleteImportedRows: false }),
        /Refusing to run 006_bank_statement_ingestion\.down\.sql/i
      );
      // Verify table & imported row still intact after refusal
      const stillThere = await guardClient.query('SELECT COUNT(*)::int AS c FROM bank_accounts;');
      assert.ok(stillThere.rows[0].c >= 1);
    } finally {
      guardClient.release();
    }
    console.log('  ✔ Down-migration cleanly refused while imported rows exist.\n');
    console.log('=== ALL PHASE 1 IST DATE & SCHEMA CHECKS PASSED ===');
  } finally {
    // Cleanup test data in safe order (approved test cleanup only)
    if (userAId || userBId) {
      const uids = [userAId, userBId].filter(Boolean);
      const cleanClient = await pool.connect();
      try {
        await cleanClient.query('BEGIN');
        await cleanClient.query('DELETE FROM statement_transaction_witnesses WHERE user_id = ANY($1::int[]);', [uids]);
        await cleanClient.query('UPDATE extracted_rows SET posted_segregation_id = NULL WHERE user_id = ANY($1::int[]);', [uids]);
        await cleanClient.query('UPDATE segregation SET source_extracted_row_id = NULL, source_statement_id = NULL, bank_account_id = NULL WHERE user_id = ANY($1::int[]);', [uids]);
        await cleanClient.query('DELETE FROM segregation WHERE user_id = ANY($1::int[]);', [uids]);
        await cleanClient.query('DELETE FROM extracted_rows WHERE user_id = ANY($1::int[]);', [uids]);
        await cleanClient.query('DELETE FROM statement_pages WHERE user_id = ANY($1::int[]);', [uids]);
        await cleanClient.query('DELETE FROM statement_files WHERE user_id = ANY($1::int[]);', [uids]);
        await cleanClient.query('DELETE FROM import_jobs WHERE user_id = ANY($1::int[]);', [uids]);
        await cleanClient.query('DELETE FROM bank_accounts WHERE user_id = ANY($1::int[]);', [uids]);
        await cleanClient.query('DELETE FROM users WHERE id = ANY($1::int[]);', [uids]);
        await cleanClient.query('COMMIT');
      } catch (e) {
        await cleanClient.query('ROLLBACK').catch(() => {});
        console.error('Cleanup error:', e.message);
      } finally {
        cleanClient.release();
      }
    }
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Phase 1 test failed:', err);
  process.exitCode = 1;
});
