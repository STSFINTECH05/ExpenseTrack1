#!/usr/bin/env node
/**
 * STS FINTECH PRIVATE LIMITED
 * Phase 4A Held-Out Messy Realism Evaluation Suite (>= 40 rows)
 *
 * Evaluates deterministic classification on realistic, noisy Indian bank statement
 * descriptions (truncated UPI, mixed case, bank-specific abbreviations, long NEFT
 * remitter strings, and similar-looking payees) WITHOUT rule tuning.
 *
 * Logs honest held-out accuracy and every mismatch, then exits 0 as long as
 * API contracts, tenant safety, and zero-segregation-write invariants hold.
 */

const assert = require('assert');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const TEST_STORAGE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sts_stmt_p4a_heldout_'));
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
    { cwd: PYTHON_REPO_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let stderrBuf = '';
  child.stderr.on('data', (d) => { stderrBuf += d.toString(); });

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
                const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000);
                child.once('exit', () => { clearTimeout(t); resolve(); });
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
    const res = await fetch(`${this.baseUrl}${reqPath}`, { method, headers: reqHeaders, body: payload });
    const sc = res.headers.get('set-cookie');
    if (sc) this.cookie = sc.split(';')[0];
    const json = await res.json().catch(() => null);
    if (json?.csrfToken) this.csrfToken = json.csrfToken;
    return { status: res.status, body: json };
  }

  async register(email, password, name) {
    await this.refreshCsrf();
    const res = await this.req('/api/auth/register', { method: 'POST', body: { email, password, name } });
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

/**
 * Held-out dataset (46 rows across 5 months on Primary HDFC 4411 + Secondary SBI 8822).
 * Each row carries:
 *   - bucket: messy-text category for breakdown reporting
 *   - expectedType: expected suggestedType
 *   - expectedChannel (optional): expected detectedChannel
 *   - expectedCategory (optional): strict category expectation where unambiguous
 *   - requireRefundLink (optional): true if refundOfExtractedRowId should be linked
 */
function buildHeldOutDataset() {
  const rowsA = [
    // --- 5 months of messy employer salary (mixed case + long NEFT remitter text variants) ---
    { date: '01/01/2025', desc: 'NeFt Cr-IcIc0000012-BrightWave Labs India Pvt Ltd-Sal For Jan25', ref: 'UTR50101', amt: 85000, dir: 'Cr', bucket: 'mixed_case_long_neft', expectedType: 'fixed_income', expectedChannel: 'NEFT', expectedCategory: 'Payroll & Salaries' },
    { date: '03/02/2025', desc: 'NEFT CR-UTIB0000045-BRIGHTWAVE LABS INDIA PRIVATE LIMITED-1092837465012-PAYROLL BATCH FEB 2025 EMP 4412', ref: 'UTR50201', amt: 85000, dir: 'Cr', bucket: 'mixed_case_long_neft', expectedType: 'fixed_income', expectedChannel: 'NEFT', expectedCategory: 'Payroll & Salaries' },
    { date: '01/03/2025', desc: 'NEFT-CR-SBIN0001122-BRIGHTWAVE LABS INDIA PVT LTD-SAL MAR 2025 REF 882716253', ref: 'UTR50301', amt: 85000, dir: 'Cr', bucket: 'mixed_case_long_neft', expectedType: 'fixed_income', expectedChannel: 'NEFT', expectedCategory: 'Payroll & Salaries' },
    { date: '01/04/2025', desc: 'NEFT/ICIC0000234/BRIGHTWAVE LABS INDIA P LTD/APR25 SALARY/UTR99817263', ref: 'UTR50401', amt: 85000, dir: 'Cr', bucket: 'mixed_case_long_neft', expectedType: 'fixed_income', expectedChannel: 'NEFT', expectedCategory: 'Payroll & Salaries' },
    { date: '02/05/2025', desc: 'NEFT CR-UTIB0000045-BRIGHTWAVE LABS INDIA PRIVATE LIMITED-MAY25 SAL-TXN55443322', ref: 'UTR50501', amt: 85000, dir: 'Cr', bucket: 'mixed_case_long_neft', expectedType: 'fixed_income', expectedChannel: 'NEFT', expectedCategory: 'Payroll & Salaries' },

    // --- 4 months of messy MMT/IMPS rent (bank-specific abbreviation + mixed case) ---
    { date: '05/01/2025', desc: 'MMT/IMPS/509123456701/Landlord Suresh/House Rent Jan', ref: '509123456701', amt: 22000, dir: 'Dr', bucket: 'bank_abbrev', expectedType: 'fixed_expense', expectedChannel: 'IMPS', expectedCategory: 'House Rent' },
    { date: '05/02/2025', desc: 'mmt/imps/509123456702/LANDLORD SURESH/RENT FEB25', ref: '509123456702', amt: 22000, dir: 'Dr', bucket: 'bank_abbrev', expectedType: 'fixed_expense', expectedChannel: 'IMPS', expectedCategory: 'House Rent' },
    { date: '05/03/2025', desc: 'MMT/IMPS/509123456703/SURESH LANDLORD/MAR RENT', ref: '509123456703', amt: 22000, dir: 'Dr', bucket: 'bank_abbrev', expectedType: 'fixed_expense', expectedChannel: 'IMPS', expectedCategory: 'House Rent' },
    { date: '05/04/2025', desc: 'MMT/IMPS/509123456704/LANDLORD SURESH/FLAT RENT APR', ref: '509123456704', amt: 22000, dir: 'Dr', bucket: 'bank_abbrev', expectedType: 'fixed_expense', expectedChannel: 'IMPS', expectedCategory: 'House Rent' },

    // --- 5 months of mixed-case NACH Home Loan EMI ---
    { date: '07/01/2025', desc: 'nach dr - hdfc ltd - home loan emi ref#99101', ref: 'EMI701', amt: 28500, dir: 'Dr', bucket: 'mixed_case', expectedType: 'fixed_expense', expectedChannel: 'NACH' },
    { date: '07/02/2025', desc: 'NACH DR - HDFC LTD - HOME LOAN EMI REF#99102', ref: 'EMI702', amt: 28500, dir: 'Dr', bucket: 'mixed_case', expectedType: 'fixed_expense', expectedChannel: 'NACH' },
    { date: '07/03/2025', desc: 'ACH D- HDFC BANK HOME LOAN EMI-882716', ref: 'EMI703', amt: 28500, dir: 'Dr', bucket: 'bank_abbrev', expectedType: 'fixed_expense', expectedChannel: 'NACH' },
    { date: '07/04/2025', desc: 'NACH/HDFC LTD HOME LOAN EMI/99104', ref: 'EMI704', amt: 28500, dir: 'Dr', bucket: 'bank_abbrev', expectedType: 'fixed_expense', expectedChannel: 'NACH' },
    { date: '07/05/2025', desc: 'nach dr hdfc ltd home loan emi 99105', ref: 'EMI705', amt: 28500, dir: 'Dr', bucket: 'mixed_case', expectedType: 'fixed_expense', expectedChannel: 'NACH' },

    // --- 4 months of BIL/ONL electricity bill (variable amount, bank abbreviation) ---
    { date: '11/01/2025', desc: 'BIL/ONL/000998877601/TATA POWER CO/ELEC', ref: 'BIL101', amt: 1850, dir: 'Dr', bucket: 'bank_abbrev', expectedType: 'bill', expectedCategory: 'Utilities & Bills' },
    { date: '11/02/2025', desc: 'BIL/ONL/000998877602/TATA POWER CO/ELEC', ref: 'BIL102', amt: 2140, dir: 'Dr', bucket: 'bank_abbrev', expectedType: 'bill', expectedCategory: 'Utilities & Bills' },
    { date: '11/03/2025', desc: 'BIL/ONL/000998877603/TATA POWER CO/ELEC', ref: 'BIL103', amt: 2640, dir: 'Dr', bucket: 'bank_abbrev', expectedType: 'bill', expectedCategory: 'Utilities & Bills' },
    { date: '11/04/2025', desc: 'BIL/ONL/000998877604/TATA POWER CO/ELEC', ref: 'BIL104', amt: 1990, dir: 'Dr', bucket: 'bank_abbrev', expectedType: 'bill', expectedCategory: 'Utilities & Bills' },

    // --- 4 months of ACH D- SIP Mutual Fund (bank abbreviation) ---
    { date: '09/01/2025', desc: 'ACH D- NIPPON INDIA MF- SIP 77101', ref: 'ACH901', amt: 7500, dir: 'Dr', bucket: 'bank_abbrev', expectedType: 'investment', expectedChannel: 'NACH', expectedCategory: 'Investment & Yield' },
    { date: '09/02/2025', desc: 'ACH D- NIPPON INDIA MF- SIP 77102', ref: 'ACH902', amt: 7500, dir: 'Dr', bucket: 'bank_abbrev', expectedType: 'investment', expectedChannel: 'NACH', expectedCategory: 'Investment & Yield' },
    { date: '09/03/2025', desc: 'ACH D- NIPPON INDIA MF- SIP 77103', ref: 'ACH903', amt: 7500, dir: 'Dr', bucket: 'bank_abbrev', expectedType: 'investment', expectedChannel: 'NACH', expectedCategory: 'Investment & Yield' },
    { date: '09/04/2025', desc: 'ACH D- NIPPON INDIA MF- SIP 77104', ref: 'ACH904', amt: 7500, dir: 'Dr', bucket: 'bank_abbrev', expectedType: 'investment', expectedChannel: 'NACH', expectedCategory: 'Investment & Yield' },

    // --- 4 months of truncated UPIAR Netflix subscription ---
    { date: '14/01/2025', desc: 'UPIAR/503948571201/DR/NETFLIX.C', ref: '503948571201', amt: 649, dir: 'Dr', bucket: 'truncated_upi', expectedType: 'fixed_expense', expectedChannel: 'UPI', expectedCategory: 'Software Subscription' },
    { date: '14/02/2025', desc: 'UPIAR/503948571202/DR/NETFLIX.C', ref: '503948571202', amt: 649, dir: 'Dr', bucket: 'truncated_upi', expectedType: 'fixed_expense', expectedChannel: 'UPI', expectedCategory: 'Software Subscription' },
    { date: '14/03/2025', desc: 'UPIAR/503948571203/DR/NETFLIX.C', ref: '503948571203', amt: 649, dir: 'Dr', bucket: 'truncated_upi', expectedType: 'fixed_expense', expectedChannel: 'UPI', expectedCategory: 'Software Subscription' },
    { date: '14/04/2025', desc: 'UPIAR/503948571204/DR/NETFLIX.C', ref: '503948571204', amt: 649, dir: 'Dr', bucket: 'truncated_upi', expectedType: 'fixed_expense', expectedChannel: 'UPI', expectedCategory: 'Software Subscription' },

    // --- Truncated UPI & Mixed Case one-off expenses / credits ---
    { date: '16/01/2025', desc: 'UPI/419283746501/Swiggy In/swiggy@ax', ref: '419283746501', amt: 380, dir: 'Dr', bucket: 'truncated_upi', expectedType: 'additional_expense', expectedChannel: 'UPI' },
    { date: '18/01/2025', desc: 'UPI-ZOMATO ONLINE ORD-419283746502-zomato@', ref: '419283746502', amt: 540, dir: 'Dr', bucket: 'truncated_upi', expectedType: 'additional_expense', expectedChannel: 'UPI' },
    { date: '22/01/2025', desc: 'UPI/DR/501928374611/BLINKIT GROC/blink', ref: '501928374611', amt: 815, dir: 'Dr', bucket: 'truncated_upi', expectedType: 'additional_expense', expectedChannel: 'UPI' },
    { date: '25/01/2025', desc: 'upi/dr/507123456789/Starbucks Coffee/sbux@okicici', ref: '507123456789', amt: 410, dir: 'Dr', bucket: 'mixed_case', expectedType: 'additional_expense', expectedChannel: 'UPI' },
    { date: '02/02/2025', desc: 'UPI/DR/505968771234/UBER TRIP/', ref: '505968771234', amt: 325, dir: 'Dr', bucket: 'truncated_upi', expectedType: 'additional_expense', expectedChannel: 'UPI', expectedCategory: 'Operations & Travel' },
    { date: '10/02/2025', desc: 'UPI/DR/506978871234/AMZN MKTPL', ref: '506978871234', amt: 1799, dir: 'Dr', bucket: 'truncated_upi', expectedType: 'additional_expense', expectedChannel: 'UPI' },
    { date: '13/02/2025', desc: 'REV-UPI/DR/506978871234/AMZN MKTPL', ref: 'REV5069788', amt: 1799, dir: 'Cr', bucket: 'bank_abbrev', expectedType: 'refund', requireRefundLink: true },
    { date: '20/02/2025', desc: 'UPI/CR/504958671234/PRIYA V/priy', ref: '504958671234', amt: 2500, dir: 'Cr', bucket: 'truncated_upi', expectedType: 'additional_income', expectedChannel: 'UPI' },

    // --- Bank-specific ATM / POS / Interest / Broking / CC abbreviations ---
    { date: '24/02/2025', desc: 'ATW-412345XXXXXX9012-MG ROAD ATM BLR', ref: 'ATW9012', amt: 4000, dir: 'Dr', bucket: 'bank_abbrev', expectedType: 'additional_expense', expectedChannel: 'ATM', expectedCategory: 'Cash Withdrawal' },
    { date: '04/03/2025', desc: 'NFS/CASH WDL/HDFC ATM/501928', ref: 'NFS501928', amt: 3000, dir: 'Dr', bucket: 'bank_abbrev', expectedType: 'additional_expense', expectedChannel: 'ATM', expectedCategory: 'Cash Withdrawal' },
    { date: '10/03/2025', desc: 'POS 4321XXXXXXXX5678 APOLLO PHARMACY BLR', ref: 'POS5678', amt: 680, dir: 'Dr', bucket: 'bank_abbrev', expectedType: 'additional_expense', expectedChannel: 'POS' },
    { date: '12/03/2025', desc: 'BIL/INB/CRED PAY/HDFC CARD 9981', ref: 'CRED9981', amt: 14200, dir: 'Dr', bucket: 'bank_abbrev', expectedType: 'additional_expense', expectedCategory: 'Credit Card Bill' },
    { date: '18/03/2025', desc: 'EBA/BSE/ZERODHA BROKING/EQ PURCHASE', ref: 'EBA7721', amt: 12000, dir: 'Dr', bucket: 'bank_abbrev', expectedType: 'investment', expectedCategory: 'Investment & Yield' },
    { date: '31/03/2025', desc: 'INT.PD: 01-01-2025 TO 31-03-2025', ref: 'INTQ1', amt: 842.50, dir: 'Cr', bucket: 'bank_abbrev', expectedType: 'additional_income', expectedChannel: 'INTEREST' },

    // --- Similar-looking payees (Amazon Pay vs AWS, Google Pay friend vs Google Workspace, HDFC CC vs HDFC Loan, unknown) ---
    { date: '15/03/2025', desc: 'NEFT DR/512000111/OUTWARD TRF', ref: '512000111', amt: 18000, dir: 'Dr', bucket: 'self_transfer_pair', expectedType: 'self_transfer', expectedChannel: 'NEFT' },
    { date: '22/03/2025', desc: 'AWS EMEA SARL CLOUD SERVICES', ref: 'AWS991', amt: 1950, dir: 'Dr', bucket: 'similar_payee', expectedType: 'additional_expense', expectedCategory: 'Infrastructure & Cloud' },
    { date: '26/03/2025', desc: 'UPI/DR/513111222333/GOOGLE INDIA DIGITAL/gpay@okaxis/Dinner to Rohan', ref: '513111222333', amt: 920, dir: 'Dr', bucket: 'similar_payee', expectedType: 'additional_expense', expectedChannel: 'UPI' },
    { date: '19/04/2025', desc: 'HDFC BANK CREDIT CARD AUTO DEBIT 4412', ref: 'CCAUTO4412', amt: 9800, dir: 'Dr', bucket: 'similar_payee', expectedType: 'additional_expense', expectedCategory: 'Credit Card Bill' },
    { date: '23/04/2025', desc: 'NEFT DR-KKBK0000987-ARJUN MEHTA-LOAN REPAYMENT FRIEND-REF11223344', ref: '11223344', amt: 6000, dir: 'Dr', bucket: 'long_neft', expectedType: 'additional_expense', expectedChannel: 'NEFT' },
    { date: '28/04/2025', desc: 'UPI/DR/514999888777/VISHWAKARMA ENT/q881293@ybl', ref: '514999888777', amt: 775, dir: 'Dr', bucket: 'unknown_merchant', expectedType: 'additional_expense', expectedChannel: 'UPI', expectedCategory: 'Uncategorised' },
  ];

  // Secondary SBI account (last4: 8822) — 2 rows for self-transfer cross-account matching
  const rowsB = [
    { date: '15/03/2025', desc: 'NEFT CR/512000112/INWARD CLG', ref: '512000112', amt: 18000, dir: 'Cr', bucket: 'self_transfer_pair', expectedType: 'self_transfer', expectedChannel: 'NEFT' },
    { date: '20/04/2025', desc: 'IMPS/511223344556/SELF TRF TO HDFC 4411', ref: '511223344556', amt: 5000, dir: 'Dr', bucket: 'similar_payee', expectedType: 'self_transfer', expectedChannel: 'IMPS' },
  ];

  const toCsv = (rows) => {
    const lines = ['Txn Date,Particulars,Ref No,Amount,Dr/Cr'];
    for (const r of rows) {
      lines.push(`${r.date},"${r.desc}",${r.ref},${r.amt.toFixed(2)},${r.dir}`);
    }
    return lines.join('\n');
  };

  return { rowsA, rowsB, csvA: toCsv(rowsA), csvB: toCsv(rowsB) };
}

function evaluateRow(expected, actual) {
  const errors = [];
  if (actual.suggestedType !== expected.expectedType) {
    errors.push(`type: expected=${expected.expectedType} actual=${actual.suggestedType}`);
  }
  if (expected.expectedChannel && actual.detectedChannel !== expected.expectedChannel) {
    errors.push(`channel: expected=${expected.expectedChannel} actual=${actual.detectedChannel}`);
  }
  if (expected.expectedCategory && actual.suggestedCategory !== expected.expectedCategory) {
    errors.push(`category: expected=${expected.expectedCategory} actual=${actual.suggestedCategory}`);
  }
  if (expected.requireRefundLink && !actual.refundOfExtractedRowId) {
    errors.push('refundOfExtractedRowId: expected non-null link, actual=null');
  }
  return errors;
}

async function runHeldOutEvaluation() {
  console.log('========================================================================');
  console.log('🧪 STS FINTECH - PHASE 4A HELD-OUT MESSY DATASET EVALUATION (UN-TUNED)');
  console.log('========================================================================\n');

  const pyPort = await findFreePort();
  process.env.STS_AI_MICROSERVICE_URL = `http://127.0.0.1:${pyPort}`;
  const pyService = await startEphemeralPythonService(pyPort);
  const { baseUrl, close } = await startIsolatedTestServer(app, pool);
  const createdUserIds = [];

  try {
    const ts = Date.now();
    const client = new SessionClient(baseUrl);
    const reg = await client.register(`p4a_heldout_${ts}@stsfintech.test`, 'StrongPass123!', 'Phase4A HeldOut');
    assert.strictEqual(reg.status, 201);
    const userId = reg.body.user.id;
    createdUserIds.push(userId);

    const acctA = (await client.req('/api/bank-accounts', {
      method: 'POST',
      body: { bankName: 'HDFC Bank', accountLast4: '4411', accountType: 'savings' },
    })).body.data;
    const acctB = (await client.req('/api/bank-accounts', {
      method: 'POST',
      body: { bankName: 'SBI', accountLast4: '8822', accountType: 'savings' },
    })).body.data;

    const dataset = buildHeldOutDataset();
    const stmtAId = await uploadAndExtractCsv(client, {
      bankAccountId: acctA.id,
      filename: 'hdfc_heldout_5m.csv',
      csvText: dataset.csvA,
    });
    const stmtBId = await uploadAndExtractCsv(client, {
      bankAccountId: acctB.id,
      filename: 'sbi_heldout_2m.csv',
      csvText: dataset.csvB,
    });

    const classRes = await client.req(`/api/statements/${stmtAId}/classify`, { method: 'POST', body: {} });
    assert.strictEqual(classRes.status, 200);
    assert.strictEqual(classRes.body.ledgerPosted, false);

    const prevA = classRes.body.preview;
    const prevB = (await client.req(`/api/statements/${stmtBId}/preview`)).body.data;

    const pairs = [
      ...dataset.rowsA.map((exp, i) => ({ acct: 'HDFC-4411', exp, act: prevA.rows[i] })),
      ...dataset.rowsB.map((exp, i) => ({ acct: 'SBI-8822', exp, act: prevB.rows[i] })),
    ];

    assert.strictEqual(pairs.length, 48, 'Held-out dataset should have 48 rows (>= 40)');

    let exactPassed = 0;
    let typeOnlyPassed = 0;
    const failures = [];
    const bucketStats = new Map();

    for (const p of pairs) {
      if (!bucketStats.has(p.exp.bucket)) {
        bucketStats.set(p.exp.bucket, { total: 0, exact: 0, typeOnly: 0 });
      }
      const bs = bucketStats.get(p.exp.bucket);
      bs.total++;

      const errs = evaluateRow(p.exp, p.act);
      if (p.act.suggestedType === p.exp.expectedType) {
        typeOnlyPassed++;
        bs.typeOnly++;
      }
      if (errs.length === 0) {
        exactPassed++;
        bs.exact++;
      } else {
        failures.push({
          acct: p.acct,
          date: p.exp.date,
          desc: p.exp.desc,
          bucket: p.exp.bucket,
          errors: errs,
          actualSummary: {
            type: p.act.suggestedType,
            channel: p.act.detectedChannel,
            category: p.act.suggestedCategory,
            normalizedCounterparty: p.act.normalizedCounterparty,
            reason: p.act.classificationReason,
          },
        });
      }
    }

    console.log(`Total held-out rows: ${pairs.length}`);
    console.log(`Strict match (type + channel + category + link): ${exactPassed}/${pairs.length} (${((exactPassed / pairs.length) * 100).toFixed(1)}%)`);
    console.log(`Suggested type match only:                      ${typeOnlyPassed}/${pairs.length} (${((typeOnlyPassed / pairs.length) * 100).toFixed(1)}%)\n`);

    console.log('--- Per-Bucket Breakdown ---');
    for (const [bucket, st] of bucketStats.entries()) {
      console.log(`  ${bucket.padEnd(22)} | exact=${st.exact}/${st.total} (${((st.exact / st.total) * 100).toFixed(1)}%) | typeOnly=${st.typeOnly}/${st.total}`);
    }

    console.log(`\n--- Failures (${failures.length}) ---`);
    for (const f of failures) {
      console.log(`  [${f.acct}] ${f.date} | ${f.desc}`);
      console.log(`    Errors: ${f.errors.join(' ; ')}`);
      console.log(`    Actual: type=${f.actualSummary.type}, ch=${f.actualSummary.channel}, cat=${f.actualSummary.category}, norm=${f.actualSummary.normalizedCounterparty}, reason=${f.actualSummary.reason}`);
    }

    // Invariant check: still zero segregation writes
    const segCheck = await pool.query('SELECT COUNT(*)::int AS total FROM segregation WHERE user_id = ANY($1::int[]);', [createdUserIds]);
    assert.strictEqual(segCheck.rows[0].total, 0, 'Phase 4A held-out run must NEVER write to segregation');
    console.log('\n✔ Verified zero writes to segregation.');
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

runHeldOutEvaluation().catch((err) => {
  console.error('\n❌ HELD-OUT EVALUATION CRASHED:', err);
  process.exitCode = 1;
});
