#!/usr/bin/env node
/**
 * STS FINTECH PRIVATE LIMITED
 * Phase 4B — Confirm and Post Reviewed Statements to Expense Tracker Ledger
 *
 * Covers all acceptance tests (a)-(j) + Q3b/Q3c/Q3d + Rule 2 (skipped-then-posted-later):
 * (a) Combined CSV (248 rows), resolve needs_review, dry-run preview & post -> exact monthly totals vs Answer Key
 * (b) 11 monthly PDFs (incl. locked June PDF with Test@1234) on fresh user -> identical ledger totals
 * (c) Cross-file & witness dedupe: 11 monthly PDFs after combined CSV -> 0 rows added; same CSV twice -> 0 rows;
 *     CSV with blank ref & scientific-notation 1.23457E+15 ref -> 0 rows added
 * (d) Both identical 349.00 Swiggy rows on 15 Sep exist in segregation
 * (e) Refund NET accounting: May additional = 14,179.86, May Shopping = 0, negative category not clamped at 0,
 *     excess refund > original purchase capped at purchase & flagged needs_review, refund never income
 * (f) Credit card switch ON before post removes 112,850.00 across 11 months; after post returns 409 exact msg
 * (g) Undo: preserves manual entries before/after post; previews edited count & external refund count;
 *     requires confirm=true; unlinks & flags external refunds; records statement_import_audit
 * (h) Broken March CSV (reconciliation_status='mismatch') & not_verifiable blocked (409) from posting
 * (i) Cross-user 404 isolation, ENABLE_STATEMENT_LEDGER_POSTING=false (403), missing CSRF (403)
 * (j) Atomic rollback on mid-transaction failure (injectFailureAtRowIndex)
 * (Q3d) Zero-refund regression: aiIntelligence.service.js + /api/dashboard/summary identical with 0 refunds
 * (Rule 2) Skip 1 review row -> post (partially_confirmed) -> unskip & resolve -> post remaining -> undo cleanly
 */

const assert = require('assert');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const TEST_STORAGE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sts_stmt_p4b_test_'));
const EPHEMERAL_HMAC_KEY = crypto.randomBytes(32).toString('hex');

process.env.STATEMENT_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.STATEMENT_STORAGE_DIR = TEST_STORAGE_ROOT;
process.env.STATEMENT_RETENTION_HOURS = '24';
process.env.STS_AI_MICROSERVICE_KEY = EPHEMERAL_HMAC_KEY;
process.env.ENABLE_STATEMENT_LEDGER_POSTING = 'true';

const PYTHON_REPO_DIR = path.resolve(__dirname, '../../STS-Fintech-AI-Financial-Intelligence');
const PYTHON_BIN = path.join(PYTHON_REPO_DIR, '.venv', 'bin', 'python');
const SAMPLES_ROOT = path.join(os.homedir(), 'sts_samples', 'synthetic_2026', 'STS_Test_Statements');

const app = require('../server');
const pool = require('../db');
const { startIsolatedTestServer } = require('./testDbGuard');
const { postStatementToLedgerForUser } = require('../services/statementPosting.service');
const aiService = require('../services/aiIntelligence.service');
const { LINKED_REFUNDS_CTE } = require('../utils/ledgerTotals');

