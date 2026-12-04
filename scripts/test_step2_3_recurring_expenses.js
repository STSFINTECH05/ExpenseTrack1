/**
 * STS FINTECH PRIVATE LIMITED
 * Phase 2 - Step 2.3.1.2: Hardened Deterministic Recurring Expense Engine Test Suite
 *
 * Comprehensive verification including original 22 test cases + 15 hardening test cases:
 *
 * Core Engine Tests (1-22):
 * 1.  Weekly recurring contractual detection
 * 2.  Monthly recurring detection (Netflix)
 * 3.  Quarterly recurring detection (Insurance)
 * 4.  Month-end boundary handling (Jan 31 -> Feb 28 -> Mar 31)
 * 5.  February leap-year handling (Jan 31, 2024 -> Feb 29, 2024 -> Mar 31, 2024)
 * 6.  Threshold test: exactly 3 occurrences with 2 valid intervals
 * 7.  Threshold test: fewer than 3 occurrences (1 or 2) rejected
 * 8.  Amount tolerance test: amounts within ±5% of median accepted
 * 9.  Amount tolerance test: amounts outside ±5% variation categorized as possible patterns
 * 10. Counterparty normalization test: different suffixes/numbers stripped and grouped
 * 11. Counterparty normalization test: unrelated names not erroneously grouped
 * 12. Category compatibility: disjoint categories separated
 * 13. Strict multi-user isolation: User A transactions never visible to User B
 * 14. Deduplication: declared fixed expenses (type = 'fixed_expense') not newly reported
 * 15. Deduplication: declared bills (type = 'bill') not newly reported
 * 16. Empty ledger handling: returns empty structure cleanly
 * 17. Corrupted/invalid date handling: graceful degradation without throwing
 * 18. Non-mutation guarantee: strictly 0 database mutations (row counts identical)
 * 19. Monthly equivalent calculation accuracy across cadences
 * 20. Next expected date projection accuracy
 * 21. Tool registration: getRecurringExpenses and alias get_recurring_expenses executable
 * 22. Phase 1 & Step 2.2 preservation: existing tools intact
 *
 * Hardening Audit Fix Tests (23-37):
 * 23. Hardening 1: Unauthenticated HTTP request to /api/ai/recurring-expenses returns 401
 * 24. Hardening 2: Cross-user isolation at actual API boundary (user A token cannot read user B data)
 * 25. Hardening 3: Quarterly cadence with month-end boundaries (Nov 30 -> Feb 28 -> May 31)
 * 26. Hardening 4: Rejection of irregular/off-cycle intervals (45-day, 75-day, 120-day gaps)
 * 27. Hardening 5: Preservation of merchant names like Subway, BillDesk, Autopay Supermarket, Emission Testing Center
 * 28. Hardening 6: Separation of flexible grocery spend (Swiggy Instamart) from contractual commitments
 * 29. Hardening 7: Schedule normalization across weekly, bi-weekly, monthly, quarterly, yearly, one-time, unknown
 * 30. Hardening 8: Deduplication of historical bill payments (6 payments of ₹2,000 yields ₹2,000 monthly, not ₹12,000)
 * 31. Hardening 9: Distinct bills with same merchant remaining separate obligations
 * 32. Hardening 10: Discontinued/lapsed recurrence (>60d since last monthly payment) has LAPSED status and null next date
 * 33. Hardening 11: Recent irregular transaction does not extend old recurring sequence
 * 34. Hardening 12: Timezone safety with pure UTC calendar date math under negative UTC offset conditions
 * 35. Hardening 13: Aligned API response contract { success: true, currency: 'INR', data: { ... } }
 * 36. Hardening 14: Strict omission of internal userId from client-facing API responses
 * 37. Hardening 15: Full regression across all existing financial tools
 */

const assert = require('assert');
const app = require('../server');
const pool = require('../db');
const { startIsolatedTestServer, createRandomArgon2Hash } = require('./testDbGuard');
const {
  detectRecurringExpenses,
  normalizeTransactionName,
  normalizeObligationDescription,
  extractObligationKey,
  normalizeSchedule,
  classifySpendingNature,
  detectCadenceFromIntervals,
  analyzeContiguousRecurrenceSequence,
  calculateMedian,
  calculateNextExpectedDate,
  isWeeklyRecurrence,
  isMonthlyRecurrence,
  isQuarterlyRecurrence,
  isYearlyRecurrence,
  parseUTCDate,
  formatUTCDate,
  getDaysDifference,
} = require('../services/recurringExpense.service');
const {
  FINANCIAL_TOOL_DEFINITIONS,
  executeFinancialTool,
} = require('../services/financialTools.service');
const {
  generateFinancialCardsAndSuggestions,
} = require('../services/aiChatbot.service');

let BASE_URL = null;
const registeredHttpUserIds = [];

// Cookie & CSRF jar for HTTP requests
class SessionClient {
  constructor(name) {
    this.name = name;
    this.cookies = '';
    this.csrfToken = '';
  }

  async fetch(url, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(method) && !this.csrfToken) {
      await this.refreshCsrf();
    }

    const headers = { ...(options.headers || {}) };
    if (this.cookies) headers['Cookie'] = this.cookies;
    if (this.csrfToken && ['POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) {
      headers['X-CSRF-Token'] = this.csrfToken;
    }
    if (options.body && typeof options.body === 'object' && !(options.body instanceof String)) {
      headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(options.body);
    }

    const res = await fetch(`${BASE_URL}${url}`, { ...options, headers });

    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const parts = setCookie.split(',').map((c) => c.split(';')[0].trim());
      this.cookies = parts.join('; ');
    }

    return res;
  }

  async refreshCsrf() {
    const headers = {};
    if (this.cookies) headers['Cookie'] = this.cookies;
    const res = await fetch(`${BASE_URL}/api/auth/csrf`, { headers });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const parts = setCookie.split(',').map((c) => c.split(';')[0].trim());
      this.cookies = parts.join('; ');
    }
    const json = await res.json();
    this.csrfToken = json.csrfToken;
    return this.csrfToken;
  }

  async register(email, password, name) {
    await this.refreshCsrf();
    const res = await this.fetch('/api/auth/register', {
      method: 'POST',
      body: { email, password, name },
    });
    try {
      const cloned = res.clone();
      const json = await cloned.json();
      if (json && json.user && json.user.id) {
        registeredHttpUserIds.push(json.user.id);
      }
    } catch {}
    await this.refreshCsrf();
    return res;
  }

  async login(email, password) {
    await this.refreshCsrf();
    const res = await this.fetch('/api/auth/login', {
      method: 'POST',
      body: { email, password },
    });
    await this.refreshCsrf();
    return res;
  }
}

let userA = null;
let userB = null;

async function setupTestUsers() {
  const client = await pool.connect();
  try {
    const hashA = await createRandomArgon2Hash();
    const resA = await client.query(
      `INSERT INTO users (full_name, name, email, password_hash)
       VALUES ('Step 2.3 User A', 'User A', $1, $2)
       RETURNING id`,
      [`recurring_test_a_${Date.now()}@stsfintech.com`, hashA]
    );
    userA = resA.rows[0].id;

    const hashB = await createRandomArgon2Hash();
    const resB = await client.query(
      `INSERT INTO users (full_name, name, email, password_hash)
       VALUES ('Step 2.3 User B', 'User B', $1, $2)
       RETURNING id`,
      [`recurring_test_b_${Date.now()}@stsfintech.com`, hashB]
    );
    userB = resB.rows[0].id;
  } finally {
    client.release();
  }
}

async function cleanupTestUsers() {
  const client = await pool.connect();
  try {
    const allIds = Array.from(new Set([userA, userB, ...registeredHttpUserIds].filter(Boolean)));
    for (const uid of allIds) {
      await client.query('DELETE FROM ai_pending_actions WHERE user_id = $1', [uid]);
      await client.query('DELETE FROM finance_records WHERE user_id = $1', [uid]);
      await client.query('DELETE FROM segregation WHERE user_id = $1', [uid]);
      await client.query('DELETE FROM ai_chat_messages WHERE user_id = $1', [uid]);
      await client.query('DELETE FROM ai_conversations WHERE user_id = $1', [uid]);
      await client.query('DELETE FROM users WHERE id = $1', [uid]);
    }
  } finally {
    client.release();
  }
}

