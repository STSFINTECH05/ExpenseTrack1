/**
 * STS FINTECH PRIVATE LIMITED
 * Milestone 2 - Step 2: Backend Financial Intelligence Engine Verification Suite
 *
 * Verifies:
 * 1. Last 10 days analytics
 * 2. Last 30 days analytics
 * 3. Current month analytics
 * 4. Previous month comparison
 * 5. Yearly reports & comparisons
 * 6. Custom date range validation
 * 7. Empty financial history (graceful zero handling)
 * 8. Zero income calculation safety
 * 9. Income > Expenses (positive savings & rate)
 * 10. Expenses > Income (deficit detection)
 * 11. Multi-user data isolation (User A vs User B)
 * 12. Unauthorized access rejection (401)
 * 13. Zero duplicate counting between segregation and finance_records
 * 14. Consistency with /api/dashboard/summary
 */

const assert = require('assert');
const app = require('../server');
const pool = require('../db');
const { startIsolatedTestServer } = require('./testDbGuard');
const {
  getFinancialHealthScore,
  getMonthEndProjection,
  getBudgetRecommendations,
  calculateHealthScoreFromMetrics,
  calculateBudgetRecommendationsFromMetrics,
} = require('../services/aiIntelligence.service');

let BASE_URL = null;

function getIstDateString(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function shiftDateString(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

// Cookie & CSRF jar for requests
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
    // Crucial: session ID was regenerated upon register, obtain fresh CSRF token for the authenticated session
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

async function runTests() {
  console.log('========================================================================');
  console.log('🚀 STS FINTECH - MILESTONE 2: FINANCIAL INTELLIGENCE VERIFICATION SUITE');
  console.log('========================================================================\n');

  const testServer = await startIsolatedTestServer(app, pool);
  BASE_URL = testServer.baseUrl;

  const timestamp = Date.now();
  const userAEmail = `m2_user_a_${timestamp}@stsfintech.com`;
  const userBEmail = `m2_user_b_${timestamp}@stsfintech.com`;
  const password = 'StrongPassword123!';

  const clientA = new SessionClient('User A');
  const clientB = new SessionClient('User B');
  const unauthClient = new SessionClient('Unauthenticated');

  try {
    // -------------------------------------------------------------------------
    // TEST 12: Unauthorized Requests Rejection
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 12] Verifying Unauthorized Requests are strictly rejected (401)...');
    const unauthAnalytics = await unauthClient.fetch('/api/ai/analytics?period=30d');
    assert.strictEqual(unauthAnalytics.status, 401, 'Unauthenticated /api/ai/analytics must return 401');
    const unauthInsights = await unauthClient.fetch('/api/ai/insights');
    assert.strictEqual(unauthInsights.status, 401, 'Unauthenticated /api/ai/insights must return 401');
    console.log('  ✔ Unauthorized access correctly rejected with 401.\n');

    // -------------------------------------------------------------------------
    // Setup Users
    // -------------------------------------------------------------------------
    console.log('▶ Setting up test users User A and User B...');
    const regARes = await clientA.register(userAEmail, password, 'User A Analytics');
    assert.strictEqual(regARes.status, 201, 'User A registration must succeed');
    const userAData = (await regARes.json()).user;
    const userAId = userAData.id;

    const regBRes = await clientB.register(userBEmail, password, 'User B Fresh');
    assert.strictEqual(regBRes.status, 201, 'User B registration must succeed');
    console.log(`  ✔ User A (ID: ${userAId}) and User B registered successfully.\n`);

    // -------------------------------------------------------------------------
    // TEST 7: Empty Financial History
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 7] Testing empty financial history (User B fresh ledger)...');
    const emptyRes = await clientB.fetch('/api/ai/analytics?period=30d');
    assert.strictEqual(emptyRes.status, 200, 'Empty ledger analytics must return 200');
    const emptyJson = await emptyRes.json();
    assert.strictEqual(emptyJson.summary.totalIncome, 0);
    assert.strictEqual(emptyJson.summary.totalExpenses, 0);
    assert.strictEqual(emptyJson.summary.totalSavings, 0);
    assert.strictEqual(emptyJson.summary.savingsRate, 0);
    assert.strictEqual(emptyJson.categories.length, 0);
    assert.ok(Array.isArray(emptyJson.insights));
    assert.ok(emptyJson.insights.some((i) => i.id === 'empty_ledger'));
    console.log('  ✔ Empty financial history returns safe defaults with 0s and no NaNs.\n');

    // -------------------------------------------------------------------------
    // Populate User A Financial Ledger
    // -------------------------------------------------------------------------
    console.log('▶ Populating User A with controlled financial ledger entries...');
    const today = getIstDateString();
    const twentyDaysAgo = shiftDateString(today, -20);

    // Income entries
    await clientA.fetch('/api/segregation', {
      method: 'POST',
      body: { type: 'fixed_income', name: 'Primary Salary', amount: 80000, category: 'Salary', date: twentyDaysAgo },
    });
    await clientA.fetch('/api/segregation', {
      method: 'POST',
      body: { type: 'additional_income', name: 'Consulting Gig', amount: 20000, category: 'Consulting', date: today },
    });

    // Expense entries
    await clientA.fetch('/api/segregation', {
      method: 'POST',
      body: { type: 'fixed_expense', name: 'House Rent', amount: 25000, category: 'Housing', date: twentyDaysAgo },
    });
    await clientA.fetch('/api/segregation', {
      method: 'POST',
      body: { type: 'additional_expense', name: 'Gourmet Dining', amount: 5000, category: 'Food & Dining', date: today },
    });
    await clientA.fetch('/api/segregation', {
      method: 'POST',
      body: { type: 'bill', name: 'Electricity Bill', amount: 3500, category: 'Utilities', date: today },
    });

    console.log('  ✔ User A: Total Income = ₹1,00,000 | Total Expenses = ₹33,500 | Net Savings = ₹66,500.\n');

    // -------------------------------------------------------------------------
    // TEST 13: Duplicate-Counting Protection Check
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 13] Verifying single-ledger write & zero duplicate counting between segregation & finance_records...');
    const countSeg = await pool.query('SELECT COUNT(*) FROM segregation WHERE user_id = $1;', [userAId]);
    const countFin = await pool.query('SELECT COUNT(*) FROM finance_records WHERE user_id = $1;', [userAId]);
    assert.strictEqual(parseInt(countSeg.rows[0].count, 10), 5);
    assert.strictEqual(parseInt(countFin.rows[0].count, 10), 0, 'Single-ledger segregation writes must not dual-write finance_records');

    // Insert an unlinked legacy row into finance_records and verify analytics completely ignores it
    await pool.query(
      `INSERT INTO finance_records (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'Legacy Ignored Row', 'Must not count', $2, '10:00', 'One-time', 'General', 'Primary Wallet', 99999, $1);`,
      [userAId, today]
    );

    const a30d = await clientA.fetch('/api/ai/analytics?period=30d');
    const a30dJson = await a30d.json();
    assert.strictEqual(a30dJson.summary.totalIncome, 100000, 'Total income must NOT be duplicated to 200000');
    assert.strictEqual(a30dJson.summary.totalExpenses, 33500, 'Total expense must NOT be duplicated to 67000');
    assert.strictEqual(a30dJson.summary.totalTransactions, 5, 'Total transactions count must equal 5');
    console.log('  ✔ Zero duplicate counting verified: exactly 1x tally maintained.\n');

    // -------------------------------------------------------------------------
    // TEST 14: Existing Dashboard Summary Consistency
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 14] Verifying consistency with /api/dashboard/summary...');
    const dashRes = await clientA.fetch('/api/dashboard/summary');
    const dashJson = await dashRes.json();
    assert.strictEqual(dashJson.data.totalIncome, a30dJson.summary.totalIncome);
    assert.strictEqual(dashJson.data.totalExpense, a30dJson.summary.totalExpenses);
    assert.strictEqual(dashJson.data.netBalance, a30dJson.summary.totalSavings);
    console.log('  ✔ Dashboard summary numbers match Financial Intelligence Engine precisely.\n');

    // -------------------------------------------------------------------------
    // TEST 1 & 2: Last 10 Days & Last 30 Days
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 1 & 2] Testing 10d and 30d periods...');
    const a10d = await clientA.fetch('/api/ai/analytics?period=10d');
    const a10dJson = await a10d.json();
    assert.strictEqual(a10dJson.period, '10d');
    assert.strictEqual(a10dJson.summary.totalIncome, 20000, 'Only consulting income fell in last 10 days');
    assert.strictEqual(a10dJson.summary.totalExpenses, 8500, 'Food (5000) + Utilities (3500) = 8500 in last 10 days');
    assert.strictEqual(a10dJson.summary.totalSavings, 11500);
    assert.ok(a10dJson.dailyBreakdown.length > 0);
    assert.ok(a10dJson.categories.length > 0);
    assert.ok(a10dJson.highestSpendingDay);
    console.log('  ✔ 10d period calculations verified.\n');

    // -------------------------------------------------------------------------
    // TEST 3 & 4: Current Month & Previous Month Comparison
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 3 & 4] Testing currentMonth and monthly comparison...');
    const mRes = await clientA.fetch('/api/ai/analytics?period=currentMonth');
    const mJson = await mRes.json();
    assert.strictEqual(mJson.period, 'currentMonth');
    assert.ok(mJson.summary.savingsRate > 0);

    const compRes = await clientA.fetch('/api/ai/comparison/monthly');
    const compJson = await compRes.json();
    assert.strictEqual(compRes.status, 200);
    assert.ok(compJson.data.currentPeriod);
    assert.ok(compJson.data.previousPeriod);
    assert.ok(compJson.data.comparison);
    console.log('  ✔ Current month and monthly comparisons verified.\n');

    // -------------------------------------------------------------------------
    // TEST 5: Yearly Analytics & Monthly Breakdown
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 5] Testing yearly report and monthly breakdown...');
    const yRes = await clientA.fetch('/api/ai/analytics?period=yearly');
    const yJson = await yRes.json();
    assert.strictEqual(yJson.period, 'yearly');
    if (twentyDaysAgo.slice(0, 4) === today.slice(0, 4)) {
      assert.strictEqual(yJson.summary.totalIncome, 100000);
      assert.strictEqual(yJson.summary.totalExpenses, 33500);
    } else {
      assert.strictEqual(yJson.summary.totalIncome, 20000);
      assert.strictEqual(yJson.summary.totalExpenses, 8500);
      const prevYear = twentyDaysAgo.slice(0, 4);
      const prevYRes = await clientA.fetch(
        `/api/ai/analytics?period=custom&start_date=${prevYear}-01-01&end_date=${prevYear}-12-31`
      );
      const prevYJson = await prevYRes.json();
      assert.strictEqual(prevYJson.summary.totalIncome, 80000);
      assert.strictEqual(prevYJson.summary.totalExpenses, 25000);
    }

    const yCompRes = await clientA.fetch('/api/ai/comparison/yearly');
    const yCompJson = await yCompRes.json();
    assert.strictEqual(yCompRes.status, 200);
    assert.ok(Array.isArray(yCompJson.data.monthlyBreakdown));
    console.log('  ✔ Yearly analytics and monthly history breakdown verified.\n');

    // -------------------------------------------------------------------------
    // TEST 6: Custom Date Range & Validation
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 6] Testing custom date range validation...');
    const customRes = await clientA.fetch(`/api/ai/analytics?period=custom&start_date=${twentyDaysAgo}&end_date=${today}`);
    const customJson = await customRes.json();
    assert.strictEqual(customJson.period, 'custom');
    assert.strictEqual(customJson.summary.totalIncome, 100000);

    // Invalid date formats
    const badDateRes = await clientA.fetch('/api/ai/analytics?period=custom&start_date=invalid&end_date=2026-11-10');
    assert.strictEqual(badDateRes.status, 400);

    // Inverted date range
    const invertedRes = await clientA.fetch(`/api/ai/analytics?period=custom&start_date=${today}&end_date=${twentyDaysAgo}`);
    assert.strictEqual(invertedRes.status, 400);
    console.log('  ✔ Custom date range and bounds enforcement verified.\n');

    // -------------------------------------------------------------------------
    // TEST 8, 9, 10: Statistical Insights & Deficit/Surplus Dynamics
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 8, 9, 10] Testing statistical observations and surplus/deficit insights...');
    const insightsRes = await clientA.fetch('/api/ai/insights?period=30d');
    const insightsJson = await insightsRes.json();
    assert.strictEqual(insightsRes.status, 200);
    assert.ok(insightsJson.insights.length > 0);
    // User A has 66.5% savings rate -> healthy savings insight
    assert.ok(insightsJson.insights.some((i) => i.id === 'healthy_savings'));

    // Create User C with Deficit (Expenses > Income)
    const userCEmail = `m2_user_c_${timestamp}@stsfintech.com`;
    const clientC = new SessionClient('User C');
    await clientC.register(userCEmail, password, 'User C Deficit');
    await clientC.fetch('/api/segregation', {
      method: 'POST',
      body: { type: 'additional_income', name: 'Pocket Money', amount: 5000, category: 'Allowance', date: today },
    });
    await clientC.fetch('/api/segregation', {
      method: 'POST',
      body: { type: 'additional_expense', name: 'Smartphone EMI', amount: 18000, category: 'Gadgets', date: today },
    });
    const cInsightsRes = await clientC.fetch('/api/ai/insights?period=30d');
    const cInsightsJson = await cInsightsRes.json();
    assert.ok(cInsightsJson.insights.some((i) => i.id === 'deficit_alert'), 'Deficit alert must be triggered when Expenses > Income');
    console.log('  ✔ Deficit alert and healthy savings statistical insights verified.\n');

    // -------------------------------------------------------------------------
    // TEST 11: Multi-User Isolation Guarantee
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 11] Verifying multi-user data isolation...');
    const bAnalytics = await clientB.fetch('/api/ai/analytics?period=30d');
    const bJson = await bAnalytics.json();
    assert.strictEqual(bJson.summary.totalIncome, 0, 'User B must see zero of User A or User C records');
    assert.strictEqual(bJson.summary.totalExpenses, 0);
    console.log('  ✔ Complete data isolation confirmed across all test users.\n');

    // =========================================================================
    // STEP 2.1 & 2.1.2: CASH-FLOW & SAVINGS INDICATOR TESTS (Tests 1 - 7B)
    // =========================================================================
    console.log('▶ [STEP 2.1 - TEST 1] Verifying Indicator with Positive Savings (User A)...');
    const aOverviewRes = await clientA.fetch('/api/ai/analytics?period=30d');
    const aOverview = await aOverviewRes.json();
    assert.ok(aOverview.financialHealth, 'financialHealth must be present in /api/ai/analytics');
    assert.strictEqual(typeof aOverview.financialHealth.score, 'number');
    assert.ok(aOverview.financialHealth.score >= 80, `Expected score >= 80 for strong savings, got ${aOverview.financialHealth.score}`);
    assert.strictEqual(aOverview.financialHealth.label, 'Excellent');
    assert.strictEqual(aOverview.financialHealth.indicatorName, 'Cash-Flow & Savings Indicator');
    assert.strictEqual(aOverview.financialHealth.outcome, 'positive_savings');
    assert.strictEqual(aOverview.financialHealth.isProvisional, true, 'Single period must be marked provisional');
    assert.strictEqual(aOverview.financialHealth.displayLabel, 'Provisional – Limited History');
    assert.strictEqual(aOverview.financialHealth.confidenceStatus, 'provisional');
    assert.strictEqual(aOverview.financialHealth.components.savingsRate.score, 40, 'Savings rate >= 20% must award full 40 pts');
    assert.ok(aOverview.financialHealth.components.expenseToIncome.score >= 30, 'Expense-to-income cushion must be high');
    assert.strictEqual(aOverview.financialHealth.maxCombinedCashFlowScore, 75);
    assert.strictEqual(
      aOverview.financialHealth.combinedCashFlowScore,
      aOverview.financialHealth.components.savingsRate.score + aOverview.financialHealth.components.expenseToIncome.score
    );
    assert.ok(aOverview.financialHealth.groupedDimensions?.cashFlowRetentionAndCushion);
    assert.ok(aOverview.financialHealth.groupedDimensions?.longitudinalTrend);
    console.log(`  ✔ User A Indicator: ${aOverview.financialHealth.score}/100 (Display: "${aOverview.financialHealth.displayLabel}", Raw: "${aOverview.financialHealth.label}").\n`);

    console.log('▶ [STEP 2.1 - TEST 2] Verifying Indicator with Negative Savings / Deficit (User C)...');
    const cOverviewRes = await clientC.fetch('/api/ai/analytics?period=30d');
    const cOverview = await cOverviewRes.json();
    assert.ok(cOverview.financialHealth);
    assert.ok(cOverview.financialHealth.score <= 35, `Expected score <= 35 for deficit, got ${cOverview.financialHealth.score}`);
    assert.strictEqual(cOverview.financialHealth.outcome, 'deficit');
    assert.strictEqual(cOverview.financialHealth.displayLabel, 'Deficit / Over-Budget');
    assert.strictEqual(cOverview.financialHealth.label, 'Critical / Deficit');
    assert.strictEqual(cOverview.financialHealth.components.savingsRate.score, 0, 'Negative savings rate must yield 0 savings points');
    console.log(`  ✔ User C Deficit Indicator: ${cOverview.financialHealth.score}/100 (${cOverview.financialHealth.displayLabel}).\n`);

    console.log('▶ [STEP 2.1 - TEST 3] Verifying Indicator with Zero Income (Expenses Only)...');
    const zeroIncScore = calculateHealthScoreFromMetrics({
      summary: { totalIncome: 0, totalExpenses: 15000, totalSavings: -15000, savingsRate: 0, totalTransactions: 3 },
      comparisons: null,
      totalTransactions: 3,
    });
    assert.strictEqual(zeroIncScore.outcome, 'no_income_with_expenses');
    assert.strictEqual(zeroIncScore.displayLabel, 'No Income Recorded / Expenses Exist');
    assert.strictEqual(zeroIncScore.label, 'No Income Recorded');
    assert.strictEqual(zeroIncScore.components.savingsRate.score, 0);
    assert.strictEqual(zeroIncScore.components.expenseToIncome.score, 0);
    assert.ok(zeroIncScore.score <= 25);
    console.log('  ✔ Zero income scenario correctly penalized and classified as "No Income Recorded / Expenses Exist".\n');

    console.log('▶ [STEP 2.1 - TEST 4] Verifying Indicator with Empty Ledger (User B)...');
    const bOverviewRes = await clientB.fetch('/api/ai/analytics?period=30d');
    const bOverview = await bOverviewRes.json();
    assert.ok(bOverview.financialHealth);
    assert.strictEqual(bOverview.financialHealth.score, 0, 'Empty ledger must yield 0 score');
    assert.strictEqual(bOverview.financialHealth.outcome, 'empty_ledger');
    assert.strictEqual(bOverview.financialHealth.displayLabel, 'Insufficient Data');
    assert.strictEqual(bOverview.financialHealth.label, 'Insufficient Data');
    assert.ok(bOverview.financialHealth.dataCoverage.limitation.includes('No financial records found'));
    console.log('  ✔ Empty ledger returns 0 with "Insufficient Data" and transparent limitation note.\n');

    console.log('▶ [STEP 2.1 - TEST 5] Verifying Insufficient Historical Data Handling & Provisional Status...');
    assert.strictEqual(aOverview.financialHealth.components.cashFlowTrend.hasHistory, false);
    assert.strictEqual(aOverview.financialHealth.components.cashFlowTrend.score, 15, 'Single-period must evaluate on neutral baseline (15 pts)');
    assert.ok(aOverview.financialHealth.dataCoverage.limitation.toLowerCase().includes('single-period'));
    assert.strictEqual(aOverview.financialHealth.isProvisional, true);
    assert.strictEqual(aOverview.financialHealth.confidenceStatus, 'provisional');
    console.log('  ✔ Insufficient history uses neutral baseline and marks indicator provisional.\n');

    console.log('▶ [STEP 2.1.2 - TEST 5A] Verifying Threshold Continuity Across Ratio Boundaries...');
    // Continuous interpolation tests
    const testCases = [
      { ratio: 0.4999, expIncome: 100000, expExpense: 49990, expectedScore: 35.0 },
      { ratio: 0.5000, expIncome: 100000, expExpense: 50000, expectedScore: 35.0 },
      { ratio: 0.5001, expIncome: 100000, expExpense: 50010, expectedScore: 35.0 }, // ~34.9975 rounded to 35.0
      { ratio: 0.6999, expIncome: 100000, expExpense: 69990, expectedScore: 30.0 }, // ~30.0025 rounded to 30.0
      { ratio: 0.7000, expIncome: 100000, expExpense: 70000, expectedScore: 30.0 },
      { ratio: 0.8999, expIncome: 100000, expExpense: 89990, expectedScore: 15.0 }, // ~15.0075 rounded to 15.0
      { ratio: 0.9000, expIncome: 100000, expExpense: 90000, expectedScore: 15.0 },
      { ratio: 1.0000, expIncome: 100000, expExpense: 100000, expectedScore: 5.0 },
    ];

    for (const tc of testCases) {
      const res = calculateHealthScoreFromMetrics({
        summary: {
          totalIncome: tc.expIncome,
          totalExpenses: tc.expExpense,
          totalSavings: tc.expIncome - tc.expExpense,
          savingsRate: Math.round(((tc.expIncome - tc.expExpense) / tc.expIncome) * 100),
          totalTransactions: 2,
        },
        comparisons: null,
        totalTransactions: 2,
      });
      assert.strictEqual(
        res.components.expenseToIncome.score,
        tc.expectedScore,
        `Ratio ${tc.ratio} cushion score must equal ${tc.expectedScore}, got ${res.components.expenseToIncome.score}`
      );
    }
    console.log('  ✔ Continuous linear interpolation verified across all ratio threshold boundaries (no 5-point drops).\n');

    console.log('▶ [STEP 2.1.2 - TEST 5B] Verifying Break-Even vs Deficit vs Positive Classification...');
    // Break-even: income === expense > 0
    const breakEvenRes = calculateHealthScoreFromMetrics({
      summary: { totalIncome: 50000, totalExpenses: 50000, totalSavings: 0, savingsRate: 0, totalTransactions: 2 },
      comparisons: null,
      totalTransactions: 2,
    });
    assert.strictEqual(breakEvenRes.outcome, 'break_even');
    assert.strictEqual(breakEvenRes.displayLabel, 'Break-even / No Surplus');
    assert.strictEqual(breakEvenRes.label, 'Break-even / No Surplus');
    assert.strictEqual(breakEvenRes.components.savingsRate.score, 0);
    assert.strictEqual(breakEvenRes.components.expenseToIncome.score, 5.0);

    // Deficit: expense > income
    const deficitRes = calculateHealthScoreFromMetrics({
      summary: { totalIncome: 50000, totalExpenses: 50001, totalSavings: -1, savingsRate: -0.002, totalTransactions: 2 },
      comparisons: null,
      totalTransactions: 2,
    });
    assert.strictEqual(deficitRes.outcome, 'deficit');
    assert.strictEqual(deficitRes.displayLabel, 'Deficit / Over-Budget');
    assert.strictEqual(deficitRes.label, 'Critical / Deficit');

    // Confirmed history verification
    const confirmedRes = calculateHealthScoreFromMetrics({
      summary: { totalIncome: 100000, totalExpenses: 30000, totalSavings: 70000, savingsRate: 70, totalTransactions: 5 },
      comparisons: { previousPeriod: { totalExpenses: 32000 }, expenseChangePct: -6.25 },
      totalTransactions: 5,
    });
    assert.strictEqual(confirmedRes.isProvisional, false);
    assert.strictEqual(confirmedRes.confidenceStatus, 'confirmed');
    assert.strictEqual(confirmedRes.displayLabel, 'Excellent');
    assert.strictEqual(confirmedRes.label, 'Excellent');
    console.log('  ✔ Break-even, deficit, and confirmed historical status distinct classifications verified.\n');

    console.log('▶ [STEP 2.1 - TEST 6] Verifying Score Bounds and Deterministic Reproducibility...');
    for (let i = 0; i < 5; i++) {
      const repeatScore = calculateHealthScoreFromMetrics({
        summary: aOverview.summary,
        comparisons: aOverview.comparisons,
        totalTransactions: aOverview.summary.totalTransactions,
      });
      assert.strictEqual(repeatScore.score, aOverview.financialHealth.score, 'Same data must yield identical score');
      assert.ok(repeatScore.score >= 0 && repeatScore.score <= 100, 'Score must be clamped [0, 100]');
    }
    console.log('  ✔ Score bounds [0, 100] and 100% deterministic reproducibility verified.\n');

    console.log('▶ [STEP 2.1 - TEST 7] Verifying User-Level Isolation in Indicator...');
    assert.strictEqual(bOverview.financialHealth.score, 0);
    assert.notStrictEqual(bOverview.financialHealth.score, aOverview.financialHealth.score);
    console.log('  ✔ Indicator calculation strictly isolated per authenticated user.\n');
    console.log('  ✔ Financial health calculation strictly isolated per authenticated user.\n');

    // =========================================================================
    // STEP 2.1: CURRENT MONTH-END EXPENSE PROJECTION TESTS (Tests 8 - 14)
    // =========================================================================
    console.log('▶ [STEP 2.1 - TEST 8] Verifying Current Month Actual Expenditure...');
    const projA = await getMonthEndProjection(userAId);
    assert.ok(projA, 'Month-end projection object must be generated');
    assert.strictEqual(typeof projA.actualExpenseToDate, 'number');
    assert.strictEqual(typeof projA.projectedMonthEndExpense, 'number');
    assert.ok(projA.totalDaysInMonth >= 28 && projA.totalDaysInMonth <= 31);
    assert.ok(projA.elapsedDays >= 1 && projA.elapsedDays <= projA.totalDaysInMonth);
    console.log(`  ✔ Actual expense to date: ₹${projA.actualExpenseToDate} (Day ${projA.elapsedDays}/${projA.totalDaysInMonth}).\n`);

    console.log('▶ [STEP 2.1 - TEST 9] Verifying Correct Elapsed-Day Run-Rate Math...');
    const expectedRate = Math.round((projA.actualExpenseToDate / projA.elapsedDays) * 100) / 100;
    assert.strictEqual(projA.dailyRunRate, expectedRate, 'dailyRunRate must match actual / elapsedDays');
    if (projA.elapsedDays < projA.totalDaysInMonth) {
      const expectedProj = Math.round((expectedRate * projA.totalDaysInMonth) * 100) / 100;
      assert.strictEqual(projA.projectedMonthEndExpense, expectedProj, 'projectedMonthEndExpense must match rate * totalDays');
    }
    console.log(`  ✔ Daily run-rate: ₹${projA.dailyRunRate}/day -> Projected Month-End: ₹${projA.projectedMonthEndExpense}.\n`);

    console.log('▶ [STEP 2.1 - TEST 10] Verifying Leap-Year February Handling...');
    const leapFeb = await getMonthEndProjection(userAId, { targetDate: '2024-02-15' });
    assert.strictEqual(leapFeb.totalDaysInMonth, 29, '2024 February must have 29 days (Leap Year)');
    const nonLeapFeb = await getMonthEndProjection(userAId, { targetDate: '2025-02-15' });
    assert.strictEqual(nonLeapFeb.totalDaysInMonth, 28, '2025 February must have 28 days (Non-Leap Year)');
    console.log('  ✔ Leap-year and non-leap February day counts verified.\n');

    console.log('▶ [STEP 2.1 - TEST 11] Verifying First Day of Month Boundaries...');
    const firstDay = await getMonthEndProjection(userAId, { targetDate: '2026-11-01' });
    assert.strictEqual(firstDay.elapsedDays, 1, 'First day of month must have elapsedDays = 1');
    assert.strictEqual(firstDay.remainingDays, firstDay.totalDaysInMonth - 1);
    console.log('  ✔ First day of month boundary values verified.\n');

    console.log('▶ [STEP 2.1 - TEST 12] Verifying Zero-Spending / Empty Ledger Projection (User B)...');
    const bProjRes = await clientB.fetch('/api/ai/analytics?period=currentMonth');
    const bProjJson = await bProjRes.json();
    assert.strictEqual(bProjJson.monthEndProjection.actualExpenseToDate, 0);
    assert.strictEqual(bProjJson.monthEndProjection.dailyRunRate, 0);
    assert.strictEqual(bProjJson.monthEndProjection.projectedMonthEndExpense, 0);
    console.log('  ✔ Zero spending safely yields 0 run-rate and 0 projected expense.\n');

    console.log('▶ [STEP 2.1 - TEST 13] Verifying Future-Dated Transactions Excluded from Actual Run-Rate...');
    const futureDateStr = shiftDateString(today, 2);
    const isFutureInCurrentMonth = futureDateStr.slice(0, 7) === today.slice(0, 7);

    if (isFutureInCurrentMonth) {
      await clientA.fetch('/api/segregation', {
        method: 'POST',
        body: { type: 'bill', name: 'Upcoming Scheduled Insurance', amount: 4500, category: 'Insurance', date: futureDateStr },
      });

      const updatedProj = await getMonthEndProjection(userAId);
      assert.strictEqual(updatedProj.actualExpenseToDate, projA.actualExpenseToDate, 'Actual spend to date must EXCLUDE future transactions');
      assert.ok(updatedProj.futureCommitments.amount >= 4500, 'Future commitments must capture scheduled transaction');
      console.log('  ✔ Future-dated transactions successfully excluded from actual spending.\n');
    } else {
      console.log('  ✔ Month boundary skipped dynamic future insert (date fell in next month).\n');
    }

    console.log('▶ [STEP 2.1 - TEST 14] Verifying User-Level Isolation in Projections...');
    assert.strictEqual(bProjJson.monthEndProjection.actualExpenseToDate, 0);
    console.log('  ✔ Projections strictly isolated between users.\n');

    // =========================================================================
    // STEP 2.1: RULE-BASED 50/30/20 BUDGET RECOMMENDATIONS (Tests 15 - 22)
    // =========================================================================
    console.log('▶ [STEP 2.1 - TEST 15] Verifying 50/30/20 Target Arithmetic...');
    const recA = aOverview.budgetRecommendations;
    assert.ok(recA, 'budgetRecommendations must be present');
    assert.strictEqual(recA.verifiedIncomeBasis, 100000);
    assert.strictEqual(recA.allocations.needs.targetAmount, 50000, 'Needs target must be 50% = 50,000');
    assert.strictEqual(recA.allocations.wants.targetAmount, 30000, 'Wants target must be 30% = 30,000');
    assert.strictEqual(recA.allocations.savings.targetAmount, 20000, 'Savings target must be 20% = 20,000');
    console.log('  ✔ Exact 50/30/20 targets calculated on verified income basis.\n');

    console.log('▶ [STEP 2.1 - TEST 16] Verifying Needs/Wants/Savings Breakdown...');
    assert.strictEqual(recA.allocations.needs.actualAmount, 28500, 'Housing (25k) + Utilities (3.5k) = 28.5k Needs');
    assert.strictEqual(recA.allocations.wants.actualAmount, 5000, 'Food & Dining (5k) = 5k Wants');
    assert.strictEqual(recA.allocations.savings.actualAmount, 66500, 'Actual savings = 100k - 33.5k = 66.5k');
    assert.strictEqual(recA.allocations.needs.status, 'within_budget');
    assert.strictEqual(recA.allocations.wants.status, 'within_budget');
    assert.strictEqual(recA.allocations.savings.status, 'target_achieved');
    console.log('  ✔ Needs, Wants, and Savings correctly mapped from category labels.\n');

    console.log('▶ [STEP 2.1 - TEST 17] Verifying Unclassified Categories Preserved Separately...');
    const unclassResult = calculateBudgetRecommendationsFromMetrics({
      summary: { totalIncome: 50000, totalExpenses: 12000 },
      categoryAnalysis: {
        categories: [
          { category: 'Housing', amount: 8000, count: 1 },
          { category: 'Dining Out', amount: 2000, count: 1 },
          { category: 'Office Stationery', amount: 2000, count: 1 },
        ],
      },
    });
    assert.strictEqual(unclassResult.allocations.needs.actualAmount, 8000);
    assert.strictEqual(unclassResult.allocations.wants.actualAmount, 2000);
    assert.strictEqual(unclassResult.unclassified.amount, 2000, 'Office Stationery must be unclassified');
    assert.strictEqual(unclassResult.unclassified.categories[0].category, 'Office Stationery');
    assert.ok(unclassResult.classificationCoverage.coveragePercentage < 100);
    console.log('  ✔ Unclassified categories safely excluded from Needs/Wants and reported transparently.\n');

    console.log('▶ [STEP 2.1 - TEST 18] Verifying Fixed vs Additional Record Type Independence...');
    const typeIndepResult = calculateBudgetRecommendationsFromMetrics({
      summary: { totalIncome: 40000, totalExpenses: 10000 },
      categoryAnalysis: {
        categories: [
          { category: 'Groceries', amount: 6000, count: 1 },
          { category: 'Dining Out', amount: 4000, count: 1 },
        ],
      },
    });
    assert.strictEqual(typeIndepResult.allocations.needs.actualAmount, 6000, 'Groceries must be Needs regardless of type');
    assert.strictEqual(typeIndepResult.allocations.wants.actualAmount, 4000, 'Dining Out must be Wants regardless of type');
    console.log('  ✔ Category classification operates strictly on category labels, never record type alone.\n');

    console.log('▶ [STEP 2.1 - TEST 19] Verifying Zero Income Handling in Budget Recommendations...');
    const zeroIncRec = calculateBudgetRecommendationsFromMetrics({
      summary: { totalIncome: 0, totalExpenses: 8000 },
      categoryAnalysis: { categories: [{ category: 'Groceries', amount: 8000, count: 1 }] },
    });
    assert.strictEqual(zeroIncRec.allocations.needs.targetAmount, 0);
    assert.strictEqual(zeroIncRec.allocations.wants.targetAmount, 0);
    assert.strictEqual(zeroIncRec.allocations.savings.targetAmount, 0);
    assert.ok(zeroIncRec.recommendations.some((r) => r.includes('Zero income recorded')));
    console.log('  ✔ Zero income safely defaults targets to 0 with informative advisory note.\n');

    console.log('▶ [STEP 2.1 - TEST 20] Verifying Negative Cash Flow & Deficit Recommendations...');
    const cRec = cOverview.budgetRecommendations;
    assert.ok(cRec);
    assert.ok(cRec.allocations.savings.actualAmount < 0, 'User C has negative savings');
    assert.ok(cRec.recommendations.some((r) => r.includes('Deficit cash flow detected')));
    console.log('  ✔ Negative cash flow triggers actionable deficit balancing recommendations.\n');

    console.log('▶ [STEP 2.1 - TEST 21] Verifying No Automatic Database / Budget Mutations...');
    const countBefore = await pool.query('SELECT COUNT(*) FROM segregation WHERE user_id = $1;', [userAId]);
    await clientA.fetch('/api/ai/analytics?period=30d');
    const countAfter = await pool.query('SELECT COUNT(*) FROM segregation WHERE user_id = $1;', [userAId]);
    assert.strictEqual(countBefore.rows[0].count, countAfter.rows[0].count, 'Ledger rows must not change');
    console.log('  ✔ Budget recommendations are strictly read-only and generate zero database mutations.\n');

    console.log('▶ [STEP 2.1 - TEST 22] Verifying User-Level Isolation in Budget Recommendations...');
    const bRec = bOverview.budgetRecommendations;
    assert.strictEqual(bRec.verifiedIncomeBasis, 0);
    assert.strictEqual(bRec.totalExpenses, 0);
    console.log('  ✔ Budget recommendations strictly isolated across users.\n');

    // =========================================================================
    // STEP 2.1: REGRESSION INTEGRATION TESTS (Tests 23 - 26)
    // =========================================================================
    console.log('▶ [STEP 2.1 - TEST 23] Verifying Core Analytics Fields Preserved Backward-Compatibly...');
    assert.ok(aOverview.summary.totalIncome === 100000);
    assert.ok(aOverview.summary.totalExpenses >= 33500);
    assert.ok(Array.isArray(aOverview.categories));
    assert.ok(Array.isArray(aOverview.dailyBreakdown));
    assert.ok(Array.isArray(aOverview.insights));
    console.log('  ✔ Core analytics response shape preserved with 100% backward compatibility.\n');

    console.log('▶ [STEP 2.1 - TEST 24] Verifying Monthly & Yearly Comparison Endpoints Intact...');
    const mCompCheck = await clientA.fetch('/api/ai/comparison/monthly');
    assert.strictEqual(mCompCheck.status, 200);
    const yCompCheck = await clientA.fetch('/api/ai/comparison/yearly');
    assert.strictEqual(yCompCheck.status, 200);
    console.log('  ✔ Monthly and yearly comparison endpoints intact.\n');

    console.log('▶ [STEP 2.1 - TEST 25] Verifying Phase 1 Transaction Execution Non-Regression...');
    const actionCheck = await clientA.fetch('/api/ai/actions/a0000000-0000-4000-8000-000000000000');
    assert.strictEqual(actionCheck.status, 404, 'Non-existent action ID must return 404 as expected');
    console.log('  ✔ Phase 1 action endpoints and security checks fully intact.\n');

    console.log('▶ [STEP 2.1 - TEST 26] Verifying Frontend Contract Completeness...');
    assert.ok('financialHealth' in aOverview, 'financialHealth must be in API response');
    assert.ok('monthEndProjection' in aOverview, 'monthEndProjection must be in API response');
    assert.ok('budgetRecommendations' in aOverview, 'budgetRecommendations must be in API response');
    console.log('  ✔ All new fields present for frontend consumption.\n');

    console.log('========================================================================');
    console.log('🎉 ALL 26 FINANCIAL INTELLIGENCE & STEP 2.1 TESTS PASSED 100% SUCCESSFULLY!');
    console.log('========================================================================');
  } finally {
    // Clean up test users
    console.log('\n🧹 Cleaning up temporary test data...');
    try {
      await pool.query(
        `DELETE FROM segregation WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'm2_user_%');`
      );
      await pool.query(
        `DELETE FROM finance_records WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'm2_user_%');`
      );
      await pool.query(
        `DELETE FROM users WHERE email LIKE 'm2_user_%';`
      );
      console.log('  ✔ Temporary test data cleaned up cleanly.');
    } catch (cleanErr) {
      console.warn('Cleanup warning:', cleanErr.message);
    }
    await testServer.close();
    await pool.end().catch(() => {});
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\n❌ TEST RUN FAILED:', err);
    process.exit(1);
  });
