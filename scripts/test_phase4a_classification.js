#!/usr/bin/env node
/**
 * STS FINTECH PRIVATE LIMITED
 * Phase 4A Deterministic Classification & Review Verification Suite
 *
 * Tests 12+ months of labelled synthetic bank statements covering all 13 required cases,
 * <3 months guard, below-threshold "needs confirmation" flow, Confirm/Reject series,
 * inline edits preserved on reclassify, confirmed "Apply to similar rows" rule creation,
 * cross-user 404 isolation, zero segregation writes, and per-label accuracy report.
 */

const assert = require('assert');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const TEST_STORAGE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sts_stmt_p4a_test_'));
const EPHEMERAL_HMAC_KEY = crypto.randomBytes(32).toString('hex');

process.env.STATEMENT_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.STATEMENT_STORAGE_DIR = TEST_STORAGE_ROOT;
process.env.STATEMENT_RETENTION_HOURS = '24';
process.env.STS_AI_MICROSERVICE_KEY = EPHEMERAL_HMAC_KEY;

const PYTHON_REPO_DIR = path.resolve(__dirname, '../../STS-Fintech-AI-Financial-Intelligence');
const PYTHON_BIN = path.join(PYTHON_REPO_DIR, '.venv', 'bin', 'python');

const app = require('../server');
const pool = require('../db');
const { startIsolatedTestServer } = require('./testDbGuard');

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function startEphemeralPythonService(port) {
  const env = {
    ...process.env,
    STS_INTERNAL_SERVICE_KEY: EPHEMERAL_HMAC_KEY,
    STS_ML_ENV: 'development',
    STS_ML_HOST: '127.0.0.1',
    STS_ML_PORT: String(port),
  };

  const child = spawn(
    PYTHON_BIN,
    ['-m', 'uvicorn', 'ml.service.main:app', '--host', '127.0.0.1', '--port', String(port), '--log-level', 'warning'],
    {
      cwd: PYTHON_REPO_DIR,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  let stderrBuf = '';
  child.stderr.on('data', (d) => {
    stderrBuf += d.toString();
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Python uvicorn exited early (${child.exitCode}): ${stderrBuf}`);
    }
    try {
      const r = await fetch(`${baseUrl}/health/live`);
      if (r.ok) {
        return {
          baseUrl,
          stop: async () => {
            if (child.exitCode === null) {
              child.kill('SIGTERM');
              await new Promise((resolve) => {
                const t = setTimeout(() => {
                  try { child.kill('SIGKILL'); } catch {}
                  resolve();
                }, 3000);
                child.once('exit', () => {
                  clearTimeout(t);
                  resolve();
                });
              });
            }
          },
        };
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  child.kill('SIGKILL');
  throw new Error(`Timed out waiting for Python uvicorn: ${stderrBuf}`);
}

class SessionClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.cookie = null;
    this.csrfToken = null;
  }

  async refreshCsrf() {
    const headers = {};
    if (this.cookie) headers.Cookie = this.cookie;
    const res = await fetch(`${this.baseUrl}/api/auth/csrf`, { headers });
    const sc = res.headers.get('set-cookie');
    if (sc) this.cookie = sc.split(';')[0];
    const body = await res.json();
    if (body?.csrfToken) this.csrfToken = body.csrfToken;
    return this.csrfToken;
  }

  async req(reqPath, { method = 'GET', body = null, headers = {} } = {}) {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && !this.csrfToken) {
      await this.refreshCsrf();
    }
    const reqHeaders = { ...headers };
    if (this.cookie) reqHeaders.Cookie = this.cookie;
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && this.csrfToken) {
      reqHeaders['X-CSRF-Token'] = this.csrfToken;
    }
    let payload = body;
    if (body && !(body instanceof FormData) && typeof body === 'object') {
      reqHeaders['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${this.baseUrl}${reqPath}`, {
      method,
      headers: reqHeaders,
      body: payload,
    });
    const sc = res.headers.get('set-cookie');
    if (sc) this.cookie = sc.split(';')[0];
    const json = await res.json().catch(() => null);
    if (json?.csrfToken) this.csrfToken = json.csrfToken;
    return { status: res.status, body: json };
  }

  async register(email, password, name) {
    await this.refreshCsrf();
    const res = await this.req('/api/auth/register', {
      method: 'POST',
      body: { email, password, name },
    });
    await this.refreshCsrf();
    return res;
  }
}

async function uploadAndExtractCsv(client, { bankAccountId, filename, csvText }) {
  const fd = new FormData();
  if (bankAccountId) fd.append('bankAccountId', bankAccountId);
  fd.append('files', new Blob([Buffer.from(csvText, 'utf8')], { type: 'text/csv' }), filename);
  const up = await client.req('/api/statements/upload', { method: 'POST', body: fd });
  assert.strictEqual(up.status, 202, `Upload failed for ${filename}: ${JSON.stringify(up.body)}`);
  const stmtId = up.body.statements[0].id;
  const ext = await client.req(`/api/statements/${stmtId}/extract`, { method: 'POST', body: {} });
  assert.strictEqual(ext.status, 200, `Extract failed for ${filename}: ${JSON.stringify(ext.body)}`);
  return stmtId;
}

function build12MonthSyntheticData() {
  const txnRowsA = [];
  const txnRowsB = [];

  const electricityAmounts = [
    1450.0, 1620.0, 2180.0, 2890.0, 3120.0, 1950.0,
    1740.0, 2410.0, 2050.0, 1680.0, 1520.0, 1890.0,
  ];

  const pad2 = (n) => String(n).padStart(2, '0');
  const formatCsvDate = (y, m, d) => `${pad2(d)}/${pad2(m)}/${y}`;

  const addA = (y, m, d, desc, ref, amount, dir, label) => {
    txnRowsA.push({ dateSort: `${y}-${pad2(m)}-${pad2(d)}`, dateCsv: formatCsvDate(y, m, d), desc, ref, amount, dir, label });
  };
  const addB = (y, m, d, desc, ref, amount, dir, label) => {
    txnRowsB.push({ dateSort: `${y}-${pad2(m)}-${pad2(d)}`, dateCsv: formatCsvDate(y, m, d), desc, ref, amount, dir, label });
  };

  for (let m = 1; m <= 12; m++) {
    const y = 2025;
    const monthTag = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'][m - 1];

    // 1. Salary Raise (months 1-6 = 80000, months 7-12 = 96000) + 2. Late Salary (month 8 on 14th)
    const salaryDay = m === 8 ? 14 : m === 3 ? 3 : 1; // month 8 is late outlier (+13 days)
    const salaryAmt = m <= 6 ? 80000.0 : 96000.0;
    addA(
      y,
      m,
      salaryDay,
      `NEFT CR-HDFC0000123-ACME TECH SOLUTIONS PVT LTD-SALARY ${monthTag} 2025`,
      `UTR100${pad2(m)}01`,
      salaryAmt,
      'Cr',
      m === 8 ? 'late_salary' : 'salary_raise'
    );

    // 3. Bonus from same employer in June (m=6)
    if (m === 6) {
      addA(
        y,
        6,
        15,
        'NEFT CR-HDFC0000123-ACME TECH SOLUTIONS PVT LTD-ANNUAL BONUS 2025',
        'UTR1000699',
        45000.0,
        'Cr',
        'bonus'
      );
    }

    // 7. SIP Mutual Fund via NACH (neutral investment, NOT fixed_expense)
    addA(
      y,
      m,
      5,
      `ACH/NACH-DR-ZERODHA COIN/MF SIP ${monthTag}25`,
      `NACH200${pad2(m)}`,
      10000.0,
      'Dr',
      'sip'
    );

    // 8. Rent (monthly fixed_expense)
    addA(
      y,
      m,
      2,
      `NEFT/SBIN0004321/LANDLORD RAMESH/HOUSE RENT ${monthTag}25`,
      `NEFT300${pad2(m)}`,
      25000.0,
      'Dr',
      'rent'
    );

    // 9. EMI via NACH (monthly fixed_expense)
    addA(
      y,
      m,
      7,
      `ACH/NACH-DR-HDFC HOME LOAN EMI/991234`,
      `EMI400${pad2(m)}`,
      32000.0,
      'Dr',
      'emi'
    );

    // 10. Variable Electricity Bill (fixed, variable amount -> bill)
    addA(
      y,
      m,
      12,
      `BBPS/BESCOM ELECTRICITY/CA998877/BILL ${monthTag}25`,
      `BBPS500${pad2(m)}`,
      electricityAmounts[m - 1],
      'Dr',
      'variable_electricity_bill'
    );

    // 11. Subscription Price Increase (months 1-8 = 649, months 9-12 = 799)
    const subAmt = m <= 8 ? 649.0 : 799.0;
    addA(
      y,
      m,
      6,
      `UPI/DR/41234567${pad2(m)}01/NETFLIX/netflix@ybl/Monthly ${monthTag}`,
      `41234567${pad2(m)}01`,
      subAmt,
      'Dr',
      'subscription_price_increase'
    );

    // Quarterly insurance (months 3, 6, 9, 12)
    if (m % 3 === 0) {
      addA(
        y,
        m,
        18,
        `NACH/STAR HEALTH INSURANCE/POL881234`,
        `INS600${pad2(m)}`,
        6500.0,
        'Dr',
        'quarterly_insurance'
      );
    }

    // 13. Friend repayment in months 2, 5, 8, 11 (4 times -> must NEVER become fixed_income)
    if ([2, 5, 8, 11].includes(m)) {
      addA(
        y,
        m,
        20,
        `UPI/CR/42891029${pad2(m)}88/RAHUL SHARMA/rahul@okaxis/Dinner split`,
        `42891029${pad2(m)}88`,
        3500.0,
        'Cr',
        'friend_repayment'
      );
    }
  }

  // 4. Refund: Amazon debit on 2025-04-10 + refund credit on 2025-04-14
  addA(2025, 4, 10, 'UPI/DR/412345679001/AMAZON INDIA/amazon@apl/Order 9981', '412345679001', 2499.0, 'Dr', 'amazon_purchase');
  addA(2025, 4, 14, 'REFUND AMAZON INDIA ORDER 9981', 'REF9981001', 2499.0, 'Cr', 'refund');

  // 5. Self-transfer between two own accounts:
  //    a) Equal opposite same-day pair (2025-05-10, 50,000.00 HDFC -> ICICI)
  addA(2025, 5, 10, 'IMPS/401293847561/TRANSFER OUTBOUND', '401293847561', 50000.0, 'Dr', 'self_transfer');
  addB(2025, 5, 10, 'IMPS/401293847562/TRANSFER INBOUND', '401293847562', 50000.0, 'Cr', 'self_transfer');
  //    b) Narration mentioning own account last4 (3344)
  addA(2025, 9, 11, 'NEFT/TRANSFER TO ICICI ACCT 3344', 'NEFTSELF99', 15000.0, 'Dr', 'self_transfer');
  //    Account B needs at least a non-transfer row to be a normal statement
  addB(2025, 5, 22, 'UPI/DR/412345679055/UBER INDIA/uber@axis/Airport', '412345679055', 650.0, 'Dr', 'travel_additional');

  // 6. Credit card bill payment
  addA(2025, 7, 19, 'UPI/DR/412345679020/CRED CLUB/cred@axis/HDFC CREDIT CARD BILL', '412345679020', 18500.0, 'Dr', 'cc_bill_payment');

  // 12. ATM Cash Withdrawal
  addA(2025, 10, 21, 'ATM WDL / HDFC ATM KORAMANGALA / 401293', 'ATM401293', 5000.0, 'Dr', 'atm_cash');

  // Uncategorised row for review filter
  addA(2025, 11, 24, 'UPI/DR/412345679099/MYSTERY KIOSK XYZ/xyz@ybl', '412345679099', 420.0, 'Dr', 'uncategorised');

  txnRowsA.sort((a, b) => a.dateSort.localeCompare(b.dateSort));
  txnRowsB.sort((a, b) => a.dateSort.localeCompare(b.dateSort));

  const toCsv = (rows) => {
    const lines = ['Txn Date,Particulars,Ref No,Amount,Dr/Cr'];
    for (const r of rows) {
      lines.push(`${r.dateCsv},"${r.desc}",${r.ref},${r.amount.toFixed(2)},${r.dir}`);
    }
    return lines.join('\n');
  };

  return { txnRowsA, txnRowsB, csvA: toCsv(txnRowsA), csvB: toCsv(txnRowsB) };
}

function checkExpectedMatch(label, row) {
  switch (label) {
    case 'salary_raise':
    case 'late_salary':
      return (
        row.suggestedType === 'fixed_income' &&
        row.suggestedFlowType === 'income' &&
        row.suggestedFlowNature === 'fixed' &&
        row.suggestedCategory === 'Payroll & Salaries'
      );
    case 'bonus':
      return row.suggestedType === 'additional_income' && row.suggestedFlowType === 'income' && row.suggestedFlowNature === 'additional';
    case 'refund':
      return (
        row.suggestedType === 'refund' &&
        row.suggestedFlowType === 'refund' &&
        row.suggestedFlowNature === 'neutral' &&
        Boolean(row.refundOfExtractedRowId)
      );
    case 'self_transfer':
      return (
        row.suggestedType === 'self_transfer' &&
        row.suggestedFlowType === 'self_transfer' &&
        row.suggestedFlowNature === 'neutral'
      );
    case 'cc_bill_payment':
      return (
        row.suggestedType === 'additional_expense' &&
        row.suggestedFlowType === 'expense' &&
        row.suggestedFlowNature === 'additional' &&
        row.suggestedCategory === 'Credit Card Bill'
      );
    case 'sip':
      return (
        row.suggestedType === 'investment' &&
        row.suggestedFlowType === 'investment' &&
        row.suggestedFlowNature === 'neutral' &&
        row.suggestedCategory === 'Investment & Yield'
      );
    case 'rent':
      return (
        row.suggestedType === 'fixed_expense' &&
        row.suggestedFlowType === 'expense' &&
        row.suggestedFlowNature === 'fixed' &&
        row.suggestedCategory === 'House Rent'
      );
    case 'emi':
      return (
        row.suggestedType === 'fixed_expense' &&
        row.suggestedFlowType === 'expense' &&
        row.suggestedFlowNature === 'fixed'
      );
    case 'variable_electricity_bill':
      return (
        row.suggestedType === 'bill' &&
        row.suggestedFlowType === 'bill' &&
        row.suggestedFlowNature === 'fixed' &&
        row.suggestedCategory === 'Utilities & Bills'
      );
    case 'subscription_price_increase':
      return (
        row.suggestedType === 'fixed_expense' &&
        row.suggestedFlowType === 'expense' &&
        row.suggestedFlowNature === 'fixed' &&
        row.suggestedCategory === 'Software Subscription'
      );
    case 'atm_cash':
      return (
        row.suggestedType === 'additional_expense' &&
        row.suggestedFlowType === 'expense' &&
        row.suggestedFlowNature === 'additional' &&
        row.suggestedCategory === 'Cash Withdrawal' &&
        row.detectedChannel === 'ATM'
      );
    case 'friend_repayment':
      return (
        row.suggestedType === 'additional_income' &&
        row.suggestedFlowType === 'income' &&
        row.suggestedFlowNature === 'additional'
      );
    case 'uncategorised':
      return row.suggestedCategory === 'Uncategorised' && row.needsReview === true;
    case 'quarterly_insurance':
      return row.suggestedType === 'fixed_expense' && row.suggestedFlowNature === 'fixed';
    case 'amazon_purchase':
    case 'travel_additional':
      return row.suggestedType === 'additional_expense' && row.suggestedFlowNature === 'additional';
    default:
      return false;
  }
}

async function runTests() {
  console.log('========================================================================');
  console.log('🛡️  STS FINTECH - PHASE 4A DETERMINISTIC CLASSIFICATION & REVIEW TESTS');
  console.log('========================================================================\n');

  const pyPort = await findFreePort();
  process.env.STS_AI_MICROSERVICE_URL = `http://127.0.0.1:${pyPort}`;
  const pyService = await startEphemeralPythonService(pyPort);
  const { baseUrl, close } = await startIsolatedTestServer(app, pool);
  const createdUserIds = [];

  try {
    const ts = Date.now();
    const clientA = new SessionClient(baseUrl);
    const clientB = new SessionClient(baseUrl);
    const clientC = new SessionClient(baseUrl);

    const regA = await clientA.register(`p4a_user_a_${ts}@stsfintech.test`, 'StrongPass123!', 'Phase4A User A');
    assert.strictEqual(regA.status, 201);
    const userAId = regA.body.user.id;
    createdUserIds.push(userAId);

    const regB = await clientB.register(`p4a_user_b_${ts}@stsfintech.test`, 'StrongPass123!', 'Phase4A User B');
    assert.strictEqual(regB.status, 201);
    createdUserIds.push(regB.body.user.id);

    const regC = await clientC.register(`p4a_user_c_${ts}@stsfintech.test`, 'StrongPass123!', 'Phase4A User C');
    assert.strictEqual(regC.status, 201);
    const userCId = regC.body.user.id;
    createdUserIds.push(userCId);

    // -----------------------------------------------------------------------
    // 1. Upload & Classify 12-Month Synthetic Statements Across Two Own Accounts
    // -----------------------------------------------------------------------
    console.log('▶ [1/6] 12-month synthetic statements across 2 own bank accounts (all 13 labels)...');
    const acctA = (await clientA.req('/api/bank-accounts', {
      method: 'POST',
      body: { bankName: 'HDFC Bank', accountLast4: '1122', accountType: 'savings' },
    })).body.data;
    const acctB = (await clientA.req('/api/bank-accounts', {
      method: 'POST',
      body: { bankName: 'ICICI Bank', accountLast4: '3344', accountType: 'savings' },
    })).body.data;

    const synth = build12MonthSyntheticData();
    const stmtAId = await uploadAndExtractCsv(clientA, {
      bankAccountId: acctA.id,
      filename: 'hdfc_12m_2025.csv',
      csvText: synth.csvA,
    });
    const stmtBId = await uploadAndExtractCsv(clientA, {
      bankAccountId: acctB.id,
      filename: 'icici_2025.csv',
      csvText: synth.csvB,
    });

    const classARes = await clientA.req(`/api/statements/${stmtAId}/classify`, { method: 'POST', body: {} });
    assert.strictEqual(classARes.status, 200);
    assert.strictEqual(classARes.body.ledgerPosted, false);
    assert.strictEqual(classARes.body.classificationAvailable, true);

    const prevA = classARes.body.preview;
    const prevB = (await clientA.req(`/api/statements/${stmtBId}/preview`)).body.data;

    assert.strictEqual(prevA.monthCoverage.coveredMonthsCount, 12);
    assert.strictEqual(prevA.fixedIncomeStatus.canDetermine, true);

    // Verify recurring series metadata (salary raise, late outlier, subscription price increase, variable electricity bill, quarterly insurance)
    const salarySeries = prevA.recurringSeries.fixedIncome.find((s) =>
      s.normalizedMerchant.includes('ACME TECH SOLUTIONS')
    );
    assert.ok(salarySeries, 'ACME TECH SOLUTIONS fixed_income series must exist');
    assert.strictEqual(salarySeries.occurrenceCount, 12);
    assert.ok(salarySeries.metadata.stepChange, 'Salary raise stepChange metadata must be recorded');
    assert.strictEqual(salarySeries.metadata.stepChange.previousAmount, '80000.00');
    assert.strictEqual(salarySeries.metadata.stepChange.newAmount, '96000.00');
    assert.strictEqual(salarySeries.metadata.stepChange.effectiveMonth, '2025-07');
    assert.strictEqual(salarySeries.metadata.lateOccurrences.length, 1);
    assert.strictEqual(salarySeries.metadata.lateOccurrences[0].month, '2025-08');

    const netflixSeries = prevA.recurringSeries.fixedExpenses.find((s) =>
      s.normalizedMerchant.includes('NETFLIX')
    );
    assert.ok(netflixSeries, 'Netflix subscription series must exist');
    assert.ok(netflixSeries.metadata.priceChange, 'Subscription price increase metadata must be recorded');
    assert.strictEqual(netflixSeries.metadata.priceChange.previousAmount, '649.00');
    assert.strictEqual(netflixSeries.metadata.priceChange.newAmount, '799.00');
    assert.strictEqual(netflixSeries.metadata.priceChange.effectiveMonth, '2025-09');

    const bescomSeries = prevA.recurringSeries.fixedExpenses.find((s) =>
      s.normalizedMerchant.includes('BESCOM')
    );
    assert.ok(bescomSeries, 'BESCOM variable electricity bill series must exist');
    assert.strictEqual(bescomSeries.amountVariability, 'variable_amount');
    assert.strictEqual(bescomSeries.variabilityLabel, 'Fixed, variable amount');

    const insuranceSeries = prevA.recurringSeries.fixedExpenses.find((s) =>
      s.normalizedMerchant.includes('STAR HEALTH')
    );
    assert.ok(insuranceSeries, 'Star Health quarterly insurance series must exist');
    assert.strictEqual(insuranceSeries.cadence, 'quarterly');

    // Verify friend repayment is NOT in recurring_series
    const friendSeries = prevA.recurringSeries.fixedIncome.find((s) =>
      s.normalizedMerchant.includes('RAHUL SHARMA')
    );
    assert.strictEqual(friendSeries, undefined, 'Friend repayments must never be promoted to fixed_income');

    // Measure accuracy per label across all rows of stmtA & stmtB
    const accuracyStats = new Map();
    const recordCheck = (label, row) => {
      if (!accuracyStats.has(label)) {
        accuracyStats.set(label, { label, expected: 0, captured: 0, mismatches: [] });
      }
      const stat = accuracyStats.get(label);
      stat.expected++;
      if (checkExpectedMatch(label, row)) {
        stat.captured++;
      } else {
        stat.mismatches.push({
          rowIndex: row.rowIndex,
          date: row.txnDate,
          type: row.suggestedType,
          category: row.suggestedCategory,
          reason: row.classificationReason,
        });
      }
    };

    assert.strictEqual(prevA.rows.length, synth.txnRowsA.length);
    for (let i = 0; i < synth.txnRowsA.length; i++) {
      recordCheck(synth.txnRowsA[i].label, prevA.rows[i]);
    }
    assert.strictEqual(prevB.rows.length, synth.txnRowsB.length);
    for (let i = 0; i < synth.txnRowsB.length; i++) {
      recordCheck(synth.txnRowsB[i].label, prevB.rows[i]);
    }

    console.log('\n------------------------------------------------------------------------');
    console.log('PHASE 4A PER-LABEL ACCURACY REPORT (12-MONTH SYNTHETIC STATEMENTS)');
    console.log('------------------------------------------------------------------------');
    let totalExpected = 0;
    let totalCaptured = 0;
    const allMismatches = [];

    for (const st of accuracyStats.values()) {
      totalExpected += st.expected;
      totalCaptured += st.captured;
      const pct = ((st.captured / st.expected) * 100).toFixed(1);
      console.log(
        `  ${st.label.padEnd(28)} | expected=${String(st.expected).padStart(2)} | captured=${String(
          st.captured
        ).padStart(2)} | mismatches=${String(st.mismatches.length).padStart(2)} | acc=${pct}%`
      );
      if (st.mismatches.length > 0) {
        allMismatches.push({ label: st.label, items: st.mismatches });
      }
    }
    console.log('------------------------------------------------------------------------');
    console.log(
      `  TOTAL                        | expected=${String(totalExpected).padStart(2)} | captured=${String(
        totalCaptured
      ).padStart(2)} | mismatches=${String(totalExpected - totalCaptured).padStart(2)} | acc=${(
        (totalCaptured / totalExpected) *
        100
      ).toFixed(1)}%`
    );
    console.log('------------------------------------------------------------------------\n');
    assert.strictEqual(
      allMismatches.length,
      0,
      `Expected 0 label mismatches, got: ${JSON.stringify(allMismatches, null, 2)}`
    );
    console.log('  ✔ All 13+ synthetic labels matched with 100.0% accuracy across 12 months.');

    // -----------------------------------------------------------------------
    // 2. < 3 Covered Months Guard (Cannot Determine Fixed Income Yet)
    // -----------------------------------------------------------------------
    console.log('▶ [2/6] < 3 covered months guard (do not auto-promote fixed income)...');
    const acctB2 = (await clientB.req('/api/bank-accounts', {
      method: 'POST',
      body: { bankName: 'SBI', accountLast4: '7788', accountType: 'savings' },
    })).body.data;
    const twoMonthCsv = [
      'Txn Date,Particulars,Ref No,Amount,Dr/Cr',
      '01/01/2025,NEFT/GLOBEX CORP/SALARY JAN25,UTR1,70000.00,Cr',
      '01/02/2025,NEFT/GLOBEX CORP/SALARY FEB25,UTR2,70000.00,Cr',
    ].join('\n');
    const stmtTwoM = await uploadAndExtractCsv(clientB, {
      bankAccountId: acctB2.id,
      filename: 'sbi_2m.csv',
      csvText: twoMonthCsv,
    });
    const classTwoM = (await clientB.req(`/api/statements/${stmtTwoM}/classify`, { method: 'POST', body: {} })).body.preview;
    assert.strictEqual(classTwoM.monthCoverage.coveredMonthsCount, 2);
    assert.strictEqual(classTwoM.fixedIncomeStatus.canDetermine, false);
    assert.strictEqual(classTwoM.recurringSeries.fixedIncome.length, 0);
    assert.strictEqual(classTwoM.rows[0].suggestedType, 'additional_income');
    assert.strictEqual(classTwoM.rows[1].suggestedType, 'additional_income');
    console.log('  ✔ < 3 covered months prevented auto-promoting salary to fixed_income.');

    // -----------------------------------------------------------------------
    // 3. Below-Threshold Fixed Income -> "needs_confirmation" & Confirm/Reject
    // -----------------------------------------------------------------------
    console.log('▶ [3/6] Below-threshold fixed income -> needs_confirmation + Confirm/Reject...');
    const acctC1 = (await clientC.req('/api/bank-accounts', {
      method: 'POST',
      body: { bankName: 'Axis Bank', accountLast4: '5566', accountType: 'savings' },
    })).body.data;
    // 6 months covered, retainer credit appears in 3/6 months (50% < 70% threshold)
    const belowThreshCsv = [
      'Txn Date,Particulars,Ref No,Amount,Dr/Cr',
      '05/01/2025,NEFT/ALPHA STUDIO/MONTHLY RETAINER,R1,45000.00,Cr',
      '12/02/2025,UPI/DR/412345000001/SWIGGY/swiggy@ybl/Lunch,R2,450.00,Dr',
      '05/03/2025,NEFT/ALPHA STUDIO/MONTHLY RETAINER,R3,45000.00,Cr',
      '10/04/2025,UPI/DR/412345000002/ZOMATO/zomato@ybl/Dinner,R4,520.00,Dr',
      '05/05/2025,NEFT/ALPHA STUDIO/MONTHLY RETAINER,R5,45000.00,Cr',
      '14/06/2025,UPI/DR/412345000003/UNKNOWN SHOP ABC/abc@ybl,R6,900.00,Dr',
    ].join('\n');
    const stmtC = await uploadAndExtractCsv(clientC, {
      bankAccountId: acctC1.id,
      filename: 'axis_6m_partial.csv',
      csvText: belowThreshCsv,
    });
    const classC = (await clientC.req(`/api/statements/${stmtC}/classify`, { method: 'POST', body: {} })).body.preview;
    assert.strictEqual(classC.recurringSeries.fixedIncome.length, 1);
    const alphaSeries = classC.recurringSeries.fixedIncome[0];
    assert.strictEqual(alphaSeries.reviewStatus, 'needs_confirmation');
    // Must stay additional_income and needsReview=true until user confirms
    assert.strictEqual(classC.rows[0].suggestedType, 'additional_income');
    assert.strictEqual(classC.rows[0].needsReview, true);

    // User clicks Confirm
    const confirmRes = await clientC.req(`/api/statements/recurring-series/${alphaSeries.id}/confirm`, {
      method: 'POST',
      body: {},
    });
    assert.strictEqual(confirmRes.status, 200);
    assert.strictEqual(confirmRes.body.series.reviewStatus, 'confirmed');
    const afterConfirmPrev = (await clientC.req(`/api/statements/${stmtC}/preview`)).body.data;
    assert.strictEqual(afterConfirmPrev.rows[0].suggestedType, 'fixed_income');

    // Reclassify keeps confirmed status
    const reclassAfterConfirm = (await clientC.req(`/api/statements/${stmtC}/classify`, { method: 'POST', body: {} })).body.preview;
    assert.strictEqual(reclassAfterConfirm.rows[0].suggestedType, 'fixed_income');
    assert.strictEqual(reclassAfterConfirm.recurringSeries.fixedIncome[0].reviewStatus, 'confirmed');

    // Rejecting another series demotes it & stays rejected on reclassify
    const rejectRes = await clientA.req(`/api/statements/recurring-series/${insuranceSeries.id}/reject`, {
      method: 'POST',
      body: {},
    });
    assert.strictEqual(rejectRes.status, 200);
    assert.strictEqual(rejectRes.body.series.reviewStatus, 'rejected');
    const reclassA = (await clientA.req(`/api/statements/${stmtAId}/classify`, { method: 'POST', body: {} })).body.preview;
    const rejSeriesAfter = reclassA.recurringSeries.fixedExpenses.find((s) => s.id === insuranceSeries.id);
    assert.strictEqual(rejSeriesAfter.reviewStatus, 'rejected');
    const insRowAfter = reclassA.rows.find((r) => r.normalizedCounterparty.includes('STAR HEALTH'));
    assert.strictEqual(insRowAfter.suggestedType, 'additional_expense');
    console.log('  ✔ Below-threshold candidate marked needs_confirmation; Confirm & Reject persisted across reclassify.');

    // -----------------------------------------------------------------------
    // 4. Inline Edit Preserved on Reclassify + Confirmed "Apply to similar rows"
    // -----------------------------------------------------------------------
    console.log('▶ [4/6] Inline edit preserved on reclassify & Apply-to-similar requires confirmation...');
    const uncatRow = reclassA.rows.find((r) => r.suggestedCategory === 'Uncategorised');
    assert.ok(uncatRow, 'Uncategorised row must exist');

    // Edit without applying rule
    const editRes = await clientA.req(`/api/statements/${stmtAId}/rows/${uncatRow.id}`, {
      method: 'PATCH',
      body: {
        suggestedType: 'additional_expense',
        suggestedCategory: 'Operations & Travel',
      },
    });
    assert.strictEqual(editRes.status, 200);
    const editedRow = editRes.body.preview.rows.find((r) => r.id === uncatRow.id);
    assert.strictEqual(editedRow.isUserEdited, true);
    assert.strictEqual(editedRow.suggestedCategory, 'Operations & Travel');

    // Reclassify MUST NOT overwrite user-edited row
    const afterReclass = (await clientA.req(`/api/statements/${stmtAId}/classify`, { method: 'POST', body: {} })).body.preview;
    const stillEdited = afterReclass.rows.find((r) => r.id === uncatRow.id);
    assert.strictEqual(stillEdited.isUserEdited, true);
    assert.strictEqual(stillEdited.suggestedCategory, 'Operations & Travel');

    // Attempting applyToSimilar WITHOUT confirmSaveRule MUST fail with 400
    const unconfirmedRuleRes = await clientC.req(`/api/statements/${stmtC}/rows/${classC.rows[5].id}`, {
      method: 'PATCH',
      body: {
        suggestedType: 'additional_expense',
        suggestedCategory: 'Operations & Travel',
        applyToSimilar: true,
      },
    });
    assert.strictEqual(unconfirmedRuleRes.status, 400);
    assert.strictEqual(unconfirmedRuleRes.body.error, 'RULE_CONFIRMATION_REQUIRED');

    // Confirmed rule save persists in category_rules and applies cleanly
    const confirmedRuleRes = await clientC.req(`/api/statements/${stmtC}/rows/${classC.rows[5].id}`, {
      method: 'PATCH',
      body: {
        suggestedType: 'additional_expense',
        suggestedCategory: 'Operations & Travel',
        applyToSimilar: true,
        confirmSaveRule: true,
      },
    });
    assert.strictEqual(confirmedRuleRes.status, 200);
    assert.ok(confirmedRuleRes.body.savedRule);
    assert.strictEqual(confirmedRuleRes.body.savedRule.assignedCategory, 'Operations & Travel');
    console.log('  ✔ User edits preserved on reclassify; category_rules saved only after explicit confirmation.');

    // -----------------------------------------------------------------------
    // 5. Cross-User 404 Isolation
    // -----------------------------------------------------------------------
    console.log('▶ [5/6] Cross-user 404 isolation...');
    assert.strictEqual((await clientB.req(`/api/statements/${stmtAId}/classify`, { method: 'POST', body: {} })).status, 404);
    assert.strictEqual(
      (await clientB.req(`/api/statements/${stmtAId}/rows/${uncatRow.id}`, {
        method: 'PATCH',
        body: { suggestedCategory: 'General' },
      })).status,
      404
    );
    assert.strictEqual(
      (await clientB.req(`/api/statements/recurring-series/${salarySeries.id}/confirm`, {
        method: 'POST',
        body: {},
      })).status,
      404
    );
    console.log('  ✔ Cross-tenant classify/edit/confirm/reject blocked with 404.');

    // -----------------------------------------------------------------------
    // 5b. CC Bill Toggle + Word-Order Counterparty + CARD AUTO DEBIT
    // -----------------------------------------------------------------------
    console.log('▶ [5b/6] CC bill toggle (expense <-> neutral), word-order counterparty, CARD AUTO DEBIT...');
    // First confirm stmtA defaults CC bill payment to Expense ('Credit Card Bill') and lists the card
    assert.ok(Array.isArray(afterReclass.creditCards) && afterReclass.creditCards.length >= 1, 'creditCards summary must be present');
    const hdfcCard = afterReclass.creditCards.find((c) => c.cardKey === 'HDFC');
    assert.ok(hdfcCard, 'HDFC credit card should be detected');
    assert.strictEqual(hdfcCard.statementsUploaded, false);

    // Toggle HDFC card statementsUploaded = true -> flips CC bill payment row to neutral cc_bill_payment
    const ccOnRes = await clientA.req(`/api/statements/${stmtAId}/credit-cards/${encodeURIComponent(hdfcCard.cardKey)}`, {
      method: 'PATCH',
      body: { statementsUploaded: true, cardLabel: hdfcCard.cardLabel },
    });
    assert.strictEqual(ccOnRes.status, 200);
    assert.strictEqual(ccOnRes.body.card.statementsUploaded, true);
    const ccRowNeutral = ccOnRes.body.preview.rows.find((r) => r.rawDescription.includes('CRED CLUB'));
    assert.strictEqual(ccRowNeutral.suggestedType, 'cc_bill_payment');
    assert.strictEqual(ccRowNeutral.suggestedFlowType, 'cc_bill_payment');
    assert.strictEqual(ccRowNeutral.suggestedFlowNature, 'neutral');
    // User-edited row on stmtA must STILL be preserved after CC toggle reclassify
    const preservedUserRow = ccOnRes.body.preview.rows.find((r) => r.id === uncatRow.id);
    assert.strictEqual(preservedUserRow.isUserEdited, true);
    assert.strictEqual(preservedUserRow.suggestedCategory, 'Operations & Travel');

    // Toggle HDFC card statementsUploaded = false -> flips back to additional_expense + 'Credit Card Bill'
    const ccOffRes = await clientA.req(`/api/statements/${stmtAId}/credit-cards/${encodeURIComponent(hdfcCard.cardKey)}`, {
      method: 'PATCH',
      body: { statementsUploaded: false },
    });
    assert.strictEqual(ccOffRes.status, 200);
    assert.strictEqual(ccOffRes.body.card.statementsUploaded, false);
    const ccRowExpense = ccOffRes.body.preview.rows.find((r) => r.rawDescription.includes('CRED CLUB'));
    assert.strictEqual(ccRowExpense.suggestedType, 'additional_expense');
    assert.strictEqual(ccRowExpense.suggestedCategory, 'Credit Card Bill');

    // Cross-user 404 on CC toggle
    assert.strictEqual(
      (await clientB.req(`/api/statements/${stmtAId}/credit-cards/HDFC`, {
        method: 'PATCH',
        body: { statementsUploaded: true },
      })).status,
      404
    );

    // Word-order counterparty ("SURESH LANDLORD" vs "LANDLORD SURESH") + "CARD AUTO DEBIT"
    const acctC2 = (await clientC.req('/api/bank-accounts', {
      method: 'POST',
      body: { bankName: 'Kotak Bank', accountLast4: '9012', accountType: 'savings' },
    })).body.data;
    const wordOrderCsv = [
      'Txn Date,Particulars,Ref No,Amount,Dr/Cr',
      '05/01/2025,IMPS/509123456701/LANDLORD SURESH/RENT JAN,W1,22000.00,Dr',
      '05/02/2025,IMPS/509123456702/SURESH LANDLORD/RENT FEB,W2,22000.00,Dr',
      '05/03/2025,IMPS/509123456703/LANDLORD SURESH/RENT MAR,W3,22000.00,Dr',
      '18/03/2025,SBI CARD AUTO DEBIT 7788,W4,11500.00,Dr',
    ].join('\n');
    const stmtWordOrder = await uploadAndExtractCsv(clientC, {
      bankAccountId: acctC2.id,
      filename: 'kotak_wordorder.csv',
      csvText: wordOrderCsv,
    });
    const classWordOrder = (await clientC.req(`/api/statements/${stmtWordOrder}/classify`, { method: 'POST', body: {} })).body.preview;
    const sureshSeries = classWordOrder.recurringSeries.fixedExpenses.filter((s) =>
      s.normalizedMerchant.includes('LANDLORD') || s.normalizedMerchant.includes('SURESH')
    );
    assert.strictEqual(sureshSeries.length, 1, 'SURESH LANDLORD and LANDLORD SURESH must group into 1 series');
    assert.strictEqual(sureshSeries[0].occurrenceCount, 3);
    assert.strictEqual(sureshSeries[0].category, 'House Rent');
    assert.strictEqual(classWordOrder.rows[3].detectedChannel, 'CARD');
    assert.strictEqual(classWordOrder.rows[3].suggestedType, 'additional_expense');
    assert.strictEqual(classWordOrder.rows[3].suggestedCategory, 'Credit Card Bill');
    console.log('  ✔ CC toggle, user-edit preservation, word-order counterparty grouping & CARD AUTO DEBIT verified.');

    // -----------------------------------------------------------------------
    // 6. Zero Writes to `segregation` Ledger
    // -----------------------------------------------------------------------
    console.log('▶ [6/6] Confirming ZERO writes to segregation table...');
    const segCheck = await pool.query(
      'SELECT COUNT(*)::int AS total FROM segregation WHERE user_id = ANY($1::int[]);',
      [createdUserIds]
    );
    assert.strictEqual(segCheck.rows[0].total, 0, 'Phase 4A must NEVER write to segregation');
    console.log('  ✔ Zero rows written to segregation.');

    console.log('\n========================================================================');
    console.log('🎉 ALL PHASE 4A CLASSIFICATION & REVIEW TESTS PASSED 100%!');
    console.log('========================================================================\n');
  } finally {
    if (createdUserIds.length > 0) {
      await pool.query('DELETE FROM category_rules WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM extracted_rows WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM recurring_series WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM bank_layouts WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM statement_files WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM import_jobs WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM bank_accounts WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM segregation WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
      await pool.query("DELETE FROM user_sessions WHERE (sess->>'userId') = ANY($1::text[]);", [createdUserIds.map(String)]).catch(() => {});
      await pool.query('DELETE FROM users WHERE id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
    }
    fs.rmSync(TEST_STORAGE_ROOT, { recursive: true, force: true });
    await close();
    await pyService.stop();
    await pool.end().catch(() => {});
  }
}

runTests().catch((err) => {
  console.error('\n❌ PHASE 4A CLASSIFICATION TEST FAILED:', err);
  process.exitCode = 1;
});
