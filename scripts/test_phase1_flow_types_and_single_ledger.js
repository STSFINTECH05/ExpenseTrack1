#!/usr/bin/env node
/**
 * STS FINTECH PRIVATE LIMITED
 * Phase 1 Closeout Verification Suite:
 * 1. Flow-type & excluded_from_totals compliance across EVERY backend reader & AI tool:
 *    - /api/dashboard/summary & /api/summary
 *    - /api/ai/analytics (30d, currentMonth, monthly), /api/ai/insights, /api/ai/comparison/monthly, /api/ai/comparison/yearly
 *    - /api/ai/recurring-expenses & detectRecurringExpenses
 *    - /api/ai/spending-anomalies & getRecentSpendingVariance & evaluateTransactionAgainstHistory
 *    - financialTools.service.js executeFinancialTool (all reporting tools + search_transactions)
 *    - transactionIntent.service.js searchUserTransactions
 *    - routes/aiMicroservice.routes.js lookupPersonalMerchantMemory
 * 2. Cash withdrawal storage invariant:
 *    - type='cash_withdrawal' -> stored as additional_expense, flow_type='expense',
 *      flow_nature='additional', excluded_from_totals=false, category='Cash Withdrawal'
 * 3. Single-ledger finance_records cleanup:
 *    - Deleting all segregation rows for a user returns [] on GET /api/segregation & GET /api/finance-records
 *    - Legacy finance_records rows never resurrect
 *    - PUT/DELETE against a finance_records-only ID returns 404 and never mutates finance_records or another segregation row
 *    - POST/PUT/DELETE on /api/segregation and actionExecution.service.js leave finance_records completely untouched
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const assert = require('assert');
const http = require('http');

const app = require('../server');
const pool = require('../db');
const { assertTestDatabase } = require('./testDbGuard');
const { getIstTodayString, addCalendarDays } = require('../utils/istDate');
const { executeFinancialTool } = require('../services/financialTools.service');
const { evaluateTransactionAgainstHistory, getRecentSpendingVariance } = require('../services/personalAnomaly.service');
const { searchUserTransactions } = require('../services/transactionIntent.service');
const { preparePendingAction, confirmPendingAction } = require('../services/actionExecution.service');

class HttpAgent {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.cookie = '';
    this.csrfToken = '';
  }

  async req(reqPath, options = {}) {
    const opts = { ...options };
    const method = (opts.method || 'GET').toUpperCase();
    if (
      ['POST', 'PUT', 'DELETE', 'PATCH'].includes(method) &&
      !this.csrfToken &&
      reqPath !== '/api/auth/csrf' &&
      reqPath !== '/api/auth/login' &&
      reqPath !== '/api/auth/register'
    ) {
      const csrfRes = await fetch(this.baseUrl + '/api/auth/csrf', {
        headers: this.cookie ? { Cookie: this.cookie } : {},
      });
      const sc = csrfRes.headers.get('set-cookie');
      if (sc) this.cookie = sc.split(';')[0];
      const cj = await csrfRes.json().catch(() => null);
      if (cj && cj.csrfToken) this.csrfToken = cj.csrfToken;
    }

    const headers = { ...(opts.headers || {}) };
    if (this.cookie) headers.Cookie = this.cookie;
    if (this.csrfToken && ['POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) {
      headers['X-CSRF-Token'] = this.csrfToken;
    }
    if (opts.body && typeof opts.body === 'object') {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }

    const res = await fetch(this.baseUrl + reqPath, { ...opts, headers });
    const sc = res.headers.get('set-cookie');
    if (sc) this.cookie = sc.split(';')[0];
    const body = await res.json().catch(() => null);
    if (body && body.csrfToken) this.csrfToken = body.csrfToken;
    return { status: res.status, body };
  }
}

async function main() {
  await assertTestDatabase(pool);
  console.log('=== PHASE 1 FLOW TYPES & SINGLE-LEDGER VERIFICATION ===\n');

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const agent = new HttpAgent(baseUrl);

  let userId = null;
  const testEmail = `phase1_flow_single_${Date.now()}@stsfintech.test`;

  try {
    // Register isolated user
    const reg = await agent.req('/api/auth/register', {
      method: 'POST',
      body: { name: 'Phase1 Flow User', email: testEmail, password: 'StrongTestPassword123!' },
    });
    assert.strictEqual(reg.status, 201);
    userId = reg.body.user.id;

    const today = getIstTodayString();
    const dayNum = parseInt(today.slice(8, 10), 10);
    const prevMonthLastDay = addCalendarDays(today.slice(0, 8) + '01', -1);
    const prevMonthDate = `${prevMonthLastDay.slice(0, 8)}${String(Math.min(dayNum, parseInt(prevMonthLastDay.slice(8, 10), 10))).padStart(2, '0')}`;
    const twoMonthsAgoLastDay = addCalendarDays(prevMonthDate.slice(0, 8) + '01', -1);
    const twoMonthsAgoDate = `${twoMonthsAgoLastDay.slice(0, 8)}${String(Math.min(dayNum, parseInt(twoMonthsAgoLastDay.slice(8, 10), 10))).padStart(2, '0')}`;

    // -----------------------------------------------------------------------
    // 1. Seed real income/expense/bill + cash_withdrawal + 4 neutral flows
    // -----------------------------------------------------------------------
    console.log('▶ [1/5] Creating income, expense, bill, cash_withdrawal & 4 neutral flows...');

    const createEntry = async (payload) => {
      const res = await agent.req('/api/segregation', { method: 'POST', body: payload });
      assert.strictEqual(res.status, 201, `Failed creating ${payload.name}: ${JSON.stringify(res.body)}`);
      return res.body.data;
    };

    const salary = await createEntry({
      type: 'fixed_income',
      name: 'Monthly Salary',
      amount: 100000,
      category: 'Payroll & Salaries',
      date: today,
      schedule: 'Monthly (1st)',
    });
    assert.strictEqual(salary.flow_type, 'income');
    assert.strictEqual(salary.flow_nature, 'fixed');
    assert.strictEqual(salary.excluded_from_totals, false);

    const rent = await createEntry({
      type: 'fixed_expense',
      name: 'Office Rent',
      amount: 20000,
      category: 'Office Rent',
      date: today,
      schedule: 'Monthly (1st)',
    });
    assert.strictEqual(rent.flow_type, 'expense');
    assert.strictEqual(rent.flow_nature, 'fixed');
    assert.strictEqual(rent.excluded_from_totals, false);

    // Cash withdrawal MUST normalize to expense + Cash Withdrawal category
    const atm = await createEntry({
      type: 'cash_withdrawal',
      name: 'HDFC ATM Cash Withdrawal',
      amount: 5000,
      category: 'General',
      date: today,
    });
    assert.strictEqual(atm.type, 'additional_expense');
    assert.strictEqual(atm.flow_type, 'expense');
    assert.strictEqual(atm.flow_nature, 'additional');
    assert.strictEqual(atm.excluded_from_totals, false);
    assert.strictEqual(atm.category, 'Cash Withdrawal');

    // Add older historical expense entries for recurring & anomaly baseline (previous months)
    await createEntry({
      type: 'additional_expense',
      name: 'Cloud Hosting',
      amount: 3000,
      category: 'Infrastructure & Cloud',
      date: twoMonthsAgoDate,
      schedule: 'Monthly (1st)',
    });
    await createEntry({
      type: 'additional_expense',
      name: 'Cloud Hosting',
      amount: 3000,
      category: 'Infrastructure & Cloud',
      date: prevMonthDate,
      schedule: 'Monthly (1st)',
    });
    await createEntry({
      type: 'additional_expense',
      name: 'Cloud Hosting',
      amount: 3000,
      category: 'Infrastructure & Cloud',
      date: today,
      schedule: 'Monthly (1st)',
    });

    // Add 4 huge neutral flows that MUST NOT inflate totals, recurring expenses, or anomalies
    const neutralItems = [
      { type: 'self_transfer', name: 'Own Account Sweep', amount: 500000, category: 'General', date: today },
      { type: 'refund', name: 'Flight Refund', amount: 45000, category: 'General', date: today },
      { type: 'investment', name: 'Index Fund SIP', amount: 250000, category: 'Investment & Yield', date: today },
      { type: 'cc_bill_payment', name: 'HDFC CC Bill Settlement', amount: 180000, category: 'Utilities & Bills', date: today },
    ];
    const createdNeutrals = [];
    for (const ni of neutralItems) {
      const saved = await createEntry(ni);
      assert.strictEqual(saved.flow_type, ni.type);
      assert.strictEqual(saved.flow_nature, 'neutral');
      assert.strictEqual(saved.excluded_from_totals, true);
      createdNeutrals.push(saved);
    }

    // Also add 2 recurring self_transfers across previous months to ensure recurring detector skips neutral flows
    await createEntry({ type: 'self_transfer', name: 'Monthly Wallet Sweep', amount: 75000, category: 'General', date: twoMonthsAgoDate, schedule: 'Monthly (1st)' });
    await createEntry({ type: 'self_transfer', name: 'Monthly Wallet Sweep', amount: 75000, category: 'General', date: prevMonthDate, schedule: 'Monthly (1st)' });
    await createEntry({ type: 'self_transfer', name: 'Monthly Wallet Sweep', amount: 75000, category: 'General', date: today, schedule: 'Monthly (1st)' });

    console.log('  ✔ Entries created; cash_withdrawal normalized and neutral flows marked excluded_from_totals=true.\n');

    // Expected currentMonth totals:
    // Income: 100000 (Monthly Salary)
    // Expenses: 20000 (Office Rent) + 5000 (HDFC ATM Cash Withdrawal) + 3000 (Cloud Hosting) = 28000
    // Savings: 72000

    // -----------------------------------------------------------------------
    // 2. Verify ALL HTTP & Service Readers Exclude Neutral Flows
    // -----------------------------------------------------------------------
    console.log('▶ [2/5] Verifying dashboard summary, AI analytics, insights, comparison, recurring & anomaly endpoints...');

    const dash = await agent.req('/api/dashboard/summary');
    assert.strictEqual(dash.status, 200);
    assert.strictEqual(dash.body.data.totalIncome, 100000);
    assert.strictEqual(dash.body.data.totalExpense, 34000);
    assert.strictEqual(dash.body.data.netBalance, 66000);

    const summaryAlias = await agent.req('/api/summary');
    assert.strictEqual(summaryAlias.status, 200);
    assert.strictEqual(summaryAlias.body.data.totalIncome, 100000);
    assert.strictEqual(summaryAlias.body.data.totalExpense, 34000);

    const aiCurMonth = await agent.req('/api/ai/analytics?period=currentMonth');
    assert.strictEqual(aiCurMonth.status, 200);
    assert.strictEqual(aiCurMonth.body.summary.totalIncome, 100000);
    assert.strictEqual(aiCurMonth.body.summary.totalExpenses, 28000);
    assert.strictEqual(aiCurMonth.body.summary.totalSavings, 72000);
    assert.strictEqual(aiCurMonth.body.summary.totalTransactions, 4);
    assert.ok(aiCurMonth.body.categories.some((c) => c.category === 'Cash Withdrawal' && c.amount === 5000));

    const aiMonthlyHist = await agent.req('/api/ai/analytics?period=monthly');
    assert.strictEqual(aiMonthlyHist.status, 200);
    const curMonthStr = today.slice(0, 7);
    const curHistRow = aiMonthlyHist.body.data.find((m) => m.month === curMonthStr);
    assert.ok(curHistRow, 'Current month must be present in monthly history');
    assert.strictEqual(curHistRow.income, 100000);
    assert.strictEqual(curHistRow.expense, 28000);

    const aiInsights = await agent.req('/api/ai/insights?period=currentMonth');
    assert.strictEqual(aiInsights.status, 200);
    assert.strictEqual(aiInsights.body.summary.totalIncome, 100000);
    assert.strictEqual(aiInsights.body.summary.totalExpenses, 28000);

    const aiCompMonth = await agent.req(`/api/ai/comparison/monthly?date=${today}`);
    assert.strictEqual(aiCompMonth.status, 200);
    assert.strictEqual(aiCompMonth.body.data.currentPeriod.totalIncome, 100000);
    assert.strictEqual(aiCompMonth.body.data.currentPeriod.totalExpenses, 28000);
    assert.strictEqual(aiCompMonth.body.data.previousPeriod.totalExpenses, 3000);

    const aiCompYear = await agent.req(`/api/ai/comparison/yearly?year=${today.slice(0, 4)}`);
    assert.strictEqual(aiCompYear.status, 200);
    assert.strictEqual(aiCompYear.body.data.summary.totalIncome, 100000);
    assert.strictEqual(aiCompYear.body.data.summary.totalExpenses, 34000);

    const aiRecurring = await agent.req('/api/ai/recurring-expenses');
    assert.strictEqual(aiRecurring.status, 200);
    const recNames = (aiRecurring.body.data.recurringExpenses || []).map(
      (r) => r.groupName || r.normalizedIdentifier || r.merchantName || r.normalizedName || ''
    );
    const declaredNames = [
      ...(aiRecurring.body.data.declaredCommitments?.fixedExpenses || []),
      ...(aiRecurring.body.data.declaredCommitments?.bills || []),
    ].map((d) => d.name || '');
    assert.ok(recNames.some((n) => n.toLowerCase().includes('cloud hosting')), 'Cloud Hosting recurring expense must be detected');
    assert.strictEqual(
      [...recNames, ...declaredNames].some((n) => n.toLowerCase().includes('monthly wallet sweep')),
      false,
      'Neutral self_transfer Monthly Wallet Sweep must NOT be reported as recurring expense'
    );

    const aiAnomalies = await agent.req('/api/ai/spending-anomalies?lookbackDays=30&limit=20');
    assert.strictEqual(aiAnomalies.status, 200);
    const anomalyNames = (aiAnomalies.body.data.evaluations || []).map((e) => e.transactionReference?.name);
    for (const ni of neutralItems) {
      assert.strictEqual(anomalyNames.includes(ni.name), false, `Neutral item ${ni.name} must NOT appear in anomaly evaluations`);
    }

    const directNeutralEval = await evaluateTransactionAgainstHistory(userId, createdNeutrals[0].id);
    assert.strictEqual(directNeutralEval.success, false);
    assert.strictEqual(directNeutralEval.status, 'INVALID_TRANSACTION_TYPE');

    // Merchant memory suggest-category must ignore neutral flows & use confirmed expense categories
    const memSuggest = await agent.req('/api/ai/microservice/suggest-category', {
      method: 'POST',
      body: {
        name: 'HDFC CC Bill Settlement',
        description: 'Credit card bill payment',
        amount: 180000,
        type: 'additional_expense',
      },
    });
    assert.strictEqual(memSuggest.status, 200);
    assert.notStrictEqual(memSuggest.body.data?.source, 'personal_history_neutral_leak');
    if (memSuggest.body.data?.source === 'personal_history') {
      assert.notStrictEqual(memSuggest.body.data.suggestedCategory, 'Utilities & Bills');
    }

    console.log('  ✔ All HTTP and service readers exclude neutral flows accurately.\n');

    // -----------------------------------------------------------------------
    // 3. Verify ALL AI Chatbot Financial Tools & Search
    // -----------------------------------------------------------------------
    console.log('▶ [3/5] Verifying AI chatbot tools & transaction search...');

    const toolOverview = await executeFinancialTool(userId, 'getFinancialOverview', { period: 'currentMonth' });
    assert.strictEqual(toolOverview.summary.totalIncome, 100000);
    assert.strictEqual(toolOverview.summary.totalExpenses, 28000);

    const toolIncome = await executeFinancialTool(userId, 'getIncomeSummary', { period: 'currentMonth' });
    assert.strictEqual(toolIncome.totalIncome, 100000);

    const toolExpense = await executeFinancialTool(userId, 'getExpenseSummary', { period: 'currentMonth' });
    assert.strictEqual(toolExpense.totalExpenses, 28000);

    const toolSavings = await executeFinancialTool(userId, 'getSavingsSummary', { period: 'currentMonth' });
    assert.strictEqual(toolSavings.totalSavings, 72000);

    const toolCat = await executeFinancialTool(userId, 'getSpendingByCategory', { period: 'currentMonth' });
    const catSum = toolCat.categories.reduce((s, c) => s + (c.amount || 0), 0);
    assert.strictEqual(catSum, 28000);

    const toolTop = await executeFinancialTool(userId, 'getTopSpendingCategories', { period: 'currentMonth', limit: 5 });
    const topSum = toolTop.categories.reduce((s, c) => s + (c.amount || 0), 0);
    assert.strictEqual(topSum, 28000);

    const toolDaily = await executeFinancialTool(userId, 'getDailySpending', { period: 'currentMonth' });
    const dailyTotal = toolDaily.dailyBreakdown.reduce((s, d) => s + d.expense, 0);
    assert.strictEqual(dailyTotal, 28000);

    const toolHealth = await executeFinancialTool(userId, 'getFinancialHealthScore', { period: 'currentMonth' });
    assert.strictEqual(toolHealth.components.savingsRate.value, 72);
    assert.strictEqual(toolHealth.components.expenseToIncome.ratio, 0.28);

    const toolProj = await executeFinancialTool(userId, 'getMonthEndProjection', { targetDate: today });
    assert.strictEqual(toolProj.actualExpenseToDate, 28000);

    const toolBudget = await executeFinancialTool(userId, 'getBudgetRecommendations', { period: 'currentMonth' });
    assert.strictEqual(toolBudget.verifiedIncomeBasis, 100000);
    assert.strictEqual(toolBudget.totalExpenses, 28000);

    const toolRec = await executeFinancialTool(userId, 'getRecurringExpenses', {});
    assert.strictEqual(
      (toolRec.recurringExpenses || []).some((r) =>
        (r.groupName || r.normalizedIdentifier || r.merchantName || '').toLowerCase().includes('monthly wallet sweep')
      ),
      false
    );

    const toolVar = await getRecentSpendingVariance(userId, { lookbackDays: 30, limit: 20 });
    assert.strictEqual(
      (toolVar.evaluations || []).some((e) => e.transactionReference?.name === 'Own Account Sweep'),
      false
    );

    // Search CAN find neutral flows and preserves their flow_type / excluded_from_totals metadata
    const searchNeutral = await searchUserTransactions(userId, { query: 'Own Account Sweep', limit: 5 });
    assert.strictEqual(searchNeutral.length, 1);
    assert.strictEqual(searchNeutral[0].flow_type, 'self_transfer');
    assert.strictEqual(searchNeutral[0].excluded_from_totals, true);

    console.log('  ✔ All AI chatbot financial tools exclude neutral flows; search preserves flow metadata.\n');

    // -----------------------------------------------------------------------
    // 4. Verify PUT sets is_user_edited = TRUE
    // -----------------------------------------------------------------------
    console.log('▶ [4/5] Verifying PUT /api/segregation/:id sets is_user_edited = TRUE...');
    const editRes = await agent.req(`/api/segregation/${atm.id}`, {
      method: 'PUT',
      body: {
        name: 'HDFC ATM Cash Withdrawal Edited',
        amount: 5500,
        category: 'Cash Withdrawal',
        date: today,
      },
    });
    assert.strictEqual(editRes.status, 200);
    assert.strictEqual(editRes.body.data.is_user_edited, true);
    assert.strictEqual(editRes.body.data.amount, 5500);
    console.log('  ✔ PUT /api/segregation/:id marked is_user_edited = true.\n');

    // -----------------------------------------------------------------------
    // 5. Verify Single-Ledger finance_records Isolation & Non-Resurrection
    // -----------------------------------------------------------------------
    console.log('▶ [5/5] Verifying finance_records fallback/dual-write/cross-mutation removal...');

    // Verify no writes went into finance_records during all the above creates/edits
    const finCountRes = await pool.query('SELECT COUNT(*)::int AS c FROM finance_records WHERE user_id = $1;', [userId]);
    assert.strictEqual(finCountRes.rows[0].c, 0, 'finance_records must have 0 rows from segregation API writes');

    // Seed legacy rows directly into finance_records (no matching segregation id)
    const finSeed1 = await pool.query(
      `INSERT INTO finance_records (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'Legacy Fin Only Row', 'Old table row', $2, '10:00', 'One-time', 'General', 'Primary Wallet', 4200, $1)
       RETURNING id;`,
      [userId, today]
    );
    const finOnlyId = finSeed1.rows[0].id;

    // Seed a finance_records row with same name & amount as a segregation row before deleting all segregation rows
    const finSeed2 = await pool.query(
      `INSERT INTO finance_records (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('fixed_income', 'Monthly Salary', 'Old mirrored row', $2, '10:00', 'Monthly (1st)', 'Payroll & Salaries', 'Primary Wallet', 100000, $1)
       RETURNING id;`,
      [userId, today]
    );
    const finMirrorId = finSeed2.rows[0].id;

    // Attempt PUT and DELETE on finOnlyId (when not in segregation) -> MUST 404 & leave finance_records untouched
    // Make sure finOnlyId does not collide with any segregation id
    await pool.query('DELETE FROM segregation WHERE id = $1 AND user_id = $2;', [finOnlyId, userId]);
    const putFinOnly = await agent.req(`/api/segregation/${finOnlyId}`, {
      method: 'PUT',
      body: { name: 'Should Not Touch Fin', amount: 999 },
    });
    assert.strictEqual(putFinOnly.status, 404);

    const delFinOnly = await agent.req(`/api/segregation/${finOnlyId}`, {
      method: 'DELETE',
    });
    assert.strictEqual(delFinOnly.status, 404);

    // Also test AI actionExecution service cannot target finance_records-only ID
    await assert.rejects(
      () =>
        preparePendingAction({
          userId,
          actionProposal: {
            action: 'UPDATE_TRANSACTION',
            target_transaction_id: finOnlyId,
            proposed_changes: { amount: 999 },
          },
        }),
      (err) => err && err.code === 'TARGET_NOT_FOUND'
    );

    const finStillIntact = await pool.query(
      `SELECT id, name, amount FROM finance_records WHERE id IN ($1, $2) ORDER BY id ASC;`,
      [finOnlyId, finMirrorId]
    );
    assert.strictEqual(finStillIntact.rows.length, 2);
    assert.strictEqual(finStillIntact.rows[0].name, 'Legacy Fin Only Row');
    assert.strictEqual(parseFloat(finStillIntact.rows[0].amount), 4200);

    // Delete EVERY segregation row for this user via API
    const allSegBeforeDel = await agent.req('/api/segregation');
    assert.strictEqual(allSegBeforeDel.status, 200);
    for (const row of allSegBeforeDel.body.data) {
      const dr = await agent.req(`/api/segregation/${row.id}`, { method: 'DELETE' });
      assert.strictEqual(dr.status, 200);
    }

    // Now GET /api/segregation AND GET /api/finance-records MUST return [] (no fallback resurrection!)
    const segAfterDeleteAll = await agent.req('/api/segregation');
    assert.strictEqual(segAfterDeleteAll.status, 200);
    assert.deepStrictEqual(segAfterDeleteAll.body.data, []);

    const finAliasAfterDeleteAll = await agent.req('/api/finance-records');
    assert.strictEqual(finAliasAfterDeleteAll.status, 200);
    assert.deepStrictEqual(finAliasAfterDeleteAll.body.data, []);

    // Confirm legacy finance_records rows were NOT deleted either
    const finCountEnd = await pool.query('SELECT COUNT(*)::int AS c FROM finance_records WHERE user_id = $1;', [userId]);
    assert.strictEqual(finCountEnd.rows[0].c, 2, 'Legacy finance_records rows must stay preserved and untouched');

    console.log('  ✔ Single-ledger segregation invariant verified: zero fallback resurrection, zero cross-table mutation.\n');
    console.log('=== ALL PHASE 1 FLOW TYPE & SINGLE-LEDGER CHECKS PASSED ===');
  } finally {
    if (userId) {
      await pool.query('DELETE FROM ai_pending_actions WHERE user_id = $1;', [userId]).catch(() => {});
      await pool.query('DELETE FROM finance_records WHERE user_id = $1;', [userId]).catch(() => {});
      await pool.query('DELETE FROM segregation WHERE user_id = $1;', [userId]).catch(() => {});
      await pool.query("DELETE FROM user_sessions WHERE (sess->>'userId') = $1::text;", [String(userId)]).catch(() => {});
      await pool.query('DELETE FROM users WHERE id = $1;', [userId]).catch(() => {});
    }
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Phase 1 flow-types/single-ledger test failed:', err);
  process.exitCode = 1;
});