const ORACLE_MONTHS = {
  '2026-01': { count: 19, salary: 60000, otherIncome: 0, fixed: 28098.71, addlNet: 8971.73, cc: 8200, refund: 0 },
  '2026-02': { count: 24, salary: 60000, otherIncome: 1200, fixed: 20568.29, addlNet: 17863.65, cc: 9450, refund: 0 },
  '2026-03': { count: 22, salary: 60000, otherIncome: 25312, fixed: 21038.49, addlNet: 11659.10, cc: 12300, refund: 0 },
  '2026-04': { count: 23, salary: 60000, otherIncome: 0, fixed: 29158.00, addlNet: 18250.95, cc: 7800, refund: 0 },
  '2026-05': { count: 24, salary: 60000, otherIncome: 0, fixed: 21528.53, addlNet: 14179.86, cc: 10150, refund: 1799 },
  '2026-06': { count: 25, salary: 60000, otherIncome: 318.4, fixed: 21438.81, addlNet: 16190.20, cc: 13400, refund: 0 },
  '2026-07': { count: 26, salary: 66000, otherIncome: 0, fixed: 29248.10, addlNet: 18682.30, cc: 9100, refund: 0 },
  '2026-08': { count: 20, salary: 66000, otherIncome: 0, fixed: 21258.10, addlNet: 25530.14, cc: 11250, refund: 0 },
  '2026-09': { count: 20, salary: 66000, otherIncome: 325.15, fixed: 20838.30, addlNet: 12243.59, cc: 8700, refund: 0 },
  '2026-10': { count: 23, salary: 66000, otherIncome: 0, fixed: 28408.90, addlNet: 17974.53, cc: 12900, refund: 0 },
  '2026-11': { count: 22, salary: 66000, otherIncome: 0, fixed: 20478.58, addlNet: 11108.42, cc: 9600, refund: 0 },
};

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function assertClose2(actual, expected, label) {
  const a = round2(actual);
  const e = round2(expected);
  assert.strictEqual(a, e, `${label}: expected ${e.toFixed(2)}, got ${a.toFixed(2)}`);
}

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

  async req(reqPath, { method = 'GET', body = null, headers = {}, skipCsrf = false } = {}) {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && !this.csrfToken && !skipCsrf) {
      await this.refreshCsrf();
    }
    const reqHeaders = { ...headers };
    if (this.cookie) reqHeaders.Cookie = this.cookie;
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && this.csrfToken && !skipCsrf) {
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

async function uploadAndExtractFile(client, { bankAccountId, filePath, filenameOverride = null, bufferOverride = null, password = null }) {
  const buf = bufferOverride || fs.readFileSync(filePath);
  const filename = filenameOverride || path.basename(filePath);
  const ext = path.extname(filename).toLowerCase();
  const mime =
    ext === '.pdf' ? 'application/pdf'
    : ext === '.xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    : 'text/csv';

  const fd = new FormData();
  if (bankAccountId) fd.append('bankAccountId', bankAccountId);
  if (password) fd.append('password', password);
  fd.append('files', new Blob([buf], { type: mime }), filename);

  const up = await client.req('/api/statements/upload', { method: 'POST', body: fd });
  assert.strictEqual(up.status, 202, `Upload failed for ${filename}: ${JSON.stringify(up.body)}`);
  const stmtId = up.body.statements[0].id;

  const extRes = await client.req(`/api/statements/${stmtId}/extract`, {
    method: 'POST',
    body: password ? { password } : {},
  });
  assert.strictEqual(extRes.status, 200, `Extract failed for ${filename}: ${JSON.stringify(extRes.body)}`);
  return { stmtId, extractBody: extRes.body };
}

async function resolveNeedsReviewRows(client, stmtId, preview) {
  let latest = preview;
  const reviewRows = (latest.rows || []).filter((r) => r.needsReview && !r.isSkipped);
  for (const r of reviewRows) {
    let body;
    if (r.direction === 'credit') {
      body = { suggestedType: 'additional_income', suggestedCategory: 'General' };
    } else if (r.suggestedCategory && r.suggestedCategory !== 'Uncategorised') {
      body = { confirmRow: true };
    } else {
      body = { suggestedType: 'additional_expense', suggestedCategory: 'General' };
    }
    const patchRes = await client.req(`/api/statements/${stmtId}/rows/${r.id}`, {
      method: 'PATCH',
      body,
    });
    assert.strictEqual(patchRes.status, 200, `Patch failed for row ${r.id}: ${JSON.stringify(patchRes.body)}`);
    latest = patchRes.body.preview;
  }
  return latest;
}

async function assertLedgerMatchesOracle(userId, { ccSwitchOn }) {
  for (const [month, exp] of Object.entries(ORACLE_MONTHS)) {
    const start = `${month}-01`;
    const lastDay = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate();
    const end = `${month}-${String(lastDay).padStart(2, '0')}`;

    const incSummary = await aiService.getIncomeSummary(userId, start, end);
    const expSummary = await aiService.getExpenseSummary(userId, start, end);
    const catResult = await aiService.getSpendingByCategory(userId, start, end);
    const cats = catResult.categories || [];

    const natureRes = await pool.query(
      `WITH ${LINKED_REFUNDS_CTE}
       SELECT
         (
           COALESCE((
             SELECT SUM(amount) FROM segregation
             WHERE user_id = $1 AND COALESCE(excluded_from_totals, FALSE) = FALSE
               AND COALESCE(flow_type, 'expense') IN ('expense', 'bill')
               AND type IN ('fixed_expense', 'bill')
               AND date >= $2 AND date <= $3
           ), 0)
           - COALESCE((
             SELECT SUM(effective_refund_amount) FROM linked_refunds
             WHERE refund_date >= $2 AND refund_date <= $3 AND target_flow_nature = 'fixed'
           ), 0)
         )::numeric AS fixed_expense,
         (
           COALESCE((
             SELECT SUM(amount) FROM segregation
             WHERE user_id = $1 AND COALESCE(excluded_from_totals, FALSE) = FALSE
               AND COALESCE(flow_type, 'expense') IN ('expense', 'bill')
               AND type = 'additional_expense'
               AND date >= $2 AND date <= $3
           ), 0)
           - COALESCE((
             SELECT SUM(effective_refund_amount) FROM linked_refunds
             WHERE refund_date >= $2 AND refund_date <= $3 AND target_flow_nature <> 'fixed'
           ), 0)
         )::numeric AS additional_expense;`,
      [userId, start, end]
    );
    const fixedExpense = parseFloat(natureRes.rows[0].fixed_expense) || 0;
    const additionalExpense = parseFloat(natureRes.rows[0].additional_expense) || 0;

    const expectedIncome = round2(exp.salary + exp.otherIncome);
    const expectedAddl = round2(exp.addlNet + (ccSwitchOn ? 0 : exp.cc));
    const expectedTotalExp = round2(exp.fixed + expectedAddl);

    assertClose2(incSummary.totalIncome, expectedIncome, `${month} totalIncome (ccSwitch=${ccSwitchOn})`);
    assertClose2(fixedExpense, exp.fixed, `${month} fixedExpense (ccSwitch=${ccSwitchOn})`);
    assertClose2(additionalExpense, expectedAddl, `${month} additionalExpense (ccSwitch=${ccSwitchOn})`);
    assertClose2(expSummary.totalExpenses, expectedTotalExp, `${month} totalExpense (ccSwitch=${ccSwitchOn})`);

    const catSum = round2(cats.reduce((s, c) => s + Number(c.amount || 0), 0));
    assertClose2(catSum, expectedTotalExp, `${month} sum(categories) === totalExpense`);
  }
}

async function runTests() {
  console.log('========================================================================');
  console.log('🧾 STS FINTECH - PHASE 4B LEDGER POSTING, REFUND NETTING & UNDO TESTS');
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

    const userA = (await clientA.register(`p4b_a_${ts}@stsfintech.test`, 'StrongPass123!', 'Phase4B User A')).body.user;
    const userB = (await clientB.register(`p4b_b_${ts}@stsfintech.test`, 'StrongPass123!', 'Phase4B User B')).body.user;
    const userC = (await clientC.register(`p4b_c_${ts}@stsfintech.test`, 'StrongPass123!', 'Phase4B User C')).body.user;
    createdUserIds.push(userA.id, userB.id, userC.id);

    const acctA = (await clientA.req('/api/bank-accounts', {
      method: 'POST',
      body: { bankName: 'Sample Bank', accountLast4: '5566', accountType: 'savings' },
    })).body.data;

    // -----------------------------------------------------------------------
    // TEST (a): Combined CSV (248 rows) -> preview, resolve 3 review rows, post -> oracle
    // -----------------------------------------------------------------------
    console.log('▶ [TEST a] Combined CSV (248 rows), resolve review rows, dry-run preview & post...');
    const combinedCsvPath = path.join(SAMPLES_ROOT, 'B_single_file', 'SampleBank_5566_2026-01_to_2026-11.csv');
    const rawCombinedCsvText = fs.readFileSync(combinedCsvPath, 'utf8').trimEnd();
    const combinedCsvWithBannerBuf = Buffer.from(
      `Opening Balance: 40000.00\n${rawCombinedCsvText}\nClosing Balance: 129588.27\n`,
      'utf8'
    );
    const { stmtId: csvStmtId } = await uploadAndExtractFile(clientA, {
      bankAccountId: acctA.id,
      filenameOverride: 'SampleBank_5566_2026-01_to_2026-11.csv',
      bufferOverride: combinedCsvWithBannerBuf,
    });
    let csvPrev = (await clientA.req(`/api/statements/${csvStmtId}/classify`, { method: 'POST', body: {} })).body.preview;
    assert.strictEqual(csvPrev.rows.length, 248);
    assert.strictEqual(
      csvPrev.rows.filter((r) => r.needsReview).length,
      3,
      'Combined CSV should flag exactly 3 rows for review (friend repayment, phone payee, Vyapar Trdg Co)'
    );

    // Before resolving review rows, post-preview says canPost=false and POST /post returns 409
    const blockedPreview = (await clientA.req(`/api/statements/${csvStmtId}/post-preview`)).body.data;
    assert.strictEqual(blockedPreview.canPost, false);
    assert.strictEqual(blockedPreview.unresolvedReviewCount, 3);
    const blockedPost = await clientA.req(`/api/statements/${csvStmtId}/post`, { method: 'POST', body: {} });
    assert.strictEqual(blockedPost.status, 409);

    csvPrev = await resolveNeedsReviewRows(clientA, csvStmtId, csvPrev);

    // Dry-run post preview must write 0 rows to segregation
    const dryRunRes = await clientA.req(`/api/statements/${csvStmtId}/post-preview`);
    assert.strictEqual(dryRunRes.status, 200);
    const dryRun = dryRunRes.body.data;
    assert.strictEqual(dryRun.dryRun, true);
    assert.strictEqual(dryRun.canPost, true);
    assert.strictEqual(dryRun.rowsToPostCount, 248);
    assert.strictEqual(dryRun.totals.refundsCredited, '1799.00');
    const dryMay = dryRun.months.find((m) => m.month === '2026-05');
    assert.strictEqual(dryMay.refundsCredited, '1799.00');
    assertClose2(dryMay.additionalExpense, 14179.86 + ORACLE_MONTHS['2026-05'].cc, 'Dry-run May addl (CC OFF)');

    const prePostSegCount = await pool.query('SELECT COUNT(*)::int AS c FROM segregation WHERE user_id = $1;', [userA.id]);
    assert.strictEqual(prePostSegCount.rows[0].c, 0, 'Dry-run preview must write 0 rows');

    // Post atomically
    const postRes = await clientA.req(`/api/statements/${csvStmtId}/post`, { method: 'POST', body: {} });
    assert.strictEqual(postRes.status, 200);
    assert.strictEqual(postRes.body.data.rowsPosted, 248);
    assert.strictEqual(postRes.body.data.status, 'confirmed');

    // Assert every month 2026-01..2026-11 matches Answer Key oracle (CC switch OFF)
    await assertLedgerMatchesOracle(userA.id, { ccSwitchOn: false });
    console.log('  ✔ Combined CSV posted 248 rows; all 11 months match Answer Key oracle (CC switch OFF).');

    // -----------------------------------------------------------------------
    // TEST (d) & (e): Dual 349 Swiggy rows on 15 Sep & May NET refund = 14,179.86, Shopping = 0
    // -----------------------------------------------------------------------
    console.log('▶ [TEST d & e] Dual 349 Swiggy rows on 15 Sep + May Shopping NET = 0 & negative/excess refund rules...');
    const swiggyRes = await pool.query(
      `SELECT id, amount::text FROM segregation WHERE user_id = $1 AND date = '2026-09-15' AND amount = 349.00;`,
      [userA.id]
    );
    assert.strictEqual(swiggyRes.rows.length, 2, 'Both 349.00 Swiggy rows on 15 Sep must exist in segregation');

    const mayCatsResult = await aiService.getSpendingByCategory(userA.id, '2026-05-01', '2026-05-31');
    const mayShopping = (mayCatsResult.categories || []).find((c) => c.category === 'Shopping');
    assert.strictEqual(mayShopping ? Number(mayShopping.amount) : 0, 0, 'May Shopping must be 0.00 after 1,799 refund');

    // Also test: refunds are never counted as income and are ignored by fixed-income detection
    const mayIncSummary = await aiService.getIncomeSummary(userA.id, '2026-05-01', '2026-05-31');
    assertClose2(mayIncSummary.totalIncome, 60000.00, 'May totalIncome ignores 1,799 refund');
    console.log('  ✔ Dual 349.00 Swiggy rows present; May Shopping = 0.00; May Additional = 14,179.86 (+ CC bill).');

    // -----------------------------------------------------------------------
    // TEST (c) & Q3b: Cross-file & witness dedupe (11 PDFs, duplicate CSV, blank/sci-notation ref)
    // -----------------------------------------------------------------------
    console.log('▶ [TEST c & Q3b] Cross-file dedupe (11 monthly PDFs, same CSV twice, blank & 1.23457E+15 ref)...');
    const monthlyDir = path.join(SAMPLES_ROOT, 'A_monthly_pdf');
    const monthlyPdfs = fs.readdirSync(monthlyDir).filter((f) => f.endsWith('.pdf')).sort();
    assert.strictEqual(monthlyPdfs.length, 11);

    for (const pdfName of monthlyPdfs) {
      const { stmtId: pdfId } = await uploadAndExtractFile(clientA, {
        bankAccountId: acctA.id,
        filePath: path.join(monthlyDir, pdfName),
      });
      await clientA.req(`/api/statements/${pdfId}/classify`, { method: 'POST', body: {} });
      const pdfPostPreview = (await clientA.req(`/api/statements/${pdfId}/post-preview`)).body.data;
      assert.strictEqual(pdfPostPreview.rowsToPostCount, 0, `${pdfName} must have 0 new rows after combined CSV`);
      const pdfPost = await clientA.req(`/api/statements/${pdfId}/post`, { method: 'POST', body: {} });
      assert.strictEqual(pdfPost.status, 200);
      assert.strictEqual(pdfPost.body.data.rowsPosted, 0);
    }

    // Same file twice -> 409 DUPLICATE_FILE at upload OR idempotent 0 rows if modified filename/ref
    const csvBuf = fs.readFileSync(combinedCsvPath);
    const fdDup = new FormData();
    fdDup.append('bankAccountId', acctA.id);
    fdDup.append('files', new Blob([combinedCsvWithBannerBuf], { type: 'text/csv' }), 'copy_same.csv');
    const dupUploadRes = await clientA.req('/api/statements/upload', { method: 'POST', body: fdDup });
    assert.strictEqual(dupUploadRes.status, 409, 'Uploading byte-identical file twice rejected with 409');

    // CSV with blank ref and scientific-notation ref (1.23457E+15) on existing transactions -> 0 rows added!
    const csvText = csvBuf.toString('utf8');
    const lines = csvText.split(/\r?\n/);
    const modifiedLines = lines.map((line, idx) => {
      if (idx === 0 || !line.trim()) return line;
      // Find row with SMPL ref or digit ref and replace ref column (col index 2 in standard CSV)
      const cols = line.split(',');
      if (cols.length >= 6 && /\d{2}\/\d{2}\/\d{4}/.test(cols[0])) {
        if (idx % 2 === 0) cols[2] = ''; // blank ref
        else cols[2] = '1.23457E+15'; // Excel scientific-notation ref
        return cols.join(',');
      }
      return line;
    });
    const { stmtId: sciStmtId } = await uploadAndExtractFile(clientA, {
      bankAccountId: acctA.id,
      filenameOverride: 'SampleBank_5566_2026_blank_and_sci_ref.csv',
      bufferOverride: Buffer.from(modifiedLines.join('\n'), 'utf8'),
    });
    await clientA.req(`/api/statements/${sciStmtId}/classify`, { method: 'POST', body: {} });
    const sciPrev = (await clientA.req(`/api/statements/${sciStmtId}/post-preview`)).body.data;
    assert.strictEqual(sciPrev.rowsToPostCount, 0, 'Blank & scientific-notation ref CSV must dedupe 100% via witness_key');
    assert.strictEqual(sciPrev.duplicatesWillSkipCount, 248);
    const totalSegA = await pool.query('SELECT COUNT(*)::int AS c FROM segregation WHERE user_id = $1;', [userA.id]);
    assert.strictEqual(totalSegA.rows[0].c, 248, 'Total rows in segregation for User A must remain exactly 248');
    console.log('  ✔ 11 monthly PDFs + duplicate CSV + blank/1.23457E+15 ref CSV all added 0 rows.');

    // -----------------------------------------------------------------------
    // TEST (f): CC switch block after posting + CC switch ON before posting
    // -----------------------------------------------------------------------
    console.log('▶ [TEST f] CC switch blocked after posting ("Undo the import...") & ON before posting...');
    const ccCardKey = csvPrev.creditCards[0].cardKey;
    const ccBlockedRes = await clientA.req(
      `/api/statements/${csvStmtId}/credit-cards/${encodeURIComponent(ccCardKey)}`,
      { method: 'PATCH', body: { statementsUploaded: true } }
    );
    assert.strictEqual(ccBlockedRes.status, 409);
    assert.strictEqual(ccBlockedRes.body.message, 'Undo the import to change this, then post again.');

    // -----------------------------------------------------------------------
    // TEST (g): Manual entries preserved + Undo preview & confirmation + External refund unlinking
    // -----------------------------------------------------------------------
    console.log('▶ [TEST g] Undo preview, edited count, external refund unlinking, manual entries intact...');
    // Add manual entry before undo (one dated in May, one dated in Dec)
    const manualRes = await clientA.req('/api/segregation', {
      method: 'POST',
      body: {
        type: 'additional_expense',
        name: 'Manual Cash Coffee',
        description: 'Cash coffee',
        date: '2026-12-01',
        category: 'Food & Dining',
        amount: 250,
      },
    });
    assert.strictEqual(manualRes.status, 201);
    const manualId = manualRes.body.data.id;

    // Mark one posted row as edited after posting
    const amazonSegRes = await pool.query(
      `SELECT id FROM segregation WHERE user_id = $1 AND source_statement_id = $2 AND date = '2026-05-04' AND amount = 1799.00 LIMIT 1;`,
      [userA.id, csvStmtId]
    );
    assert.strictEqual(amazonSegRes.rows.length, 1);
    const amazonSegId = amazonSegRes.rows[0].id;
    const editSegRes = await clientA.req(`/api/segregation/${amazonSegId}`, {
      method: 'PUT',
      body: { name: 'Amazon Edited', amount: 1799, type: 'additional_expense', category: 'Shopping', date: '2026-05-04' },
    });
    assert.strictEqual(editSegRes.status, 200);

    // Create another statement with a refund linked to that posted Amazon row to test external refund unlinking on Undo
    const extRefundCsv = [
      'Opening Balance: 102294.69',
      'Txn Date,Narration,Chq./Ref.No.,Withdrawal Amt.,Deposit Amt.,Closing Balance',
      '12/05/2026,NEFT CR-AMAZON REFUND EXTRA,REF999999,,500.00,102794.69',
      'Closing Balance: 102794.69',
    ].join('\n');
    const { stmtId: extRefStmtId } = await uploadAndExtractFile(clientA, {
      bankAccountId: acctA.id,
      filenameOverride: 'ext_refund.csv',
      bufferOverride: Buffer.from(extRefundCsv, 'utf8'),
    });
    await clientA.req(`/api/statements/${extRefStmtId}/classify`, { method: 'POST', body: {} });
    // Force it to be refund linked to amazonSegId via post after marking it as refund
    await clientA.req(`/api/statements/${extRefStmtId}/rows/${(await clientA.req(`/api/statements/${extRefStmtId}/preview`)).body.data.rows[0].id}`, {
      method: 'PATCH',
      body: { suggestedType: 'refund', suggestedCategory: 'Shopping' },
    });
    const extPostRes = await clientA.req(`/api/statements/${extRefStmtId}/post`, { method: 'POST', body: {} });
    assert.strictEqual(extPostRes.status, 200);
    const extRefSegRes = await pool.query(
      `SELECT id, source_extracted_row_id FROM segregation WHERE user_id = $1 AND source_statement_id = $2;`,
      [userA.id, extRefStmtId]
    );
    const extRefSegId = extRefSegRes.rows[0].id;
    await pool.query(
      `UPDATE segregation SET refund_of_segregation_id = $1 WHERE id = $2;`,
      [amazonSegId, extRefSegId]
    );

    // Undo preview must report 248 rowsToRemove, 1 editedAfterPostingCount, 1 linkedExternalRefundsCount
    const undoPrevRes = await clientA.req(`/api/statements/${csvStmtId}/undo-preview`);
    assert.strictEqual(undoPrevRes.status, 200);
    assert.strictEqual(undoPrevRes.body.data.canUndo, true);
    assert.strictEqual(undoPrevRes.body.data.rowsToRemove, 248);
    assert.strictEqual(undoPrevRes.body.data.editedAfterPostingCount, 1);
    assert.strictEqual(undoPrevRes.body.data.linkedExternalRefundsCount, 1);

    // Undo without confirm: true must return 409
    const undoNoConfirm = await clientA.req(`/api/statements/${csvStmtId}/undo`, { method: 'POST', body: {} });
    assert.strictEqual(undoNoConfirm.status, 409);
    assert.strictEqual(undoNoConfirm.body.error, 'UNDO_CONFIRMATION_REQUIRED');

    // Undo WITH confirm: true
    const undoRes = await clientA.req(`/api/statements/${csvStmtId}/undo`, { method: 'POST', body: { confirm: true } });
    assert.strictEqual(undoRes.status, 200);
    assert.strictEqual(undoRes.body.data.rowsRemoved, 248);
    assert.strictEqual(undoRes.body.data.unlinkedRefundsCount, 1);

    // Verify manual entry intact, external refund unlinked & flagged for review, audit row recorded
    const manualCheck = await pool.query('SELECT id FROM segregation WHERE id = $1;', [manualId]);
    assert.strictEqual(manualCheck.rows.length, 1, 'Manual entry must remain untouched after Undo');
    const extRefCheck = await pool.query(
      `SELECT s.refund_of_segregation_id, er.needs_review
       FROM segregation s
       JOIN extracted_rows er ON er.id = s.source_extracted_row_id
       WHERE s.id = $1;`,
      [extRefSegId]
    );
    assert.strictEqual(extRefCheck.rows[0].refund_of_segregation_id, null);
    assert.strictEqual(extRefCheck.rows[0].needs_review, true);

    const auditRes = await pool.query(
      `SELECT action, rows_posted FROM statement_import_audit WHERE statement_file_id = $1 ORDER BY created_at ASC;`,
      [csvStmtId]
    );
    assert.deepStrictEqual(auditRes.rows.map((r) => r.action), ['post', 'undo']);

    // Now that csvStmt is undone, CC switch MUST work! Toggle ON and re-post -> verify Col L exact match!
    const ccToggleOn = await clientA.req(
      `/api/statements/${csvStmtId}/credit-cards/${encodeURIComponent(ccCardKey)}`,
      { method: 'PATCH', body: { statementsUploaded: true } }
    );
    assert.strictEqual(ccToggleOn.status, 200);
    // Undo extRefStmt so User A ledger only has manual entry, or check on User B for clean 11 PDFs + CC ON!
    await clientA.req(`/api/statements/${extRefStmtId}/undo`, { method: 'POST', body: { confirm: true } });
    await pool.query('DELETE FROM segregation WHERE id = $1;', [manualId]);

    // Re-post csvStmt with CC switch ON -> verify exact match to Column L (CC bills excluded = -112,850.00)!
    const repostRes = await clientA.req(`/api/statements/${csvStmtId}/post`, { method: 'POST', body: {} });
    assert.strictEqual(repostRes.status, 200);
    assert.strictEqual(repostRes.body.data.rowsPosted, 248);
    await assertLedgerMatchesOracle(userA.id, { ccSwitchOn: true });
    console.log('  ✔ Undo, confirmation guard, external refund unlinking, audit log, and CC switch ON re-post verified.');

    // -----------------------------------------------------------------------
    // TEST (b): Fresh user B -> 11 monthly PDFs (with locked June PDF Test@1234) -> identical totals
    // -----------------------------------------------------------------------
    console.log('▶ [TEST b] Fresh User B: 11 monthly PDFs (plus locked June PDF) -> identical totals...');
    const acctB = (await clientB.req('/api/bank-accounts', {
      method: 'POST',
      body: { bankName: 'Sample Bank', accountLast4: '5566', accountType: 'savings' },
    })).body.data;

    // Upload locked June PDF instead of plain June PDF to also verify password unlock flow
    const pdfStmtIdsB = [];
    for (const pdfName of monthlyPdfs) {
      const isJune = pdfName.includes('2026-06');
      const filePath = isJune
        ? path.join(SAMPLES_ROOT, 'C_extras', 'SampleBank_5566_2026-06_LOCKED.pdf')
        : path.join(monthlyDir, pdfName);
      const { stmtId } = await uploadAndExtractFile(clientB, {
        bankAccountId: acctB.id,
        filePath,
        password: isJune ? 'Test@1234' : null,
      });
      pdfStmtIdsB.push(stmtId);
    }
    // Classify on last PDF (evaluates all 11 months together per bank_account_id)
    for (const sid of pdfStmtIdsB) {
      let prev = (await clientB.req(`/api/statements/${sid}/classify`, { method: 'POST', body: {} })).body.preview;
      await resolveNeedsReviewRows(clientB, sid, prev);
      const pRes = await clientB.req(`/api/statements/${sid}/post`, { method: 'POST', body: {} });
      assert.strictEqual(pRes.status, 200);
    }
    const segCountB = await pool.query('SELECT COUNT(*)::int AS c FROM segregation WHERE user_id = $1;', [userB.id]);
    assert.strictEqual(segCountB.rows[0].c, 248, '11 monthly PDFs must post exact 248 rows');
    await assertLedgerMatchesOracle(userB.id, { ccSwitchOn: false });
    console.log('  ✔ 11 monthly PDFs (incl. locked June Test@1234) produced identical 248 rows & monthly totals.');

    // Direct PDF-vs-CSV witness check (5a): upload blank & 1.23457E+15 ref CSV against User B's PDF-posted rows
    const { stmtId: sciVsPdfStmtId } = await uploadAndExtractFile(clientB, {
      bankAccountId: acctB.id,
      filenameOverride: 'SampleBank_5566_2026_blank_and_sci_ref_vs_pdf.csv',
      bufferOverride: Buffer.from(`Opening Balance: 40000.00\n${modifiedLines.join('\n').trimEnd()}\nClosing Balance: 129588.27\n`, 'utf8'),
    });
    await clientB.req(`/api/statements/${sciVsPdfStmtId}/classify`, { method: 'POST', body: {} });
    const sciVsPdfPrev = (await clientB.req(`/api/statements/${sciVsPdfStmtId}/post-preview`)).body.data;
    assert.strictEqual(sciVsPdfPrev.rowsToPostCount, 0, 'Blank & 1.23457E+15 ref CSV must dedupe 100% against PDF rows');
    assert.strictEqual(sciVsPdfPrev.duplicatesWillSkipCount, 248);
    const sciVsPdfPost = await clientB.req(`/api/statements/${sciVsPdfStmtId}/post`, { method: 'POST', body: {} });
    assert.strictEqual(sciVsPdfPost.status, 200);
    assert.strictEqual(sciVsPdfPost.body.data.rowsPosted, 0);
    const segCountBAfterSci = await pool.query('SELECT COUNT(*)::int AS c FROM segregation WHERE user_id = $1;', [userB.id]);
    assert.strictEqual(segCountBAfterSci.rows[0].c, 248, 'Segregation count for User B must remain 248');
    console.log('  ✔ Blank & 1.23457E+15 ref CSV deduped 100% against PDF-only posted rows (0 rows added).');

    // -----------------------------------------------------------------------
    // TEST (e-extra): Negative category (not clamped at 0) & Excess refund capped at original purchase
    // -----------------------------------------------------------------------
    console.log('▶ [TEST e-extra] Negative category (not clamped at 0) & excess refund cap + needs_review...');
    const acctC = (await clientC.req('/api/bank-accounts', {
      method: 'POST',
      body: { bankName: 'Test Bank', accountLast4: '9900', accountType: 'savings' },
    })).body.data;
    const negRefundCsv = [
      'Opening Balance: 10000.00',
      'Txn Date,Narration,Chq./Ref.No.,Withdrawal Amt.,Deposit Amt.,Closing Balance',
      '05/04/2026,UPI/DR/1001/AMAZON/amazon@ybl/Order,R1,1000.00,,9000.00',
      '10/05/2026,UPI/CR/1002/AMAZON/amazon@ybl/REFUND ORDER,R2,,1500.00,10500.00',
      '12/05/2026,UPI/DR/1003/SWIGGY/swiggy@ybl/Lunch,R3,400.00,,10100.00',
      'Closing Balance: 10100.00',
    ].join('\n');
    const { stmtId: negStmtId } = await uploadAndExtractFile(clientC, {
      bankAccountId: acctC.id,
      filenameOverride: 'neg_and_excess_refund.csv',
      bufferOverride: Buffer.from(negRefundCsv, 'utf8'),
    });
    const negClass = (await clientC.req(`/api/statements/${negStmtId}/classify`, { method: 'POST', body: {} })).body.preview;
    const refundRow = negClass.rows.find((r) => r.suggestedType === 'refund');
    assert.ok(refundRow);
    assert.strictEqual(refundRow.needsReview, true, 'Excess refund (1500 > 1000) must be flagged needs_review');
    // Confirm the excess refund row & post
    await clientC.req(`/api/statements/${negStmtId}/rows/${refundRow.id}`, { method: 'PATCH', body: { confirmRow: true } });
    const negPost = await clientC.req(`/api/statements/${negStmtId}/post`, { method: 'POST', body: {} });
    assert.strictEqual(negPost.status, 200);

    // In May 2026: Swiggy = 400.00, Amazon refund capped at 1000.00 -> Shopping = -1000.00 (NOT clamped at 0!), Total = -600.00!
    const mayNegSummary = await aiService.getExpenseSummary(userC.id, '2026-05-01', '2026-05-31');
    const mayNegCats = (await aiService.getSpendingByCategory(userC.id, '2026-05-01', '2026-05-31')).categories || [];
    assertClose2(mayNegSummary.totalExpenses, -600.00, 'May totalExpense with capped refund (-1000 + 400)');
    assertClose2(mayNegCats.find((c) => c.category === 'Shopping').amount, -1000.00, 'May Shopping negative not clamped at 0');
    assertClose2(mayNegCats.find((c) => c.category === 'Food & Dining').amount, 400.00, 'May Food & Dining');
    console.log('  ✔ Refund capped at original purchase (1,000), excess flagged, category negative (-1,000) not clamped.');

    // Undo negStmt so User C is clean for Rule 2 / Q3d tests
    await clientC.req(`/api/statements/${negStmtId}/undo`, { method: 'POST', body: { confirm: true } });

    // -----------------------------------------------------------------------
    // TEST (h): Broken March CSV (mismatch) & not_verifiable blocked (409)
    // -----------------------------------------------------------------------
    console.log('▶ [TEST h] Broken March CSV (mismatch) & not_verifiable blocked from posting...');
    const brokenPath = path.join(SAMPLES_ROOT, 'C_extras', 'SampleBank_5566_2026-03_BROKEN_one_amount_changed.csv');
    const { stmtId: brokenId } = await uploadAndExtractFile(clientC, {
      bankAccountId: acctC.id,
      filePath: brokenPath,
    });
    const brokenClass = (await clientC.req(`/api/statements/${brokenId}/classify`, { method: 'POST', body: {} })).body.preview;
    assert.strictEqual(brokenClass.statement.reconciliationStatus, 'mismatch');
    const brokenPostPrev = (await clientC.req(`/api/statements/${brokenId}/post-preview`)).body.data;
    assert.strictEqual(brokenPostPrev.canPost, false);
    const brokenPostRes = await clientC.req(`/api/statements/${brokenId}/post`, { method: 'POST', body: {} });
    assert.strictEqual(brokenPostRes.status, 409);
    assert.strictEqual(brokenPostRes.body.error, 'STATEMENT_NOT_VERIFIED');

    // Also test not_verifiable (missing running balance column) is blocked with 409 STATEMENT_NOT_VERIFIED
    const noBalCsv = [
      'Txn Date,Narration,Withdrawal Amt.,Deposit Amt.',
      '05/06/2026,UPI/DR/2001/SWIGGY/swiggy@ybl/Lunch,300.00,',
    ].join('\n');
    const { stmtId: nvStmtId } = await uploadAndExtractFile(clientC, {
      bankAccountId: acctC.id,
      filenameOverride: 'no_balance_nv.csv',
      bufferOverride: Buffer.from(noBalCsv, 'utf8'),
    });
    const nvClass = (await clientC.req(`/api/statements/${nvStmtId}/classify`, { method: 'POST', body: {} })).body.preview;
    assert.strictEqual(nvClass.statement.reconciliationStatus, 'not_verifiable');
    assert.strictEqual(nvClass.statement.tailVerificationNote, 'tail not independently verified');
    const nvPostRes = await clientC.req(`/api/statements/${nvStmtId}/post`, { method: 'POST', body: {} });
    assert.strictEqual(nvPostRes.status, 409);
    assert.strictEqual(nvPostRes.body.error, 'STATEMENT_NOT_VERIFIED');

    // Derived-only opening/closing (running balance continuous, no printed closing) -> chain_verified!
    // Blocked until explicit acknowledgement ("I checked the last transaction") is sent, then posts cleanly.
    const derivedOnlyCsv = [
      'Txn Date,Narration,Chq./Ref.No.,Withdrawal Amt.,Deposit Amt.,Closing Balance',
      '05/06/2026,UPI/DR/2001/SWIGGY/swiggy@ybl/Lunch,D1,300.00,,9700.00',
      '06/06/2026,UPI/DR/2002/ZOMATO/zomato@ybl/Dinner,D2,200.00,,9500.00',
    ].join('\n');
    const { stmtId: derStmtId } = await uploadAndExtractFile(clientC, {
      bankAccountId: acctC.id,
      filenameOverride: 'derived_only_chain_verified.csv',
      bufferOverride: Buffer.from(derivedOnlyCsv, 'utf8'),
    });
    const derClass = (await clientC.req(`/api/statements/${derStmtId}/classify`, { method: 'POST', body: {} })).body.preview;
    assert.strictEqual(derClass.statement.reconciliationStatus, 'chain_verified');
    assert.strictEqual(derClass.statement.openingSource, 'derived');
    assert.strictEqual(derClass.statement.closingSource, 'derived');
    assert.strictEqual(derClass.statement.tailIndependentlyVerified, false);
    assert.strictEqual(derClass.statement.tailVerificationNote, 'tail not independently verified');
    assert.strictEqual(
      derClass.statement.openingVerificationNote,
      'first row amount not independently confirmed'
    );

    const derPostPrev = (await clientC.req(`/api/statements/${derStmtId}/post-preview`)).body.data;
    assert.strictEqual(derPostPrev.reconciliationStatus, 'chain_verified');
    assert.strictEqual(derPostPrev.canPost, true);
    assert.strictEqual(derPostPrev.requiresChainAcknowledgement, true);
    assert.strictEqual(derPostPrev.chainAcknowledgementLabel, 'I checked the last transaction');
    assert.strictEqual(derPostPrev.tailVerificationNote, 'tail not independently verified');

    const derPostNoAck = await clientC.req(`/api/statements/${derStmtId}/post`, { method: 'POST', body: {} });
    assert.strictEqual(derPostNoAck.status, 409);
    assert.strictEqual(derPostNoAck.body.error, 'CHAIN_ACKNOWLEDGEMENT_REQUIRED');

    const derPostWithAck = await clientC.req(`/api/statements/${derStmtId}/post`, {
      method: 'POST',
      body: { acknowledgeChainVerified: true },
    });
    assert.strictEqual(derPostWithAck.status, 200);
    assert.strictEqual(derPostWithAck.body.data.rowsPosted, 2);

    const derAudit = await pool.query(
      `SELECT details FROM statement_import_audit WHERE statement_file_id = $1 AND action = 'post' ORDER BY created_at DESC LIMIT 1;`,
      [derStmtId]
    );
    assert.strictEqual(derAudit.rows[0].details.reconciliationStatus, 'chain_verified');
    assert.strictEqual(derAudit.rows[0].details.acknowledgedChainVerified, true);

    await clientC.req(`/api/statements/${derStmtId}/undo`, { method: 'POST', body: { confirm: true } });
    console.log('  ✔ Broken March CSV (mismatch) & no-balance (not_verifiable) blocked 409; chain_verified gated by acknowledgement tick.');

    // -----------------------------------------------------------------------
    // TEST (Rule 2): Skipped review row -> post remaining -> unskip & resolve -> post rest -> undo
    // -----------------------------------------------------------------------
    console.log('▶ [RULE 2] Skip 1 review row -> post (partially_confirmed) -> unskip & post remaining -> undo...');
    const skipCsv = [
      'Opening Balance: 10000.00',
      'Txn Date,Narration,Chq./Ref.No.,Withdrawal Amt.,Deposit Amt.,Closing Balance',
      '05/06/2026,UPI/DR/2001/SWIGGY/swiggy@ybl/Lunch,S1,300.00,,9700.00',
      '06/06/2026,UPI/DR/2002/UNKNOWN SHOP XYZ/xyz@ybl,S2,450.00,,9250.00',
      'Closing Balance: 9250.00',
    ].join('\n');
    const { stmtId: skipStmtId } = await uploadAndExtractFile(clientC, {
      bankAccountId: acctC.id,
      filenameOverride: 'skip_partial.csv',
      bufferOverride: Buffer.from(skipCsv, 'utf8'),
    });
    const skipPrev = (await clientC.req(`/api/statements/${skipStmtId}/classify`, { method: 'POST', body: {} })).body.preview;
    const unknownRow = skipPrev.rows.find((r) => r.needsReview);
    assert.ok(unknownRow);

    await clientC.req(`/api/statements/${skipStmtId}/rows/${unknownRow.id}`, {
      method: 'PATCH',
      body: { isSkipped: true },
    });
    const partialPost = await clientC.req(`/api/statements/${skipStmtId}/post`, { method: 'POST', body: {} });
    assert.strictEqual(partialPost.status, 200);
    assert.strictEqual(partialPost.body.data.rowsPosted, 1);
    assert.strictEqual(partialPost.body.data.rowsSkippedReview, 1);
    assert.strictEqual(partialPost.body.data.status, 'partially_confirmed');

    // Unskip and resolve remaining row -> post remaining 1 row -> confirmed
    await clientC.req(`/api/statements/${skipStmtId}/rows/${unknownRow.id}`, {
      method: 'PATCH',
      body: { isSkipped: false, suggestedType: 'additional_expense', suggestedCategory: 'Shopping' },
    });
    const finalPost = await clientC.req(`/api/statements/${skipStmtId}/post`, { method: 'POST', body: {} });
    assert.strictEqual(finalPost.status, 200);
    assert.strictEqual(finalPost.body.data.rowsPosted, 1);
    assert.strictEqual(finalPost.body.data.totalConfirmedForStatement, 2);
    assert.strictEqual(finalPost.body.data.status, 'confirmed');
    console.log('  ✔ Skipped row partial posting + later unskip & post remaining verified.');

    // -----------------------------------------------------------------------
    // TEST (i): Cross-user isolation, feature flag OFF (403), missing CSRF (403)
    // -----------------------------------------------------------------------
    console.log('▶ [TEST i] Cross-user 404, ENABLE_STATEMENT_LEDGER_POSTING=false (403), missing CSRF (403)...');
    assert.strictEqual((await clientB.req(`/api/statements/${csvStmtId}/post-preview`)).status, 404);
    assert.strictEqual((await clientB.req(`/api/statements/${csvStmtId}/post`, { method: 'POST', body: {} })).status, 404);
    assert.strictEqual((await clientB.req(`/api/statements/${csvStmtId}/undo-preview`)).status, 404);
    assert.strictEqual((await clientB.req(`/api/statements/${csvStmtId}/undo`, { method: 'POST', body: { confirm: true } })).status, 404);

    // Missing CSRF rejected 403
    const noCsrfRes = await clientA.req(`/api/statements/${csvStmtId}/post`, { method: 'POST', body: {}, skipCsrf: true });
    assert.strictEqual(noCsrfRes.status, 403);

    // Feature flag OFF -> 403 LEDGER_POSTING_DISABLED
    process.env.ENABLE_STATEMENT_LEDGER_POSTING = 'false';
    const flagOffPost = await clientA.req(`/api/statements/${csvStmtId}/post`, { method: 'POST', body: {} });
    assert.strictEqual(flagOffPost.status, 403);
    assert.strictEqual(flagOffPost.body.error, 'LEDGER_POSTING_DISABLED');
    const flagOffUndo = await clientA.req(`/api/statements/${csvStmtId}/undo`, { method: 'POST', body: { confirm: true } });
    assert.strictEqual(flagOffUndo.status, 403);
    process.env.ENABLE_STATEMENT_LEDGER_POSTING = 'true';
    console.log('  ✔ Cross-user 404, CSRF 403, and feature flag OFF 403 verified.');

    // -----------------------------------------------------------------------
    // TEST (j): Atomic rollback on mid-transaction failure
    // -----------------------------------------------------------------------
    console.log('▶ [TEST j] Atomic rollback on mid-transaction failure...');
    const rollbackCsv = [
      'Opening Balance: 10000.00',
      'Txn Date,Narration,Chq./Ref.No.,Withdrawal Amt.,Deposit Amt.,Closing Balance',
      '01/07/2026,UPI/DR/3001/SWIGGY/swiggy@ybl,RB1,250.00,,9750.00',
      '02/07/2026,UPI/DR/3002/ZOMATO/zomato@ybl,RB2,350.00,,9400.00',
      'Closing Balance: 9400.00',
    ].join('\n');
    const { stmtId: rbStmtId } = await uploadAndExtractFile(clientC, {
      bankAccountId: acctC.id,
      filenameOverride: 'rollback_test.csv',
      bufferOverride: Buffer.from(rollbackCsv, 'utf8'),
    });
    await clientC.req(`/api/statements/${rbStmtId}/classify`, { method: 'POST', body: {} });

    await assert.rejects(
      () => postStatementToLedgerForUser(userC.id, rbStmtId, { injectFailureAtRowIndex: 1 }),
      (err) => err.code === 'POST_TRANSACTION_FAILED'
    );
    const rbSeg = await pool.query('SELECT COUNT(*)::int AS c FROM segregation WHERE source_statement_id = $1;', [rbStmtId]);
    const rbWit = await pool.query('SELECT COUNT(*)::int AS c FROM statement_transaction_witnesses WHERE statement_file_id = $1;', [rbStmtId]);
    const rbJob = await pool.query("SELECT COUNT(*)::int AS c FROM import_jobs WHERE statement_file_id = $1 AND job_kind = 'ledger_post';", [rbStmtId]);
    const rbAudit = await pool.query('SELECT COUNT(*)::int AS c FROM statement_import_audit WHERE statement_file_id = $1;', [rbStmtId]);
    assert.strictEqual(rbSeg.rows[0].c, 0);
    assert.strictEqual(rbWit.rows[0].c, 0);
    assert.strictEqual(rbJob.rows[0].c, 0);
    assert.strictEqual(rbAudit.rows[0].c, 0);
    console.log('  ✔ Mid-transaction failure rolled back cleanly (0 rows written across all tables).');

    // -----------------------------------------------------------------------
    // TEST (Q3d): Zero-refund regression across aiIntelligence & /api/dashboard/summary
    // -----------------------------------------------------------------------
    console.log('▶ [Q3d] Zero-refund regression check (totals identical before & after refund CTE)...');
    const clientD = new SessionClient(baseUrl);
    const regUser = (await clientD.register(`p4b_q3d_${ts}@stsfintech.test`, 'StrongPass123!', 'Q3d Reg')).body.user;
    createdUserIds.push(regUser.id);
    const entries = [
      { type: 'fixed_income', name: 'Salary', date: '2026-08-01', category: 'Payroll & Salaries', amount: 80000 },
      { type: 'additional_income', name: 'Freelance', date: '2026-08-10', category: 'Consulting', amount: 15000 },
      { type: 'fixed_expense', name: 'Rent', date: '2026-08-02', category: 'House Rent', amount: 22000 },
      { type: 'additional_expense', name: 'Swiggy', date: '2026-08-11', category: 'Food & Dining', amount: 1450.50 },
      { type: 'bill', name: 'BESCOM', date: '2026-08-12', category: 'Utilities & Bills', amount: 1850.25 },
      { type: 'self_transfer', name: 'Own Transfer', date: '2026-08-15', category: 'General', amount: 20000 },
    ];
    for (const e of entries) {
      const r = await clientD.req('/api/segregation', { method: 'POST', body: e });
      assert.strictEqual(r.status, 201);
    }
    const dashSummary = (await clientD.req('/api/dashboard/summary')).body.data;
    const aiSavings = await aiService.getSavingsSummary(regUser.id, '2026-08-01', '2026-08-31');
    const aiCats = (await aiService.getSpendingByCategory(regUser.id, '2026-08-01', '2026-08-31')).categories || [];
    const aiHistory = await aiService.getMonthlyHistory(regUser.id, 12);
    const aiDaily = (await aiService.getDailySpending(regUser.id, '2026-08-01', '2026-08-31')).dailyBreakdown || [];
    const aiYearly = await aiService.getYearlyComparison(regUser.id, 2026);

    assertClose2(dashSummary.totalIncome, 95000.00, 'Q3d dashboard totalIncome');
    assertClose2(dashSummary.totalExpense, 25300.75, 'Q3d dashboard totalExpense');
    assertClose2(aiSavings.totalIncome, 95000.00, 'Q3d AI totalIncome');
    assertClose2(aiSavings.totalExpenses, 25300.75, 'Q3d AI totalExpenses');
    assertClose2(aiCats.reduce((s, c) => s + c.amount, 0), 25300.75, 'Q3d AI category sum');
    const augHist = aiHistory.find((m) => m.month === '2026-08');
    assert.ok(augHist, 'Q3d AI monthly history should include 2026-08');
    assertClose2(augHist.expense, 25300.75, 'Q3d AI monthly history');
    assertClose2(aiDaily.reduce((s, d) => s + d.expense, 0), 25300.75, 'Q3d AI daily spending sum');
    assertClose2(aiYearly.summary.totalExpenses, 25300.75, 'Q3d AI yearly totalExpense');
    console.log('  ✔ Zero-refund regression: dashboard summary & all AI service methods match identically.');

    // -----------------------------------------------------------------------
    // TEST (k): Phase 4B Delete Guard (409), Undo->Delete with Edited & Refund Rows, Unposted Delete
    // -----------------------------------------------------------------------
    console.log('▶ [TEST k] Delete guard (409), Undo->Delete (with edited + refund rows), unposted delete...');
    // 1. Delete unposted statement (rbStmtId) succeeds cleanly
    const delUnpostedRes = await clientC.req(`/api/statements/${rbStmtId}`, { method: 'DELETE' });
    assert.strictEqual(delUnpostedRes.status, 200, 'Deleting an unposted extracted statement must succeed');
    const rbStmtAfter = await pool.query('SELECT COUNT(*)::int AS c FROM statement_files WHERE id = $1;', [rbStmtId]);
    assert.strictEqual(rbStmtAfter.rows[0].c, 0);

    // 2. Post a statement with internal refund_of_segregation_id AND edit a posted row + link an external refund
    const delGuardCsv = [
      'Opening Balance: 10000.00',
      'Txn Date,Narration,Chq./Ref.No.,Withdrawal Amt.,Deposit Amt.,Closing Balance',
      '05/08/2026,UPI/DR/5001/AMAZON/amazon@ybl/Order,DG1,1200.00,,8800.00',
      '07/08/2026,UPI/CR/5002/AMAZON/amazon@ybl/REFUND ORDER,DG2,,600.00,9400.00',
      '09/08/2026,UPI/DR/5003/SWIGGY/swiggy@ybl/Lunch,DG3,300.00,,9100.00',
      'Closing Balance: 9100.00',
    ].join('\n');
    const { stmtId: dgStmtId } = await uploadAndExtractFile(clientC, {
      bankAccountId: acctC.id,
      filenameOverride: 'delete_guard_with_refund_and_edit.csv',
      bufferOverride: Buffer.from(delGuardCsv, 'utf8'),
    });
    const dgClass = (await clientC.req(`/api/statements/${dgStmtId}/classify`, { method: 'POST', body: {} })).body.preview;
    const dgRefundEr = dgClass.rows.find((r) => r.suggestedType === 'refund');
    assert.ok(dgRefundEr, 'Internal refund row should be matched');
    assert.ok(dgRefundEr.refundOfExtractedRowId, 'Internal refund should link to purchase extracted row');
    if (dgRefundEr.needsReview) {
      await clientC.req(`/api/statements/${dgStmtId}/rows/${dgRefundEr.id}`, {
        method: 'PATCH',
        body: { confirmRow: true },
      });
    }
    const dgPostRes = await clientC.req(`/api/statements/${dgStmtId}/post`, { method: 'POST', body: {} });
    assert.strictEqual(dgPostRes.status, 200);
    assert.strictEqual(dgPostRes.body.data.rowsPosted, 3);

    // Edit one posted row after posting (is_user_edited = TRUE) and verify internal refund_of_segregation_id is set
    const dgSegRes = await pool.query(
      `SELECT id, refund_of_segregation_id FROM segregation WHERE user_id = $1 AND source_statement_id = $2 ORDER BY date ASC, id ASC;`,
      [userC.id, dgStmtId]
    );
    assert.strictEqual(dgSegRes.rows.length, 3);
    const dgPurchaseSegId = dgSegRes.rows[0].id;
    assert.strictEqual(dgSegRes.rows[1].refund_of_segregation_id, dgPurchaseSegId);

    const dgEditRes = await clientC.req(`/api/segregation/${dgSegRes.rows[2].id}`, {
      method: 'PUT',
      body: { name: 'Swiggy Edited After Post', amount: 300, type: 'additional_expense', category: 'Food & Dining', date: '2026-08-09' },
    });
    assert.strictEqual(dgEditRes.status, 200);

    // Capture encrypted file path to verify 409 leaves DB & storage untouched
    const dgMetaRes = await pool.query('SELECT storage_rel_path FROM statement_files WHERE id = $1;', [dgStmtId]);
    const dgEncPath = path.join(TEST_STORAGE_ROOT, dgMetaRes.rows[0].storage_rel_path);
    assert.ok(fs.existsSync(dgEncPath), 'Encrypted file must exist before delete');

    // Attempt DELETE while posted -> MUST return 409 STATEMENT_HAS_POSTED_ROWS with exact message & zero changes
    const blockedDelRes = await clientC.req(`/api/statements/${dgStmtId}`, { method: 'DELETE' });
    assert.strictEqual(blockedDelRes.status, 409);
    assert.strictEqual(blockedDelRes.body.error, 'STATEMENT_HAS_POSTED_ROWS');
    assert.strictEqual(
      blockedDelRes.body.message,
      'This statement was posted to your ledger. Undo the import first, then delete it.'
    );
    assert.strictEqual(blockedDelRes.body.details?.postedRowsCount, 3);
    assert.strictEqual(blockedDelRes.body.details?.canUndo, true);
    assert.ok(fs.existsSync(dgEncPath), 'Encrypted file must remain intact after 409 delete guard');

    const intactCheck = await pool.query(
      `SELECT
         (SELECT COUNT(*)::int FROM statement_files WHERE id = $1) AS stmt_count,
         (SELECT COUNT(*)::int FROM extracted_rows WHERE statement_file_id = $1) AS er_count,
         (SELECT COUNT(*)::int FROM segregation WHERE source_statement_id = $1) AS seg_count;`,
      [dgStmtId]
    );
    assert.deepStrictEqual(intactCheck.rows[0], { stmt_count: 1, er_count: 3, seg_count: 3 });

    // Undo import (handles edited row & internal refund_of_segregation_id) -> then DELETE succeeds cleanly
    const dgUndoPrev = await clientC.req(`/api/statements/${dgStmtId}/undo-preview`);
    assert.strictEqual(dgUndoPrev.status, 200);
    assert.strictEqual(dgUndoPrev.body.data.canUndo, true);
    assert.strictEqual(dgUndoPrev.body.data.rowsToRemove, 3);
    assert.strictEqual(dgUndoPrev.body.data.editedAfterPostingCount, 1);

    const dgUndoRes = await clientC.req(`/api/statements/${dgStmtId}/undo`, {
      method: 'POST',
      body: { confirm: true },
    });
    assert.strictEqual(dgUndoRes.status, 200);
    assert.strictEqual(dgUndoRes.body.data.rowsRemoved, 3);

    const dgDeleteRes = await clientC.req(`/api/statements/${dgStmtId}`, { method: 'DELETE' });
    assert.strictEqual(dgDeleteRes.status, 200);
    assert.ok(!fs.existsSync(dgEncPath), 'Encrypted file must be removed after Undo -> Delete');

    const postDelCheck = await pool.query(
      `SELECT
         (SELECT COUNT(*)::int FROM statement_files WHERE id = $1) AS stmt_count,
         (SELECT COUNT(*)::int FROM extracted_rows WHERE statement_file_id = $1) AS er_count,
         (SELECT COUNT(*)::int FROM statement_pages WHERE statement_file_id = $1) AS pages_count,
         (SELECT COUNT(*)::int FROM statement_transaction_witnesses WHERE statement_file_id = $1) AS wit_count,
         (SELECT COUNT(*)::int FROM segregation WHERE source_statement_id = $1) AS seg_count,
         (SELECT COUNT(*)::int FROM pg_trigger
          WHERE tgrelid IN ('segregation'::regclass, 'extracted_rows'::regclass)
            AND tgname LIKE 'trg_verify%' AND tgenabled = 'O') AS active_triggers;`,
      [dgStmtId]
    );
    assert.deepStrictEqual(postDelCheck.rows[0], {
      stmt_count: 0,
      er_count: 0,
      pages_count: 0,
      wit_count: 0,
      seg_count: 0,
      active_triggers: 2,
    });
    console.log('  ✔ 409 delete guard, Undo->Delete (with edited + refund rows), unposted delete & integrity triggers verified.');

    console.log('\n========================================================================');
    console.log('🎉 ALL PHASE 4B LEDGER POSTING, REFUND NETTING & UNDO TESTS PASSED!');
    console.log('========================================================================\n');
  } finally {
    if (createdUserIds.length > 0) {
      await pool.query('DELETE FROM statement_import_audit WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM statement_transaction_witnesses WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM segregation WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM credit_card_statement_flags WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM category_rules WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM extracted_rows WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM recurring_series WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM bank_layouts WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM statement_files WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM import_jobs WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM bank_accounts WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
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
  console.error('\n❌ PHASE 4B POSTING TEST FAILED:', err);
  process.exitCode = 1;
});