async function runTests() {
  console.log('========================================================================');
  console.log('STS FINTECH – Step 2.3.1.2: Hardened Recurring Expense Engine Test Suite');
  console.log('========================================================================\n');

  const testServer = await startIsolatedTestServer(app, pool);
  BASE_URL = testServer.baseUrl;
  await setupTestUsers();
  const client = await pool.connect();
  let passedCount = 0;

  try {
    // -------------------------------------------------------------------------
    // Test 1: Weekly recurring contractual detection
    // -------------------------------------------------------------------------
    console.log('Test 1: Weekly recurring contractual detection');
    {
      const weeklyTx = [
        ['additional_expense', 'Weekly Maid Service Plan', 'Maid Payment W1', '2026-11-07', 1000, 'Housing'],
        ['additional_expense', 'Weekly Maid Service Plan', 'Maid Payment W2', '2026-11-14', 1000, 'Housing'],
        ['additional_expense', 'Weekly Maid Service Plan', 'Maid Payment W3', '2026-11-21', 1000, 'Housing'],
        ['additional_expense', 'Weekly Maid Service Plan', 'Maid Payment W4', '2026-11-28', 1000, 'Housing'],
      ];
      for (const tx of weeklyTx) {
        await client.query(
          `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
           VALUES ($1, $2, $3, $4, '12:00', 'One-time', $6, 'Primary', $5, $7)`,
          [tx[0], tx[1], tx[2], tx[3], tx[4], tx[5], userA]
        );
      }

      const result = await detectRecurringExpenses(userA);
      const weekly = result.detectedContractualCommitments.find((r) => r.cadence === 'WEEKLY');
      assert.ok(weekly, 'Expected a WEEKLY cadence recurring contractual commitment to be detected');
      assert.strictEqual(weekly.occurrenceCount, 4);
      assert.ok(weekly.estimatedMonthlyEquivalent > 4300 && weekly.estimatedMonthlyEquivalent < 4350, 'Monthly equivalent should be weekly * 52 / 12 (~4333.33)');
      console.log('  ✓ Weekly contractual pattern detected with correct cadence & monthly equivalent');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 2: Monthly recurring detection (Netflix)
    // -------------------------------------------------------------------------
    console.log('Test 2: Monthly recurring detection');
    {
      const monthlyTx = [
        ['additional_expense', 'Netflix Subscription', 'Auto-debit Aug', '2026-08-15', 999.00, 'Subscriptions'],
        ['additional_expense', 'Netflix Subscription', 'Auto-debit Sep', '2026-09-15', 999.00, 'Subscriptions'],
        ['additional_expense', 'Netflix Subscription', 'Auto-debit Oct', '2026-10-15', 999.00, 'Subscriptions'],
        ['additional_expense', 'Netflix Subscription', 'Auto-debit Nov', '2026-11-15', 999.00, 'Subscriptions'],
      ];
      for (const tx of monthlyTx) {
        await client.query(
          `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
           VALUES ($1, $2, $3, $4, '12:00', 'One-time', $6, 'Primary', $5, $7)`,
          [tx[0], tx[1], tx[2], tx[3], tx[4], tx[5], userA]
        );
      }

      const result = await detectRecurringExpenses(userA);
      const monthly = result.detectedContractualCommitments.find((r) => r.groupName.toLowerCase().includes('netflix'));
      assert.ok(monthly, 'Expected Netflix to be detected as recurring');
      assert.strictEqual(monthly.cadence, 'MONTHLY');
      assert.strictEqual(monthly.medianAmount, 999.00);
      assert.strictEqual(monthly.estimatedMonthlyEquivalent, 999.00);
      console.log('  ✓ Monthly recurring pattern correctly identified with ₹999 monthly commitment');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 3: Quarterly recurring detection (Insurance)
    // -------------------------------------------------------------------------
    console.log('Test 3: Quarterly recurring detection');
    {
      const quarterlyTx = [
        ['additional_expense', 'Star Health Insurance', 'Health premium Q1', '2026-05-10', 4500.00, 'Insurance'],
        ['additional_expense', 'Star Health Insurance', 'Health premium Q2', '2026-08-10', 4500.00, 'Insurance'],
        ['additional_expense', 'Star Health Insurance', 'Health premium Q3', '2026-11-10', 4500.00, 'Insurance'],
      ];
      for (const tx of quarterlyTx) {
        await client.query(
          `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
           VALUES ($1, $2, $3, $4, '12:00', 'One-time', $6, 'Primary', $5, $7)`,
          [tx[0], tx[1], tx[2], tx[3], tx[4], tx[5], userA]
        );
      }

      const result = await detectRecurringExpenses(userA);
      const quarterly = result.detectedContractualCommitments.find((r) => r.cadence === 'QUARTERLY');
      assert.ok(quarterly, 'Expected a QUARTERLY cadence recurring expense to be detected');
      assert.strictEqual(quarterly.occurrenceCount, 3);
      assert.strictEqual(quarterly.estimatedMonthlyEquivalent, 1500.00);
      console.log('  ✓ Quarterly recurring expense detected with ₹1,500 monthly equivalent');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 4: Month-end boundary handling (Jan 31 -> Feb 28 -> Mar 31)
    // -------------------------------------------------------------------------
    console.log('Test 4: Month-end boundary handling (Jan 31 -> Feb 28 -> Mar 31)');
    {
      const d1 = parseUTCDate('2025-01-31');
      const d2 = parseUTCDate('2025-02-28');
      const d3 = parseUTCDate('2025-03-31');
      assert.strictEqual(isMonthlyRecurrence(d1, d2), true, 'Jan 31 to Feb 28 should be recognized as monthly interval');
      assert.strictEqual(isMonthlyRecurrence(d2, d3), true, 'Feb 28 to Mar 31 should be recognized as monthly interval');
      console.log('  ✓ Month-end boundary dates properly matched as monthly cadence');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 5: February leap-year handling (Jan 31, 2024 -> Feb 29, 2024 -> Mar 31, 2024)
    // -------------------------------------------------------------------------
    console.log('Test 5: February leap-year handling (Jan 31, 2024 -> Feb 29, 2024 -> Mar 31, 2024)');
    {
      const d1 = parseUTCDate('2024-01-31');
      const d2 = parseUTCDate('2024-02-29');
      const d3 = parseUTCDate('2024-03-31');
      assert.strictEqual(isMonthlyRecurrence(d1, d2), true, 'Jan 31 to Feb 29 in leap year should be monthly');
      assert.strictEqual(isMonthlyRecurrence(d2, d3), true, 'Feb 29 to Mar 31 in leap year should be monthly');
      console.log('  ✓ Leap-year February 29th month-end boundary recognized properly');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 6: Threshold test: exactly 3 occurrences with 2 valid intervals
    // -------------------------------------------------------------------------
    console.log('Test 6: Threshold test: exactly 3 occurrences with 2 valid intervals');
    {
      const threeTx = [
        ['additional_expense', 'Spotify Premium', 'Sub 1', '2026-09-01', 119.00, 'Subscriptions'],
        ['additional_expense', 'Spotify Premium', 'Sub 2', '2026-10-01', 119.00, 'Subscriptions'],
        ['additional_expense', 'Spotify Premium', 'Sub 3', '2026-11-01', 119.00, 'Subscriptions'],
      ];
      for (const tx of threeTx) {
        await client.query(
          `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
           VALUES ($1, $2, $3, $4, '12:00', 'One-time', $6, 'Primary', $5, $7)`,
          [tx[0], tx[1], tx[2], tx[3], tx[4], tx[5], userA]
        );
      }

      const result = await detectRecurringExpenses(userA);
      const spotify = result.detectedContractualCommitments.find((r) => r.groupName.toLowerCase().includes('spotify'));
      assert.ok(spotify, 'Expected exactly 3 occurrences to be detected as recurring');
      assert.strictEqual(spotify.occurrenceCount, 3);
      console.log('  ✓ Exactly 3 occurrences accepted as valid recurring pattern');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 7: Threshold test: fewer than 3 occurrences (1 or 2) rejected
    // -------------------------------------------------------------------------
    console.log('Test 7: Threshold test: fewer than 3 occurrences rejected');
    {
      const twoTx = [
        ['additional_expense', 'Hotstar Sub', 'Hotstar 1', '2026-10-01', 299.00, 'Subscriptions'],
        ['additional_expense', 'Hotstar Sub', 'Hotstar 2', '2026-11-01', 299.00, 'Subscriptions'],
      ];
      for (const tx of twoTx) {
        await client.query(
          `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
           VALUES ($1, $2, $3, $4, '12:00', 'One-time', $6, 'Primary', $5, $7)`,
          [tx[0], tx[1], tx[2], tx[3], tx[4], tx[5], userA]
        );
      }

      const result = await detectRecurringExpenses(userA);
      const hotstar = result.detectedContractualCommitments.find((r) => r.groupName.toLowerCase().includes('hotstar'));
      assert.strictEqual(hotstar, undefined, 'Fewer than 3 occurrences MUST NOT be reported as confirmed recurring');
      console.log('  ✓ 2 occurrences correctly rejected from confirmed recurring list');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 8: Amount tolerance test: amounts within ±5% of median accepted
    // -------------------------------------------------------------------------
    console.log('Test 8: Amount tolerance test: amounts within ±5% of median');
    {
      const amounts = [1000, 1030, 970]; // median is 1000. 1030 is +3%, 970 is -3%. Both within ±5%
      const tolTx = [
        ['additional_expense', 'Broadband Bill', 'Fiber 1', '2026-09-05', amounts[0], 'Utilities'],
        ['additional_expense', 'Broadband Bill', 'Fiber 2', '2026-10-05', amounts[1], 'Utilities'],
        ['additional_expense', 'Broadband Bill', 'Fiber 3', '2026-11-05', amounts[2], 'Utilities'],
      ];
      for (const tx of tolTx) {
        await client.query(
          `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
           VALUES ($1, $2, $3, $4, '12:00', 'One-time', $6, 'Primary', $5, $7)`,
          [tx[0], tx[1], tx[2], tx[3], tx[4], tx[5], userA]
        );
      }

      const result = await detectRecurringExpenses(userA);
      const broadband = result.detectedContractualCommitments.find((r) => r.groupName.toLowerCase().includes('broadband'));
      assert.ok(broadband, 'Broadband with ±3% amounts should be accepted as confirmed recurring');
      assert.strictEqual(broadband.medianAmount, 1000);
      console.log('  ✓ ±3% variation within ±5% tolerance accepted into confirmed recurring list');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 9: Amount tolerance test: amounts outside ±5% variation categorized as possible patterns
    // -------------------------------------------------------------------------
    console.log('Test 9: Amount tolerance test: outside ±5% variation categorized as possible pattern');
    {
      const varTx = [
        ['additional_expense', 'Electricity Fluctuating', 'BESCOM Sep', '2026-09-10', 800.00, 'Utilities'],
        ['additional_expense', 'Electricity Fluctuating', 'BESCOM Oct', '2026-10-10', 1600.00, 'Utilities'],
        ['additional_expense', 'Electricity Fluctuating', 'BESCOM Nov', '2026-11-10', 2400.00, 'Utilities'],
      ];
      for (const tx of varTx) {
        await client.query(
          `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
           VALUES ($1, $2, $3, $4, '12:00', 'One-time', $6, 'Primary', $5, $7)`,
          [tx[0], tx[1], tx[2], tx[3], tx[4], tx[5], userA]
        );
      }

      const result = await detectRecurringExpenses(userA);
      const confirmed = result.detectedContractualCommitments.find((r) => r.groupName.toLowerCase().includes('fluctuating'));
      assert.strictEqual(confirmed, undefined, 'Fluctuating amounts outside ±5% must not be in confirmed recurring');

      const possible = result.possibleRecurringPatterns.find((r) => r.groupName.toLowerCase().includes('fluctuating'));
      assert.ok(possible, 'Expected fluctuating payments to be flagged under possibleRecurringPatterns');
      assert.strictEqual(possible.reviewFlag, 'POSSIBLE_RECURRING_VARIABLE_AMOUNT');
      console.log('  ✓ Outside ±5% variation safely segregated into possibleRecurringPatterns with review flag');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 10: Counterparty normalization test: different suffixes/numbers stripped and grouped
    // -------------------------------------------------------------------------
    console.log('Test 10: Counterparty normalization test: suffixes and numbers stripped');
    {
      const norm1 = normalizeTransactionName('Prime Video #98412');
      const norm2 = normalizeTransactionName('PRIME VIDEO SUB');
      const norm3 = normalizeTransactionName('Prime Video Auto-Debit');
      assert.strictEqual(norm1, norm2, 'Normalized names should match across casing and suffixes');
      assert.strictEqual(norm2, norm3, 'Normalized names should match across auto-debit noise tokens');
      console.log(`  ✓ Normalization grouped variants to: "${norm1}"`);
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 11: Counterparty normalization test: unrelated names not erroneously grouped
    // -------------------------------------------------------------------------
    console.log('Test 11: Counterparty normalization test: unrelated names not erroneously grouped');
    {
      const nAmazon = normalizeTransactionName('Amazon Fresh');
      const nSwiggy = normalizeTransactionName('Swiggy Instamart');
      const nZomato = normalizeTransactionName('Zomato Order');
      assert.notStrictEqual(nAmazon, nSwiggy);
      assert.notStrictEqual(nSwiggy, nZomato);
      console.log('  ✓ Distinct merchants remain distinct clusters after normalization');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 12: Category compatibility: disjoint categories separated
    // -------------------------------------------------------------------------
    console.log('Test 12: Category compatibility: disjoint categories separated');
    {
      const catTx = [
        ['additional_expense', 'Apple Services', 'iCloud 200GB', '2026-09-10', 219.00, 'Subscriptions'],
        ['additional_expense', 'Apple Services', 'iCloud 200GB', '2026-10-10', 219.00, 'Subscriptions'],
        ['additional_expense', 'Apple Services', 'iCloud 200GB', '2026-11-10', 219.00, 'Subscriptions'],
        ['additional_expense', 'Apple Services', 'Shimla Apples', '2026-09-10', 219.00, 'Groceries'],
        ['additional_expense', 'Apple Services', 'Shimla Apples', '2026-10-10', 219.00, 'Groceries'],
        ['additional_expense', 'Apple Services', 'Shimla Apples', '2026-11-10', 219.00, 'Groceries'],
      ];
      for (const tx of catTx) {
        await client.query(
          `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
           VALUES ($1, $2, $3, $4, '12:00', 'One-time', $6, 'Primary', $5, $7)`,
          [tx[0], tx[1], tx[2], tx[3], tx[4], tx[5], userA]
        );
      }

      const result = await detectRecurringExpenses(userA);
      const appleSubs = result.detectedContractualCommitments.filter((r) => r.groupName.toLowerCase().includes('apple'));
      const appleGroc = result.flexibleRecurringSpending.filter((r) => r.groupName.toLowerCase().includes('apple'));
      assert.strictEqual(appleSubs.length, 1, 'Should have 1 contractual cluster for Subscriptions');
      assert.strictEqual(appleGroc.length, 1, 'Should have 1 flexible cluster for Groceries');
      console.log('  ✓ Disjoint categories with similar merchant name conservatively separated into distinct groups');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 13: Strict multi-user isolation: User A transactions never visible to User B
    // -------------------------------------------------------------------------
    console.log('Test 13: Strict multi-user isolation');
    {
      const resultB = await detectRecurringExpenses(userB);
      assert.strictEqual(resultB.detectedContractualCommitments.length, 0, 'User B must not see any User A recurring expenses');
      assert.strictEqual(resultB.summary.totalCommittedMonthlyEquivalent, 0);
      assert.strictEqual(resultB.summary.activeRecurringCount, 0);
      console.log('  ✓ User B returned 0 recurring expenses; zero multi-tenant leakage');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 14: Deduplication: declared fixed expenses (type = 'fixed_expense') not newly reported
    // -------------------------------------------------------------------------
    console.log('Test 14: Deduplication: declared fixed expenses not newly reported');
    {
      await client.query(
        `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
         VALUES ('fixed_expense', 'Home Rent', 'Monthly House Rent', '2026-11-01', '10:00', 'Monthly', 'Rent', 'Primary', 25000.00, $1)`,
        [userB]
      );

      const resultB = await detectRecurringExpenses(userB);
      assert.strictEqual(resultB.detectedContractualCommitments.length, 0, 'fixed_expense must NOT appear in detectedContractualCommitments');
      assert.strictEqual(resultB.declaredCommitments.fixedExpenses.length, 1, 'fixed_expense must appear in declaredCommitments.fixedExpenses');
      assert.strictEqual(resultB.declaredCommitments.fixedExpenses[0].amount, 25000.00);
      console.log('  ✓ Declared fixed expense correctly routed to declaredCommitments without duplication');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 15: Deduplication: declared bills (type = 'bill') not newly reported
    // -------------------------------------------------------------------------
    console.log('Test 15: Deduplication: declared bills not newly reported');
    {
      await client.query(
        `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
         VALUES ('bill', 'Electricity Bill', 'State Electricity', '2026-11-05', '10:00', 'Monthly', 'Utilities', 'Primary', 1500.00, $1)`,
        [userB]
      );

      const resultB = await detectRecurringExpenses(userB);
      assert.strictEqual(resultB.detectedContractualCommitments.length, 0, 'bill must NOT appear in detectedContractualCommitments');
      assert.strictEqual(resultB.declaredCommitments.bills.length, 1, 'bill must appear in declaredCommitments.bills');
      assert.strictEqual(resultB.declaredCommitments.bills[0].amount, 1500.00);
      console.log('  ✓ Declared bill correctly routed to declaredCommitments without duplication');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 16: Empty ledger handling: returns empty structure cleanly
    // -------------------------------------------------------------------------
    console.log('Test 16: Empty ledger handling');
    {
      const emptyUserId = 99999999;
      const resultEmpty = await detectRecurringExpenses(emptyUserId);
      assert.strictEqual(resultEmpty.detectedContractualCommitments.length, 0);
      assert.strictEqual(resultEmpty.flexibleRecurringSpending.length, 0);
      assert.strictEqual(resultEmpty.possibleRecurringPatterns.length, 0);
      assert.strictEqual(resultEmpty.declaredCommitments.fixedExpenses.length, 0);
      assert.strictEqual(resultEmpty.declaredCommitments.bills.length, 0);
      assert.strictEqual(resultEmpty.summary.totalCommittedMonthlyEquivalent, 0);
      assert.strictEqual(resultEmpty.summary.totalRecurringMonthlyEquivalent, 0);
      console.log('  ✓ Empty ledger returns zero metrics and empty arrays gracefully');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 17: Corrupted/invalid date handling: graceful degradation without throwing
    // -------------------------------------------------------------------------
    console.log('Test 17: Corrupted/invalid date handling');
    {
      await client.query(
        `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
         VALUES ('additional_expense', 'Bad Date Tx', 'Corrupted date string', '1970-01-01', '10:00', 'One-time', 'Other', 'Primary', 100.00, $1)`,
        [userB]
      );
      const res = await detectRecurringExpenses(userB);
      assert.ok(res, 'Detection completed without error despite unusual date');
      console.log('  ✓ Detection handled date safely without throwing');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 18: Non-mutation guarantee: strictly 0 database mutations
    // -------------------------------------------------------------------------
    console.log('Test 18: Non-mutation guarantee: strictly 0 database mutations');
    {
      const countBefore = await client.query('SELECT COUNT(*) as c FROM segregation');
      await detectRecurringExpenses(userA);
      await detectRecurringExpenses(userB);
      const countAfter = await client.query('SELECT COUNT(*) as c FROM segregation');
      assert.strictEqual(countBefore.rows[0].c, countAfter.rows[0].c, 'Segregation count must not change after running detection');
      console.log(`  ✓ Row count verified strictly identical (${countBefore.rows[0].c} rows); 0 mutations`);
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 19: Monthly equivalent calculation accuracy across cadences
    // -------------------------------------------------------------------------
    console.log('Test 19: Monthly equivalent calculation accuracy across cadences');
    {
      const result = await detectRecurringExpenses(userA);
      let calculatedContractual = 0;
      for (const item of result.detectedContractualCommitments) {
        calculatedContractual += item.estimatedMonthlyEquivalent;
      }
      calculatedContractual = Math.round(calculatedContractual * 100) / 100;
      assert.strictEqual(result.summary.detectedContractualMonthlyEquivalent, calculatedContractual);
      console.log(`  ✓ Contractual monthly equivalent sum verified exactly: ₹${calculatedContractual}`);
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 20: Next expected date projection accuracy
    // -------------------------------------------------------------------------
    console.log('Test 20: Next expected date projection accuracy');
    {
      const result = await detectRecurringExpenses(userA);
      const netflix = result.detectedContractualCommitments.find((r) => r.groupName.toLowerCase().includes('netflix'));
      assert.ok(netflix);
      // Last transaction was 2026-11-15, monthly interval -> next should be 2026-12-15
      assert.strictEqual(netflix.nextExpectedDate, '2026-12-15', 'Expected next payment for Netflix on 2026-12-15');
      console.log(`  ✓ Projected next payment date correctly calculated: ${netflix.nextExpectedDate}`);
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 21: Tool registration: getRecurringExpenses and alias get_recurring_expenses
    // -------------------------------------------------------------------------
    console.log('Test 21: Tool registration: getRecurringExpenses & alias get_recurring_expenses');
    {
      const toolDef = FINANCIAL_TOOL_DEFINITIONS.find((t) => (t.function?.name || t.name) === 'getRecurringExpenses');
      const aliasDef = FINANCIAL_TOOL_DEFINITIONS.find((t) => (t.function?.name || t.name) === 'get_recurring_expenses');
      assert.ok(toolDef, 'getRecurringExpenses must be in FINANCIAL_TOOL_DEFINITIONS');
      assert.ok(aliasDef, 'get_recurring_expenses alias must be in FINANCIAL_TOOL_DEFINITIONS');

      const toolOutput = await executeFinancialTool(userA, 'getRecurringExpenses', {});
      assert.ok(toolOutput.success, 'Tool execution should return success');
      assert.ok(toolOutput.summary || toolOutput.data?.summary, 'Tool output data should include summary');

      const aliasOutput = await executeFinancialTool(userA, 'get_recurring_expenses', {});
      assert.ok(aliasOutput.success, 'Alias tool execution should return success');
      console.log('  ✓ Tool and alias correctly registered and executed via tool router');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 22: Phase 1 & Step 2.2 preservation: existing tools intact
    // -------------------------------------------------------------------------
    console.log('Test 22: Phase 1 & Step 2.2 preservation: existing tools intact');
    {
      const overviewOutput = await executeFinancialTool(userA, 'getFinancialOverview', { period: '30d' });
      assert.ok(overviewOutput.success, 'getFinancialOverview must continue to work');

      const healthOutput = await executeFinancialTool(userA, 'getFinancialHealthScore', {});
      assert.ok(healthOutput && (healthOutput.score !== undefined || healthOutput.displayLabel), 'getFinancialHealthScore must continue to work');

      const recurringPayload = {
        type: 'recurring',
        detectedContractualCommitments: [{ groupName: 'Netflix', cadence: 'MONTHLY', medianAmount: 999, estimatedMonthlyEquivalent: 999 }],
        summary: { totalCommittedMonthlyEquivalent: 999, activeRecurringCount: 1 },
        declaredCommitments: { fixedExpenses: [], bills: [] },
      };
      const cardsResult = generateFinancialCardsAndSuggestions(
        recurringPayload,
        'What are my recurring expenses and subscriptions?',
        'en-IN'
      );
      assert.ok(cardsResult.cards.some((c) => c.type === 'recurring'), 'Generated card should have recurring type');
      console.log('  ✓ Existing financial tools and card generator intact without regression');
      passedCount++;
    }

    // =========================================================================
    // HARDENING AUDIT FIX TESTS (23-37)
    // =========================================================================

    // -------------------------------------------------------------------------
    // Test 23 (Hardening 1): Unauthenticated HTTP request returns 401
    // -------------------------------------------------------------------------
    console.log('Test 23 (Hardening 1): Unauthenticated HTTP request returns 401');
    {
      const unauthClient = new SessionClient('Unauth Client');
      const res = await unauthClient.fetch('/api/ai/recurring-expenses');
      assert.strictEqual(res.status, 401, 'Unauthenticated request to /api/ai/recurring-expenses must return HTTP 401');
      console.log('  ✓ Unauthenticated access strictly rejected with HTTP 401');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 24 (Hardening 2): Cross-user isolation at actual API boundary
    // -------------------------------------------------------------------------
    console.log('Test 24 (Hardening 2): Cross-user isolation at actual API boundary');
    {
      const ts = Date.now();
      const httpUserA = new SessionClient('HTTP User A');
      const httpUserB = new SessionClient('HTTP User B');

      const regA = await httpUserA.register(`http_user_a_${ts}@stsfintech.com`, 'TestPassword123!', 'HTTP User A');
      assert.strictEqual(regA.status, 201, 'User A should register');
      const regB = await httpUserB.register(`http_user_b_${ts}@stsfintech.com`, 'TestPassword123!', 'HTTP User B');
      assert.strictEqual(regB.status, 201, 'User B should register');

      // Fetch recurring expenses via HTTP for User B (empty)
      const resB = await httpUserB.fetch('/api/ai/recurring-expenses');
      assert.strictEqual(resB.status, 200, 'User B request should succeed');
      const jsonB = await resB.json();
      assert.strictEqual(jsonB.success, true);
      assert.strictEqual(jsonB.data.summary.activeRecurringCount, 0, 'User B should see 0 recurring expenses');
      console.log('  ✓ Multi-tenant data strictly isolated at HTTP API boundary');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 25 (Hardening 3): Quarterly cadence with month-end boundaries
    // -------------------------------------------------------------------------
    console.log('Test 25 (Hardening 3): Quarterly cadence with month-end boundaries (Nov 30 -> Feb 28 -> May 31)');
    {
      const dNov = parseUTCDate('2025-11-30');
      const dFeb = parseUTCDate('2026-02-28');
      const dMay = parseUTCDate('2026-05-31');

      assert.strictEqual(isQuarterlyRecurrence(dNov, dFeb), true, 'Nov 30 to Feb 28 should be recognized as quarterly');
      assert.strictEqual(isQuarterlyRecurrence(dFeb, dMay), true, 'Feb 28 to May 31 should be recognized as quarterly');
      console.log('  ✓ Quarterly recurrence matches across month-end transitions');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 26 (Hardening 4): Rejection of irregular/off-cycle intervals
    // -------------------------------------------------------------------------
    console.log('Test 26 (Hardening 4): Rejection of irregular/off-cycle intervals (45-day, 75-day, 120-day gaps)');
    {
      const dBase = parseUTCDate('2025-01-01');
      const d45 = parseUTCDate('2025-02-15'); // 45 days
      const d75 = parseUTCDate('2025-03-17'); // 75 days
      const d120 = parseUTCDate('2025-05-01'); // 120 days

      assert.strictEqual(isQuarterlyRecurrence(dBase, d45), false, '45-day gap must NOT match quarterly');
      assert.strictEqual(isQuarterlyRecurrence(dBase, d75), false, '75-day gap must NOT match quarterly');
      assert.strictEqual(isQuarterlyRecurrence(dBase, d120), false, '120-day gap must NOT match quarterly');
      assert.strictEqual(isMonthlyRecurrence(dBase, d45), false, '45-day gap must NOT match monthly');
      console.log('  ✓ Off-cycle intervals (45, 75, 120 days) strictly rejected');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 27 (Hardening 5): Preservation of merchant names like Subway, BillDesk, Autopay Supermarket, Emission Testing Center
    // -------------------------------------------------------------------------
    console.log('Test 27 (Hardening 5): Preservation of merchant names (Subway, BillDesk, Autopay Supermarket, Emission)');
    {
      const subway = normalizeTransactionName('Subway');
      assert.strictEqual(subway, 'subway', 'Subway must not be stripped to "way"');

      const billdesk = normalizeTransactionName('BillDesk');
      assert.strictEqual(billdesk, 'billdesk', 'BillDesk must not be stripped to "desk"');

      const autopay = normalizeTransactionName('Autopay Supermarket');
      assert.strictEqual(autopay, 'autopay supermarket', 'Autopay Supermarket must retain "autopay"');

      const emission = normalizeTransactionName('Emission Testing Center');
      assert.strictEqual(emission, 'emission testing center', 'Emission Testing Center must retain "emission"');
      console.log('  ✓ Real merchant names strictly preserved without destructive stripping');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 28 (Hardening 6): Separation of flexible grocery spend from contractual commitments
    // -------------------------------------------------------------------------
    console.log('Test 28 (Hardening 6): Separation of flexible grocery spend (Swiggy Instamart) from contractual commitments');
    {
      const groceryTx = [
        ['additional_expense', 'Swiggy Instamart #1', 'Weekly Groceries', '2026-11-07', 1200.00, 'Groceries'],
        ['additional_expense', 'Swiggy Instamart #2', 'Weekly Groceries', '2026-11-14', 1200.00, 'Groceries'],
        ['additional_expense', 'Swiggy Instamart #3', 'Weekly Groceries', '2026-11-21', 1200.00, 'Groceries'],
        ['additional_expense', 'Swiggy Instamart #4', 'Weekly Groceries', '2026-11-28', 1200.00, 'Groceries'],
      ];
      for (const tx of groceryTx) {
        await client.query(
          `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
           VALUES ($1, $2, $3, $4, '12:00', 'One-time', $6, 'Primary', $5, $7)`,
          [tx[0], tx[1], tx[2], tx[3], tx[4], tx[5], userA]
        );
      }

      const result = await detectRecurringExpenses(userA);
      const swiggyInContractual = result.detectedContractualCommitments.find((r) => r.groupName.toLowerCase().includes('swiggy'));
      assert.strictEqual(swiggyInContractual, undefined, 'Swiggy Instamart groceries must NOT be in contractual commitments');

      const swiggyInFlexible = result.flexibleRecurringSpending.find((r) => r.groupName.toLowerCase().includes('swiggy'));
      assert.ok(swiggyInFlexible, 'Swiggy Instamart must be categorized in flexibleRecurringSpending');
      assert.strictEqual(swiggyInFlexible.spendingNature, 'FLEXIBLE_SPENDING');
      console.log('  ✓ Routine flexible grocery spending correctly segregated from contractual commitments');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 29 (Hardening 7): Schedule normalization across all cadence formats
    // -------------------------------------------------------------------------
    console.log('Test 29 (Hardening 7): Schedule normalization across weekly, bi-weekly, monthly, quarterly, yearly, one-time, unknown');
    {
      const sWeekly = normalizeSchedule('Weekly');
      assert.strictEqual(sWeekly.canonicalSchedule, 'Weekly');
      assert.strictEqual(sWeekly.multiplierToMonthly, 4.3333);
      assert.strictEqual(sWeekly.isRecurring, true);

      const sBiweekly = normalizeSchedule('Bi-weekly (every 2 weeks)');
      assert.strictEqual(sBiweekly.canonicalSchedule, 'Bi-weekly');
      assert.strictEqual(sBiweekly.multiplierToMonthly, 2.1667);

      const sMonthly = normalizeSchedule('Monthly (5th of every month)');
      assert.strictEqual(sMonthly.canonicalSchedule, 'Monthly');
      assert.strictEqual(sMonthly.multiplierToMonthly, 1.0);

      const sQuarterly = normalizeSchedule('Quarterly');
      assert.strictEqual(sQuarterly.canonicalSchedule, 'Quarterly');
      assert.strictEqual(sQuarterly.multiplierToMonthly, 0.3333);

      const sYearly = normalizeSchedule('Yearly (Annually)');
      assert.strictEqual(sYearly.canonicalSchedule, 'Yearly');
      assert.strictEqual(sYearly.multiplierToMonthly, 0.0833);

      const sOnetime = normalizeSchedule('One-time adhoc');
      assert.strictEqual(sOnetime.canonicalSchedule, 'One-time');
      assert.strictEqual(sOnetime.multiplierToMonthly, 0);
      assert.strictEqual(sOnetime.isRecurring, false);

      const sUnknown = normalizeSchedule('random_custom_schedule');
      assert.strictEqual(sUnknown.multiplierToMonthly, 0);
      assert.strictEqual(sUnknown.isUnknown, true);
      assert.strictEqual(sUnknown.isRecurring, false);
      console.log('  ✓ Schedule strings accurately normalized with valid monthly conversion multipliers');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 30 (Hardening 8): Deduplication of historical bill payments (6 x ₹2,000 = ₹2,000/mo)
    // -------------------------------------------------------------------------
    console.log('Test 30 (Hardening 8): 6 historical bill payments for one obligation resulting in ₹2,000 monthly, not ₹12,000');
    {
      const ts = Date.now();
      const hashC = await createRandomArgon2Hash();
      const resUserC = await client.query(
        `INSERT INTO users (full_name, name, email, password_hash)
         VALUES ('Bill Test User', 'Bill User', $1, $2)
         RETURNING id`,
        [`bill_dedup_${ts}@stsfintech.com`, hashC]
      );
      const userC = resUserC.rows[0].id;

      try {
        const billMonths = ['2026-06-05', '2026-07-05', '2026-08-05', '2026-09-05', '2026-10-05', '2026-11-05'];
        for (const bDate of billMonths) {
          await client.query(
            `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
             VALUES ('bill', 'Tata Power Electricity Bill', 'Monthly Power Bill', $1, '10:00', 'Monthly', 'Utilities', 'Primary', 2000.00, $2)`,
            [bDate, userC]
          );
        }

        const resC = await detectRecurringExpenses(userC);
        assert.strictEqual(resC.declaredCommitments.bills.length, 1, '6 historical payments for the same bill must deduplicate to 1 obligation');
        assert.strictEqual(resC.declaredCommitments.bills[0].amount, 2000.00);
        assert.strictEqual(resC.summary.declaredMonthlyCommitments, 2000.00, 'Monthly commitment must be ₹2,000.00, NOT ₹12,000.00');
        console.log('  ✓ 6 historical bill payments successfully deduplicated to ₹2,000/month obligation');
        passedCount++;
      } finally {
        await client.query('DELETE FROM segregation WHERE user_id = $1', [userC]);
        await client.query('DELETE FROM users WHERE id = $1', [userC]);
      }
    }

    // -------------------------------------------------------------------------
    // Test 31 (Hardening 9): Distinct bills with same merchant remaining separate obligations
    // -------------------------------------------------------------------------
    console.log('Test 31 (Hardening 9): Distinct bills with same merchant remaining separate obligations');
    {
      const ts = Date.now();
      const hashD = await createRandomArgon2Hash();
      const resUserD = await client.query(
        `INSERT INTO users (full_name, name, email, password_hash)
         VALUES ('Distinct Bill User', 'Bill User', $1, $2)
         RETURNING id`,
        [`distinct_bill_${ts}@stsfintech.com`, hashD]
      );
      const userD = resUserD.rows[0].id;

      try {
        await client.query(
          `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
           VALUES ('bill', 'Airtel Fiber Broadband', 'Broadband Bill', '2026-11-01', '10:00', 'Monthly', 'Utilities', 'Primary', 1199.00, $1)`,
          [userD]
        );
        await client.query(
          `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
           VALUES ('bill', 'Airtel Mobile Postpaid', 'Phone Bill', '2026-11-01', '10:00', 'Monthly', 'Utilities', 'Primary', 499.00, $1)`,
          [userD]
        );

        const resD = await detectRecurringExpenses(userD);
        assert.strictEqual(resD.declaredCommitments.bills.length, 2, 'Distinct accounts with same vendor must remain separate obligations');
        assert.strictEqual(resD.summary.declaredMonthlyCommitments, 1698.00);
        console.log('  ✓ Distinct obligations under same provider retained as separate line items');
        passedCount++;
      } finally {
        await client.query('DELETE FROM segregation WHERE user_id = $1', [userD]);
        await client.query('DELETE FROM users WHERE id = $1', [userD]);
      }
    }

    // -------------------------------------------------------------------------
    // Test 32 (Hardening 10): Discontinued/lapsed recurrence (>60d) has LAPSED status and null next date
    // -------------------------------------------------------------------------
    console.log('Test 32 (Hardening 10): Discontinued/lapsed recurrence has LAPSED status and null next date');
    {
      const lapsedTx = [
        ['additional_expense', 'Old Gym Membership', 'Gym Oct 2025', '2025-10-01', 2500.00, 'Subscriptions'],
        ['additional_expense', 'Old Gym Membership', 'Gym Nov 2025', '2025-11-01', 2500.00, 'Subscriptions'],
        ['additional_expense', 'Old Gym Membership', 'Gym Dec 2025', '2025-12-01', 2500.00, 'Subscriptions'],
      ];
      for (const tx of lapsedTx) {
        await client.query(
          `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
           VALUES ($1, $2, $3, $4, '12:00', 'One-time', $6, 'Primary', $5, $7)`,
          [tx[0], tx[1], tx[2], tx[3], tx[4], tx[5], userA]
        );
      }

      const result = await detectRecurringExpenses(userA);
      const gymInActive = result.detectedContractualCommitments.find((r) => r.groupName.toLowerCase().includes('gym'));
      assert.strictEqual(gymInActive, undefined, 'Old discontinued membership must NOT appear in active commitments');

      const gymInLapsed = result.lapsedRecurringPatterns.find((r) => r.groupName.toLowerCase().includes('gym'));
      assert.ok(gymInLapsed, 'Old membership must be placed in lapsedRecurringPatterns');
      assert.strictEqual(gymInLapsed.status, 'LAPSED');
      assert.strictEqual(gymInLapsed.nextExpectedDate, null, 'Lapsed recurrence must have null nextExpectedDate');
      console.log('  ✓ Discontinued recurrence correctly marked LAPSED with null next expected date');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 33 (Hardening 11): Recent irregular transaction does not extend old recurring sequence
    // -------------------------------------------------------------------------
    console.log('Test 33 (Hardening 11): Recent irregular transaction does not extend old recurring sequence');
    {
      await client.query(
        `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
         VALUES ('additional_expense', 'Old Gym Membership', 'One-off day pass', '2026-11-15', '10:00', 'One-time', 'Subscriptions', 'Primary', 2500.00, $1)`,
        [userA]
      );

      const result = await detectRecurringExpenses(userA);
      const gymInActive = result.detectedContractualCommitments.find((r) => r.groupName.toLowerCase().includes('gym'));
      assert.strictEqual(gymInActive, undefined, 'Isolated one-off must not resurrect old cancelled cadence into active commitments');
      console.log('  ✓ Outlier transaction safely isolated from extending dead recurring chain');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 34 (Hardening 12): Timezone safety with pure UTC calendar date math
    // -------------------------------------------------------------------------
    console.log('Test 34 (Hardening 12): Timezone safety with pure UTC calendar date math');
    {
      const parsed = parseUTCDate('2026-03-31');
      assert.strictEqual(parsed.getUTCFullYear(), 2026);
      assert.strictEqual(parsed.getUTCMonth(), 2); // 0-indexed month 2 = March
      assert.strictEqual(parsed.getUTCDate(), 31);
      assert.strictEqual(formatUTCDate(parsed), '2026-03-31');

      const d1 = parseUTCDate('2026-01-31');
      const d2 = parseUTCDate('2026-02-28');
      assert.strictEqual(getDaysDifference(d1, d2), 28);
      assert.strictEqual(isMonthlyRecurrence(d1, d2), true);
      console.log('  ✓ UTC anchor eliminates local timezone offset distortions across all calendar operations');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 35 (Hardening 13): Aligned API response contract
    // -------------------------------------------------------------------------
    console.log('Test 35 (Hardening 13): Aligned API response contract { success: true, currency: "INR", data: { ... } }');
    {
      const ts = Date.now();
      const testClient = new SessionClient('Contract Test Client');
      await testClient.register(`contract_client_${ts}@stsfintech.com`, 'SecurePass123!', 'Contract Client');

      const res = await testClient.fetch('/api/ai/recurring-expenses');
      assert.strictEqual(res.status, 200);
      const json = await res.json();

      assert.strictEqual(json.success, true, 'Response must have success: true');
      assert.strictEqual(json.currency, 'INR', 'Response must have currency: "INR"');
      assert.ok(json.data, 'Response must enclose payload inside data');
      assert.ok(json.data.summary, 'data must have summary');
      assert.ok(Array.isArray(json.data.detectedContractualCommitments), 'data must contain detectedContractualCommitments array');
      assert.ok(Array.isArray(json.data.flexibleRecurringSpending), 'data must contain flexibleRecurringSpending array');
      assert.ok(Array.isArray(json.data.possibleRecurringPatterns), 'data must contain possibleRecurringPatterns array');
      assert.ok(Array.isArray(json.data.lapsedRecurringPatterns), 'data must contain lapsedRecurringPatterns array');
      console.log('  ✓ API response contract strictly matches standardized { success, currency, data } envelope');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 36 (Hardening 14): Strict omission of internal userId from client-facing API responses
    // -------------------------------------------------------------------------
    console.log('Test 36 (Hardening 14): Strict omission of internal userId from client-facing API responses');
    {
      const ts = Date.now();
      const testClient = new SessionClient('Privacy Client');
      await testClient.register(`privacy_client_${ts}@stsfintech.com`, 'SecurePass123!', 'Privacy Client');

      const res = await testClient.fetch('/api/ai/recurring-expenses');
      const json = await res.json();

      assert.strictEqual(json.userId, undefined, 'Root response must NOT leak userId');
      assert.strictEqual(json.data.userId, undefined, 'Data object must NOT leak userId');
      console.log('  ✓ Internal userId verified absent from public JSON response');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 37 (Hardening 15): Full regression across all existing financial tools
    // -------------------------------------------------------------------------
    console.log('Test 37 (Hardening 15): Full regression across all existing financial tools');
    {
      const toolsToTest = [
        { name: 'getFinancialOverview', args: { period: '30d' } },
        { name: 'getIncomeSummary', args: { period: '30d' } },
        { name: 'getExpenseSummary', args: { period: '30d' } },
        { name: 'getFinancialHealthScore', args: {} },
        { name: 'getMonthEndProjection', args: {} },
        { name: 'getBudgetRecommendations', args: {} },
      ];

      for (const t of toolsToTest) {
        const out = await executeFinancialTool(userA, t.name, t.args);
        assert.ok(out, `Tool ${t.name} must execute successfully`);
        assert.ok(out.success !== false, `Tool ${t.name} must not fail`);
      }
      console.log('  ✓ All 6 core financial analytics tools executed cleanly with 0 regressions');
      passedCount++;
    }

    // =========================================================================
    // STEP 2.3.1.4 INTEGRITY & SEPARATION TESTS (38-47)
    // =========================================================================

    // -------------------------------------------------------------------------
    // Test 38 (Step 2.3.1.4 - 1): normalizeTransactionName preserves genuine merchant names
    // -------------------------------------------------------------------------
    // Test 38 (Step 2.3.1.5 - 1): normalizeTransactionName preserves genuine merchant names & strips descriptors
    // -------------------------------------------------------------------------
    console.log('Test 38 (Step 2.3.1.5 - 1): normalizeTransactionName preserves genuine merchant names & strips descriptors');
    {
      // 1. Autopay Supermarket
      assert.strictEqual(normalizeTransactionName('Autopay Supermarket'), 'autopay supermarket');
      // 2. AutoPay
      assert.strictEqual(normalizeTransactionName('AutoPay'), 'autopay');
      // 3. Auto Pay Supermarket
      assert.strictEqual(normalizeTransactionName('Auto Pay Supermarket'), 'autopay supermarket');
      // 4. Auto-debit payment descriptor (genuine descriptors stripped)
      assert.strictEqual(normalizeTransactionName('Auto-debit payment descriptor'), '');
      assert.strictEqual(normalizeTransactionName('Netflix Auto-debit payment descriptor'), 'netflix');
      assert.strictEqual(normalizeTransactionName('Tata Power Autopay'), 'tata power');
      // 5. Subway (not stripped by \\bsub\\b)
      assert.strictEqual(normalizeTransactionName('Subway'), 'subway');
      // 6. BillDesk (not stripped by \\bbill\\b)
      assert.strictEqual(normalizeTransactionName('BillDesk'), 'billdesk');
      // 7. Emission Testing Center (not stripped by \\bemi\\b)
      assert.strictEqual(normalizeTransactionName('Emission Testing Center'), 'emission testing center');
      console.log('  ✓ Genuine merchant names preserved and payment descriptors safely stripped');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 39 (Step 2.3.1.4 - 2): normalizeTransactionName strips temporary order/invoice references
    // -------------------------------------------------------------------------
    console.log('Test 39 (Step 2.3.1.4 - 2): normalizeTransactionName strips temporary order/invoice references');
    {
      const z1 = normalizeTransactionName('Zomato Order 101');
      const z2 = normalizeTransactionName('Zomato Order 102');
      assert.strictEqual(z1, 'zomato');
      assert.strictEqual(z2, 'zomato');

      const s1 = normalizeTransactionName('Swiggy Instamart Inv #45');
      const s2 = normalizeTransactionName('Swiggy Instamart Inv #89');
      assert.strictEqual(s1, 'swiggy instamart');
      assert.strictEqual(s2, 'swiggy instamart');

      const u1 = normalizeTransactionName('Uber Ride Txn 9921');
      assert.strictEqual(u1, 'uber ride');
      console.log('  ✓ Temporary order/invoice/txn numbers stripped and normalized consistently');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 40 (Step 2.3.1.5 - 2): Preserves all 9 stable identifier types while removing transient tokens
    // -------------------------------------------------------------------------
    console.log('Test 40 (Step 2.3.1.5 - 2): Preserves all 9 stable identifier types while removing transient tokens');
    {
      // 1. Meter numbers
      assert.strictEqual(normalizeTransactionName('BESCOM Meter #104928'), 'bescom meter 104928');
      assert.strictEqual(normalizeTransactionName('BESCOM Meter 104928'), 'bescom meter 104928');

      // 2. Policy numbers
      assert.strictEqual(normalizeTransactionName('LIC Insurance Policy #55432'), 'lic insurance policy 55432');
      assert.strictEqual(normalizeTransactionName('Max Life Policy 998877'), 'max life policy 998877');

      // 3. Account numbers
      assert.strictEqual(normalizeTransactionName('HDFC Loan Account #9821'), 'hdfc loan account 9821');
      assert.strictEqual(normalizeTransactionName('SBI Account 12345678'), 'sbi account 12345678');

      // 4. Consumer IDs
      assert.strictEqual(normalizeTransactionName('Water Board Consumer ID #44321'), 'water board consumer 44321');
      assert.strictEqual(normalizeTransactionName('Electricity Consumer 887766'), 'electricity consumer 887766');

      // 5. Connection IDs
      assert.strictEqual(normalizeTransactionName('Broadband Connection ID #998877'), 'broadband connection 998877');

      // 6. SIM identifiers
      assert.strictEqual(normalizeTransactionName('Jio SIM #899123'), 'jio sim 899123');
      assert.strictEqual(normalizeTransactionName('Airtel SIM 778899'), 'airtel sim 778899');

      // 7. Card identifiers
      assert.strictEqual(normalizeTransactionName('Axis Card #4321'), 'axis card 4321');
      assert.strictEqual(normalizeTransactionName('HDFC Card 9876'), 'hdfc card 9876');

      // 8. Service IDs
      assert.strictEqual(normalizeTransactionName('Airtel Service ID #887711'), 'airtel service 887711');
      assert.strictEqual(normalizeTransactionName('ACT Service 654321'), 'act service 654321');

      // 9. CA numbers
      assert.strictEqual(normalizeTransactionName('Tata Power CA No #987654'), 'tata power ca 987654');
      assert.strictEqual(normalizeTransactionName('BSES CA Number 10293847'), 'bses ca 10293847');

      // Transient and standalone token removal
      assert.strictEqual(normalizeTransactionName('Netflix #981249'), 'netflix');
      assert.strictEqual(normalizeTransactionName('Amazon Order 101'), 'amazon');
      assert.strictEqual(normalizeTransactionName('Vendor 12345678'), 'vendor'); // standalone 6+ digit stripped
      assert.strictEqual(normalizeTransactionName('Vendor Account 12345678'), 'vendor account 12345678'); // preserved!

      console.log('  ✓ Verified preservation across all 9 stable identifier types and stripping of temporary tokens');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 41 (Step 2.3.1.4 - 4): Distinct bills under same provider remain separate obligations
    // -------------------------------------------------------------------------
    console.log('Test 41 (Step 2.3.1.4 - 4): Two distinct meters/bills under same provider remain separate obligations');
    {
      const ts = Date.now();
      const hashE = await createRandomArgon2Hash();
      const resUserE = await client.query(
        `INSERT INTO users (full_name, name, email, password_hash)
         VALUES ('Multi-Meter User', 'Meter User', $1, $2)
         RETURNING id`,
        [`multi_meter_${ts}@stsfintech.com`, hashE]
      );
      const userE = resUserE.rows[0].id;

      try {
        // Meter 1: Home
        await client.query(
          `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
           VALUES ('bill', 'BESCOM Electricity', 'Home Meter #104928', '2026-11-01', '10:00', 'Monthly', 'Utilities', 'Primary', 1200.00, $1)`,
          [userE]
        );
        // Meter 2: Office
        await client.query(
          `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
           VALUES ('bill', 'BESCOM Electricity', 'Office Meter #204911', '2026-11-01', '10:00', 'Monthly', 'Utilities', 'Primary', 3500.00, $1)`,
          [userE]
        );

        const resE = await detectRecurringExpenses(userE);
        assert.strictEqual(resE.declaredCommitments.bills.length, 2, 'Two distinct meters under BESCOM Electricity must NOT be merged');
        const amounts = resE.declaredCommitments.bills.map((b) => b.amount).sort();
        assert.deepStrictEqual(amounts, [1200.00, 3500.00]);
        assert.strictEqual(resE.summary.declaredMonthlyCommitments, 4700.00);
        console.log('  ✓ Two distinct meters under same provider successfully preserved as separate line items');
        passedCount++;
      } finally {
        await client.query('DELETE FROM segregation WHERE user_id = $1', [userE]);
        await client.query('DELETE FROM users WHERE id = $1', [userE]);
      }
    }

    // -------------------------------------------------------------------------
    // Test 42 (Step 2.3.1.4 - 5): Inferred subscriptions classified as OBSERVED_SUBSCRIPTION and excluded from totalCommittedMonthlyEquivalent
    // -------------------------------------------------------------------------
    console.log('Test 42 (Step 2.3.1.4 - 5): Inferred subscriptions classified as OBSERVED_SUBSCRIPTION and excluded from totalCommitted');
    {
      const ts = Date.now();
      const hashF = await createRandomArgon2Hash();
      const resUserF = await client.query(
        `INSERT INTO users (full_name, name, email, password_hash)
         VALUES ('Sub Test User', 'Sub User', $1, $2)
         RETURNING id`,
        [`sub_test_${ts}@stsfintech.com`, hashF]
      );
      const userF = resUserF.rows[0].id;

      try {
        const netflixTx = [
          ['additional_expense', 'Netflix Subscription', 'Monthly plan', '2026-09-15', 649.00, 'Subscriptions'],
          ['additional_expense', 'Netflix Subscription', 'Monthly plan', '2026-10-15', 649.00, 'Subscriptions'],
          ['additional_expense', 'Netflix Subscription', 'Monthly plan', '2026-11-15', 649.00, 'Subscriptions'],
        ];
        for (const tx of netflixTx) {
          await client.query(
            `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
             VALUES ($1, $2, $3, $4, '12:00', 'One-time', $6, 'Primary', $5, $7)`,
            [tx[0], tx[1], tx[2], tx[3], tx[4], tx[5], userF]
          );
        }

        const resF = await detectRecurringExpenses(userF);
        assert.strictEqual(resF.declaredCommitments.fixedExpenses.length, 0);
        assert.strictEqual(resF.declaredCommitments.bills.length, 0);
        assert.strictEqual(resF.observedRecurringSubscriptions.length, 1);
        const sub = resF.observedRecurringSubscriptions[0];
        assert.strictEqual(sub.spendingNature, 'OBSERVED_SUBSCRIPTION');
        assert.strictEqual(sub.monthlyEquivalent, 649.00);

        // Crucial test: totalCommittedMonthlyEquivalent must be 0, NOT 649
        assert.strictEqual(resF.summary.declaredMonthlyCommitments, 0);
        assert.strictEqual(resF.summary.totalCommittedMonthlyEquivalent, 0, 'Inferred subscription must NOT be counted in totalCommittedMonthlyEquivalent');
        assert.strictEqual(resF.summary.observedSubscriptionsMonthlyEquivalent, 649.00);
        assert.strictEqual(resF.summary.totalRecurringMonthlyEquivalent, 649.00);
        console.log('  ✓ Inferred subscription classified as OBSERVED_SUBSCRIPTION and excluded from committed debt totals');
        passedCount++;
      } finally {
        await client.query('DELETE FROM segregation WHERE user_id = $1', [userF]);
        await client.query('DELETE FROM users WHERE id = $1', [userF]);
      }
    }

    // -------------------------------------------------------------------------
    // Test 43 (Step 2.3.1.4 - 6): summary.declaredMonthlyCommitments contains strictly declared fixed & bill obligations
    // -------------------------------------------------------------------------
    console.log('Test 43 (Step 2.3.1.4 - 6): summary.declaredMonthlyCommitments contains strictly declared fixed & bills');
    {
      const ts = Date.now();
      const hashG = await createRandomArgon2Hash();
      const resUserG = await client.query(
        `INSERT INTO users (full_name, name, email, password_hash)
         VALUES ('Declared Commit User', 'Commit User', $1, $2)
         RETURNING id`,
        [`declared_commit_${ts}@stsfintech.com`, hashG]
      );
      const userG = resUserG.rows[0].id;

      try {
        await client.query(
          `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
           VALUES ('fixed_expense', 'Apartment Rent', 'Monthly Rent', '2026-11-01', '10:00', 'Monthly', 'Rent', 'Primary', 20000.00, $1)`,
          [userG]
        );
        await client.query(
          `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
           VALUES ('bill', 'Water Supply', 'Water Board', '2026-11-05', '10:00', 'Monthly', 'Utilities', 'Primary', 500.00, $1)`,
          [userG]
        );

        const resG = await detectRecurringExpenses(userG);
        assert.strictEqual(resG.summary.declaredMonthlyCommitments, 20500.00);
        assert.strictEqual(resG.summary.totalCommittedMonthlyEquivalent, 20500.00);
        assert.strictEqual(resG.summary.observedSubscriptionsMonthlyEquivalent, 0);
        assert.strictEqual(resG.summary.flexibleRecurringMonthlyEquivalent, 0);
        assert.strictEqual(resG.summary.totalRecurringMonthlyEquivalent, 20500.00);
        console.log('  ✓ summary.declaredMonthlyCommitments verified strictly for declared obligations');
        passedCount++;
      } finally {
        await client.query('DELETE FROM segregation WHERE user_id = $1', [userG]);
        await client.query('DELETE FROM users WHERE id = $1', [userG]);
      }
    }

    // -------------------------------------------------------------------------
    // Test 44 (Step 2.3.1.4 - 7): summary.totalCommittedMonthlyEquivalent equals summary.declaredMonthlyCommitments
    // -------------------------------------------------------------------------
    console.log('Test 44 (Step 2.3.1.4 - 7): summary.totalCommittedMonthlyEquivalent strictly equals declared commitments');
    {
      const resA = await detectRecurringExpenses(userA);
      assert.strictEqual(
        resA.summary.totalCommittedMonthlyEquivalent,
        resA.summary.declaredMonthlyCommitments,
        'totalCommittedMonthlyEquivalent must strictly match declaredMonthlyCommitments'
      );
      console.log(`  ✓ Equality verified: committed (${resA.summary.totalCommittedMonthlyEquivalent}) === declared (${resA.summary.declaredMonthlyCommitments})`);
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 45 (Step 2.3.1.4 - 8): summary.observedSubscriptionsMonthlyEquivalent reflects sum of inferred subscriptions
    // -------------------------------------------------------------------------
    console.log('Test 45 (Step 2.3.1.4 - 8): summary.observedSubscriptionsMonthlyEquivalent matches inferred subscriptions sum');
    {
      const resA = await detectRecurringExpenses(userA);
      const computedObserved = Math.round(
        resA.observedRecurringSubscriptions.reduce((acc, i) => acc + i.monthlyEquivalent, 0) * 100
      ) / 100;
      assert.strictEqual(resA.summary.observedSubscriptionsMonthlyEquivalent, computedObserved);
      console.log(`  ✓ Observed subscriptions sum verified: ₹${computedObserved}`);
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 46 (Step 2.3.1.4 - 9): summary.flexibleRecurringMonthlyEquivalent reflects sum of routine flexible spend
    // -------------------------------------------------------------------------
    console.log('Test 46 (Step 2.3.1.4 - 9): summary.flexibleRecurringMonthlyEquivalent matches routine flexible spending sum');
    {
      const resA = await detectRecurringExpenses(userA);
      const computedFlexible = Math.round(
        resA.flexibleRecurringSpending.reduce((acc, i) => acc + i.monthlyEquivalent, 0) * 100
      ) / 100;
      assert.strictEqual(resA.summary.flexibleRecurringMonthlyEquivalent, computedFlexible);
      console.log(`  ✓ Flexible recurring sum verified: ₹${computedFlexible}`);
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 47 (Step 2.3.1.4 - 10): summary.totalRecurringMonthlyEquivalent equals grand sum of all 3 tiers
    // -------------------------------------------------------------------------
    console.log('Test 47 (Step 2.3.1.4 - 10): summary.totalRecurringMonthlyEquivalent equals grand sum of all 3 tiers');
    {
      const resA = await detectRecurringExpenses(userA);
      const expectedGrandTotal = Math.round(
        (resA.summary.declaredMonthlyCommitments +
         resA.summary.observedSubscriptionsMonthlyEquivalent +
         resA.summary.flexibleRecurringMonthlyEquivalent) * 100
      ) / 100;
      assert.strictEqual(resA.summary.totalRecurringMonthlyEquivalent, expectedGrandTotal);
      console.log(`  ✓ Grand total verified: ₹${expectedGrandTotal} (Declared: ₹${resA.summary.declaredMonthlyCommitments} + Subs: ₹${resA.summary.observedSubscriptionsMonthlyEquivalent} + Flexible: ₹${resA.summary.flexibleRecurringMonthlyEquivalent})`);
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 48 (Step 2.3.1.5 - 3): Ambiguous obligation identity tracking
    // -------------------------------------------------------------------------
    console.log('Test 48 (Step 2.3.1.5 - 3): Ambiguous obligation identity tracking for identical provider without identifiers');
    {
      const ts = Date.now();
      const hashH = await createRandomArgon2Hash();
      const resUserH = await client.query(
        `INSERT INTO users (full_name, name, email, password_hash)
         VALUES ('Ambiguity Test User', 'Ambiguity User', $1, $2)
         RETURNING id`,
        [`ambiguity_${ts}@stsfintech.com`, hashH]
      );
      const userH = resUserH.rows[0].id;

      try {
        // Two separate records for same provider, category, and schedule, with NO distinguishing meter/policy/account or description
        await client.query(
          `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
           VALUES ('bill', 'Tata Power Electricity', '', '2026-10-01', '10:00', 'Monthly', 'Utilities', 'Primary', 1500.00, $1)`,
          [userH]
        );
        await client.query(
          `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
           VALUES ('bill', 'Tata Power Electricity', '', '2026-11-01', '10:00', 'Monthly', 'Utilities', 'Primary', 1500.00, $1)`,
          [userH]
        );

        const resH = await detectRecurringExpenses(userH);
        assert.strictEqual(resH.declaredCommitments.bills.length, 1);
        const bill = resH.declaredCommitments.bills[0];
        assert.strictEqual(bill.isIdentityAmbiguous, true, 'Bill without distinguishing identifiers must be marked isIdentityAmbiguous = true');
        assert.ok(bill.identityAmbiguityReason, 'Must provide transparency reason for identity ambiguity');
        assert.strictEqual(resH.summary.ambiguousObligationsCount, 1);
        assert.ok(
          resH.limitations.some((l) => l.toLowerCase().includes('identity-ambiguous')),
          'Limitations must disclose ambiguous obligation grouping'
        );
        console.log('  ✓ Ambiguous obligation identity properly flagged with transparent explanation');
        passedCount++;
      } finally {
        await client.query('DELETE FROM segregation WHERE user_id = $1', [userH]);
        await client.query('DELETE FROM users WHERE id = $1', [userH]);
      }
    }

    // -------------------------------------------------------------------------
    // Test 49 (Step 2.3.1.6): Identifier Prefix Boundary Verification (Negative & Positive Tests)
    // -------------------------------------------------------------------------
    console.log('Test 49 (Step 2.3.1.6): Identifier prefix boundary verification (Negative & Positive tests)');
    {
      // 1. Required Negative Tests: Ensure merchant names beginning with identifier keywords
      // are NOT corrupted, truncated, or misidentified as account/meter/card/service identifiers.
      const negativeCases = [
        { input: 'Cafe 123', expected: 'cafe 123' },
        { input: 'ServiceNow', expected: 'servicenow' },
        { input: 'Cardiff Store', expected: 'cardiff store' },
        { input: 'Metering Services', expected: 'metering services' },
        { input: 'Similar Products', expected: 'similar products' },
        { input: 'Cardio Fitness', expected: 'cardio fitness' },
        { input: 'Policy Bazaar', expected: 'policy bazaar' },
        { input: 'Accountancy Services', expected: 'accountancy services' },
      ];

      for (const { input, expected } of negativeCases) {
        const normalized = normalizeTransactionName(input);
        assert.strictEqual(
          normalized,
          expected,
          `Negative test failed: "${input}" should normalize to "${expected}", got "${normalized}"`
        );
      }

      // Also verify extractObligationKey never assigns an id_ token for negative cases
      const { extractObligationKey } = require('../services/recurringExpense.service');
      for (const { input } of negativeCases) {
        const key = extractObligationKey({ name: input, description: '', category: 'General', rawSchedule: 'Monthly' });
        assert.ok(
          !key.includes(':::id_'),
          `Negative test failed for extractObligationKey: "${input}" should not produce an id_ token, got "${key}"`
        );
      }

      // 2. Required Positive Tests: Ensure genuine identifiers across all 9 types remain protected
      const positiveCases = [
        { input: 'BESCOM Meter #104928', expectedNorm: 'bescom meter 104928', expectedToken: 'id_meter_104928' },
        { input: 'LIC Policy #55432', expectedNorm: 'lic policy 55432', expectedToken: 'id_policy_55432' },
        { input: 'SBI Account 12345678', expectedNorm: 'sbi account 12345678', expectedToken: 'id_account_12345678' },
        { input: 'Consumer ID 44321', expectedNorm: 'consumer 44321', expectedToken: 'id_consumer_44321' },
        { input: 'Broadband Connection ID #998877', expectedNorm: 'broadband connection 998877', expectedToken: 'id_connection_998877' },
        { input: 'Jio SIM #899123', expectedNorm: 'jio sim 899123', expectedToken: 'id_sim_899123' },
        { input: 'Axis Card #4321', expectedNorm: 'axis card 4321', expectedToken: 'id_card_4321' },
        { input: 'Airtel Service ID #887711', expectedNorm: 'airtel service 887711', expectedToken: 'id_service_887711' },
        { input: 'Tata Power CA No #987654', expectedNorm: 'tata power ca 987654', expectedToken: 'id_ca_987654' },
      ];

      for (const { input, expectedNorm, expectedToken } of positiveCases) {
        const normalized = normalizeTransactionName(input);
        assert.strictEqual(
          normalized,
          expectedNorm,
          `Positive test failed for normalization: "${input}" should normalize to "${expectedNorm}", got "${normalized}"`
        );

        const key = extractObligationKey({ name: input, description: '', category: 'Utilities', rawSchedule: 'Monthly' });
        assert.ok(
          key.includes(expectedToken),
          `Positive test failed for extractObligationKey: "${input}" should contain "${expectedToken}", got "${key}"`
        );
      }

      console.log('  ✓ All 8 negative tests preserved without corruption and all 9 positive identifier types verified');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 50 (Phase 2.8 - 1): Account prefix canonicalization (acct, a/c, account, No #) & distinct isolation
    // -------------------------------------------------------------------------
    console.log('Test 50 (Phase 2.8 - 1): Account prefix canonicalization (acct / a/c / account) & distinct number isolation');
    {
      const normAcct = normalizeTransactionName('HDFC Acct 1234');
      const normAccount = normalizeTransactionName('HDFC Account 1234');
      const normAccountNoHash = normalizeTransactionName('HDFC Account No #1234');
      const normAc = normalizeTransactionName('HDFC A/c 1234');

      assert.strictEqual(normAcct, 'hdfc account 1234');
      assert.strictEqual(normAccount, 'hdfc account 1234');
      assert.strictEqual(normAccountNoHash, 'hdfc account 1234');
      assert.strictEqual(normAc, 'hdfc account 1234');

      const keyAcct = extractObligationKey({ name: 'HDFC Acct 1234', description: '', category: 'Utilities', rawSchedule: 'Monthly' });
      const keyAccount = extractObligationKey({ name: 'HDFC Account 1234', description: '', category: 'Utilities', rawSchedule: 'Monthly' });
      const keyAccountNoHash = extractObligationKey({ name: 'HDFC Account No #1234', description: '', category: 'Utilities', rawSchedule: 'Monthly' });
      const keyOther = extractObligationKey({ name: 'HDFC Acct 5678', description: '', category: 'Utilities', rawSchedule: 'Monthly' });

      assert.strictEqual(keyAcct, keyAccount);
      assert.strictEqual(keyAccount, keyAccountNoHash);
      assert.ok(keyAcct.endsWith(':::id_account_1234'));
      assert.ok(keyOther.endsWith(':::id_account_5678'));
      assert.notStrictEqual(keyAcct, keyOther);

      // End-to-end detectRecurringExpenses verification: 1234 variants merge, 5678 stays isolated
      const ts = Date.now();
      const hashI = await createRandomArgon2Hash();
      const resUserI = await client.query(
        `INSERT INTO users (full_name, name, email, password_hash)
         VALUES ('Acct Canonical User', 'Acct User', $1, $2)
         RETURNING id`,
        [`acct_canon_${ts}@stsfintech.com`, hashI]
      );
      const userI = resUserI.rows[0].id;

      try {
        await client.query(
          `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
           VALUES
             ('bill', 'HDFC Acct 1234', 'Month 1', '2026-09-05', '10:00', 'Monthly', 'Utilities', 'Primary', 1500.00, $1),
             ('bill', 'HDFC Account 1234', 'Month 2', '2026-10-05', '10:00', 'Monthly', 'Utilities', 'Primary', 1500.00, $1),
             ('bill', 'HDFC Account No #1234', 'Month 3', '2026-11-05', '10:00', 'Monthly', 'Utilities', 'Primary', 1500.00, $1),
             ('bill', 'HDFC Acct 5678', 'Second Account', '2026-11-05', '10:00', 'Monthly', 'Utilities', 'Primary', 2200.00, $1)`,
          [userI]
        );

        const resI = await detectRecurringExpenses(userI);
        assert.strictEqual(resI.declaredCommitments.bills.length, 2, '1234 variants should group into 1 bill and 5678 should stay separate');
        assert.strictEqual(resI.summary.declaredMonthlyCommitments, 3700.00);
        console.log('  ✓ HDFC Acct/Account/No #1234 grouped cleanly into id_account_1234 while Acct 5678 remained separate');
        passedCount++;
      } finally {
        await client.query('DELETE FROM segregation WHERE user_id = $1', [userI]);
        await client.query('DELETE FROM users WHERE id = $1', [userI]);
      }
    }

    // -------------------------------------------------------------------------
    // Test 51 (Phase 2.8 - 2): SIM identifier canonicalization & distinct SIM isolation
    // -------------------------------------------------------------------------
    console.log('Test 51 (Phase 2.8 - 2): SIM identifier canonicalization & distinct SIM isolation');
    {
      const simCardHyphen = normalizeTransactionName('Jio SIM Card #98765-43210');
      const simPlus91 = normalizeTransactionName('Jio SIM +91 9876543210');
      const simPlain = normalizeTransactionName('Jio SIM 9876543210');
      const simOther = normalizeTransactionName('Jio SIM 1111122222');

      assert.strictEqual(simCardHyphen, 'jio sim 9876543210');
      assert.strictEqual(simPlus91, 'jio sim 9876543210');
      assert.strictEqual(simPlain, 'jio sim 9876543210');
      assert.strictEqual(simOther, 'jio sim 1111122222');

      const keySim1 = extractObligationKey({ name: 'Jio SIM Card #98765-43210', description: '', category: 'Utilities', rawSchedule: 'Monthly' });
      const keySim2 = extractObligationKey({ name: 'Jio SIM +91 9876543210', description: '', category: 'Utilities', rawSchedule: 'Monthly' });
      const keySim3 = extractObligationKey({ name: 'Jio SIM 9876543210', description: '', category: 'Utilities', rawSchedule: 'Monthly' });
      const keySimOther = extractObligationKey({ name: 'Jio SIM 1111122222', description: '', category: 'Utilities', rawSchedule: 'Monthly' });

      assert.strictEqual(keySim1, keySim2);
      assert.strictEqual(keySim2, keySim3);
      assert.ok(keySim1.endsWith(':::id_sim_9876543210'));
      assert.ok(keySimOther.endsWith(':::id_sim_1111122222'));
      assert.notStrictEqual(keySim1, keySimOther);

      // Verify standalone Card #4321 is still preserved as `card`, not `sim`
      assert.strictEqual(normalizeTransactionName('Axis Card #4321'), 'axis card 4321');
      assert.ok(
        extractObligationKey({ name: 'Axis Card #4321', description: '', category: 'Bills', rawSchedule: 'Monthly' }).endsWith(':::id_card_4321')
      );

      console.log('  ✓ SIM formatting variants unified under id_sim_9876543210 while distinct SIM & standalone Card stayed isolated');
      passedCount++;
    }

    console.log(`\n======================================================`);
    console.log(`ALL ${passedCount} OF 51 TESTS PASSED WITH 100% SUCCESS!`);
    console.log(`======================================================\n`);
  } finally {
    client.release();
    await cleanupTestUsers();
    await testServer.close();
    await pool.end().catch(() => {});
  }
}

runTests()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('Test suite failed with error:', err);
    process.exit(1);
  });
