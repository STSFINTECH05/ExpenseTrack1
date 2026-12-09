#!/usr/bin/env node
/**
 * STS FINTECH PRIVATE LIMITED
 * Phase 3A End-to-End Verification Suite:
 * Local Deterministic Statement Extraction (CSV, XLS, XLSX, Digital PDF)
 * + Single-Place BigInt Paise Accuracy Gate + Read-Only Preview
 *
 * Strictly uses synthetic in-memory files, an isolated Node server connected to
 * sts_fintech_test, and an ephemeral loopback Python uvicorn microservice.
 */

const assert = require('assert');
const { execFileSync, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const TEST_STORAGE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sts_stmt_p3a_test_'));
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
const { clearAllInMemoryPdfPasswords } = require('../services/statementPasswordCache.service');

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
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  child.kill('SIGKILL');
  throw new Error(`Timed out waiting for Python uvicorn on ${baseUrl}: ${stderrBuf}`);
}

function generatePythonSyntheticFixtures() {
  const pyScript = `
import base64, io, json
import openpyxl
import pikepdf

def make_xlsx(rows):
    wb = openpyxl.Workbook()
    ws = wb.active
    for r in rows:
        ws.append(r)
    buf = io.BytesIO()
    wb.save(buf)
    return base64.b64encode(buf.getvalue()).decode('ascii')

def make_pdf(pages_lines, password=None):
    pdf = pikepdf.Pdf.new()
    font_dict = pikepdf.Dictionary(
        Type=pikepdf.Name('/Font'),
        Subtype=pikepdf.Name('/Type1'),
        BaseFont=pikepdf.Name('/Courier'),
    )
    for lines in pages_lines:
        ops = ['BT', '/F1 8 Tf', '36 760 Td', '14 TL']
        for idx, line in enumerate(lines):
            esc = line.replace('\\\\', '\\\\\\\\').replace('(', '\\\\(').replace(')', '\\\\)')
            ops.append(f'({esc}) Tj' if idx == 0 else f'T* ({esc}) Tj')
        ops.append('ET')
        page_dict = pikepdf.Dictionary(
            Type=pikepdf.Name('/Page'),
            MediaBox=pikepdf.Array([0, 0, 612, 792]),
            Resources=pikepdf.Dictionary(Font=pikepdf.Dictionary(F1=font_dict)),
            Contents=pdf.make_stream('\\n'.join(ops).encode('latin-1')),
        )
        pdf.pages.append(pikepdf.Page(page_dict))
    buf = io.BytesIO()
    if password:
        pdf.save(buf, encryption=pikepdf.Encryption(user=password, owner=password + '_own', R=6))
    else:
        pdf.save(buf)
    return base64.b64encode(buf.getvalue()).decode('ascii')

xlsx_valid = make_xlsx([
    ['Bank Statement', 'Period: 01/10/2026 to 31/10/2026', None, None, None],
    ['Opening Balance: 50000.00', None, None, None, None],
    ['Txn Date', 'Particulars', 'Debit', 'Credit', 'Closing Balance'],
    ['02/10/2026', 'Salary Credit Oct', None, '15000.00', '65000.00'],
    ['10/10/2026', 'Grocery Store', '4500.00', None, '60500.00'],
    ['18/10/2026', 'Cloud Hosting', '2000.00', None, '58500.00'],
    ['Closing Balance: 58500.00', None, None, None, None],
])

xlsx_precision = make_xlsx([
    ['Txn Date', 'Description', 'Debit', 'Credit', 'Balance'],
    ['03/10/2026', 'Precision Anomaly', '100.125', None, '9899.875'],
    ['04/10/2026', 'Valid Coffee', '500.00', None, '9399.88'],
])

pdf_locked = make_pdf([
    [
        'Statement Period: 01/09/2026 to 30/09/2026',
        'Opening Balance: 20,000.00',
        'Date        Narration                 Debit        Credit       Balance',
        '05/09/2026  Freelance Payment         0.00         12,000.00    32,000.00',
    ],
    [
        'Date        Narration                 Debit        Credit       Balance',
        '15/09/2026  Utility Bill              2,500.00     0.00         29,500.00',
        'Closing Balance: 29,500.00',
    ],
], password='LockedPdf#3A')

pdf_mismatch = make_pdf([[
    'Statement Period: 01/08/2026 to 31/08/2026',
    'Opening Balance: 10,000.00',
    'Date        Narration                 Debit        Credit       Balance',
    '05/08/2026  ATM Withdrawal            1,000.00     0.00         9,000.00',
    '12/08/2026  Bonus Credit              0.00         3,000.00     12,000.00',
    'Closing Balance: 12,500.00',
]])

pdf_scanned = make_pdf([['']])

print(json.dumps({
    'xlsx_valid': xlsx_valid,
    'xlsx_precision': xlsx_precision,
    'pdf_locked': pdf_locked,
    'pdf_mismatch': pdf_mismatch,
    'pdf_scanned': pdf_scanned,
}))
`;

  const rawOut = execFileSync(PYTHON_BIN, ['-c', pyScript], { encoding: 'utf8' });
  const parsed = JSON.parse(rawOut);
  return {
    xlsxValid: Buffer.from(parsed.xlsx_valid, 'base64'),
    xlsxPrecision: Buffer.from(parsed.xlsx_precision, 'base64'),
    pdfLocked: Buffer.from(parsed.pdf_locked, 'base64'),
    pdfMismatch: Buffer.from(parsed.pdf_mismatch, 'base64'),
    pdfScanned: Buffer.from(parsed.pdf_scanned, 'base64'),
  };
}

function makeSyntheticPng(marker = 'STS_P3A_PNG') {
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(1, 0);
  ihdrData.writeUInt32BE(1, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const textPayload = Buffer.from(marker, 'ascii');
  const textLen = Buffer.alloc(4);
  textLen.writeUInt32BE(textPayload.length, 0);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ihdrLen,
    Buffer.from('IHDR'),
    ihdrData,
    Buffer.alloc(4),
    textLen,
    Buffer.from('tEXt'),
    textPayload,
    Buffer.alloc(4),
    Buffer.from([0x00, 0x00, 0x00, 0x00]),
    Buffer.from('IEND'),
    Buffer.alloc(4),
  ]);
}

class SessionClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.cookie = '';
    this.csrfToken = '';
  }

  async refreshCsrf() {
    const res = await fetch(`${this.baseUrl}/api/auth/csrf`, {
      headers: this.cookie ? { Cookie: this.cookie } : {},
    });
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

async function uploadSingleFile(client, { bankAccountId, filename, buffer, mimeType, password = null }) {
  const fd = new FormData();
  if (bankAccountId) fd.append('bankAccountId', bankAccountId);
  if (password) fd.append('password', password);
  fd.append('files', new Blob([buffer], { type: mimeType }), filename);
  return client.req('/api/statements/upload', { method: 'POST', body: fd });
}

async function runTests() {
  console.log('========================================================================');
  console.log('🛡️  STS FINTECH - PHASE 3A EXTRACTION & ACCURACY GATE VERIFICATION');
  console.log('========================================================================\n');

  const pyPort = await findFreePort();
  process.env.STS_AI_MICROSERVICE_URL = `http://127.0.0.1:${pyPort}`;
  const pyService = await startEphemeralPythonService(pyPort);
  const { baseUrl, close } = await startIsolatedTestServer(app, pool);
  const createdUserIds = [];
  const reportRows = [];

  try {
    const fixtures = generatePythonSyntheticFixtures();
    const ts = Date.now();
    const clientA = new SessionClient(baseUrl);
    const clientB = new SessionClient(baseUrl);

    const regA = await clientA.register(`p3a_user_a_${ts}@stsfintech.test`, 'StrongPass123!', 'Phase3A User A');
    assert.strictEqual(regA.status, 201);
    const userAId = regA.body.user.id;
    createdUserIds.push(userAId);

    const regB = await clientB.register(`p3a_user_b_${ts}@stsfintech.test`, 'StrongPass123!', 'Phase3A User B');
    assert.strictEqual(regB.status, 201);
    createdUserIds.push(regB.body.user.id);

    const acctRes = await clientA.req('/api/bank-accounts', {
      method: 'POST',
      body: { bankName: 'HDFC Bank', accountLast4: '8899', accountType: 'savings' },
    });
    assert.strictEqual(acctRes.status, 201);
    const bankAccountId = acctRes.body.data.id;

    // -----------------------------------------------------------------------
    // 1. CSV: Indian numbers, newest-first, repeated headers, multi-line narration
    // -----------------------------------------------------------------------
    console.log('▶ [1/10] CSV (Indian format, newest-first, repeated headers, multi-line)...');
    const csvBuf = Buffer.from(
      [
        'Account Statement,Period: 01/11/2026 to 30/11/2026,,,',
        'Opening Balance: 1,00,000.00,,,,',
        'Txn Date,Particulars,Ref No,Amount,Dr/Cr,Closing Bal',
        '20/11/2026,Rent Transfer Nov,UTR003,"25,000.00",Dr,"1,23,500.00"',
        ',Apartment Lease Continuation,,,,',
        'Txn Date,Particulars,Ref No,Amount,Dr/Cr,Closing Bal',
        '10/11/2026,Grocery Mart,UTR002,"1,500.00",Dr,"1,48,500.00"',
        '01/11/2026,ACME Corp Salary,UTR001,"50,000.00",Cr,"1,50,000.00"',
        'Closing Balance: 1,23,500.00,,,,',
      ].join('\n'),
      'utf8'
    );
    const csvUp = await uploadSingleFile(clientA, {
      bankAccountId,
      filename: 'csv_indian_newest_first.csv',
      buffer: csvBuf,
      mimeType: 'text/csv',
    });
    assert.strictEqual(csvUp.status, 202);
    const csvId = csvUp.body.statements[0].id;
    const csvExt = await clientA.req(`/api/statements/${csvId}/extract`, { method: 'POST', body: {} });
    assert.strictEqual(csvExt.status, 200);
    const csvPreview = csvExt.body.preview;
    assert.strictEqual(csvPreview.statement.detectedOrder, 'newest_first');
    assert.strictEqual(csvPreview.statement.reconciliationStatus, 'verified');
    assert.strictEqual(csvPreview.statement.totalCredits, '50000.00');
    assert.strictEqual(csvPreview.statement.totalDebits, '26500.00');
    assert.strictEqual(csvPreview.rows.length, 3);
    assert.strictEqual(csvPreview.rows[0].txnDate, '2026-11-01');
    assert.strictEqual(csvPreview.rows[2].txnDate, '2026-11-20');
    assert.ok(csvPreview.rows[2].rawDescription.includes('Apartment Lease Continuation'));
    assert.strictEqual(csvPreview.rows[0].suggestedType, null);
    assert.strictEqual(csvPreview.rows[0].suggestedCategory, null);
    const checksCsv = csvPreview.statement.reconciliationDetails.checks;
    assert.strictEqual(checksCsv.row_validity.status, 'passed');
    assert.strictEqual(checksCsv.period_coverage.status, 'passed');
    assert.strictEqual(checksCsv.running_balance_continuity.status, 'passed');
    assert.strictEqual(checksCsv.opening_closing_reconciliation.status, 'passed');

    const verifiedLayouts = await pool.query(
      'SELECT is_verified FROM bank_layouts WHERE user_id = $1 AND id = $2;',
      [userAId, csvPreview.statement.layoutId]
    );
    assert.strictEqual(verifiedLayouts.rows.length, 1);
    assert.strictEqual(verifiedLayouts.rows[0].is_verified, true);
    reportRows.push({
      file: 'csv_indian_newest_first.csv',
      expectedRows: 3,
      capturedRows: csvPreview.rows.length,
      mismatches: 0,
      status: csvPreview.statement.reconciliationStatus,
    });
    console.log('  ✔ CSV extracted oldest-first, verified all 4 checks, saved verified layout.');

    // -----------------------------------------------------------------------
    // 2. XLSX Valid
    // -----------------------------------------------------------------------
    console.log('▶ [2/10] XLSX valid bank export...');
    const xlsxUp = await uploadSingleFile(clientA, {
      bankAccountId,
      filename: 'xlsx_valid.xlsx',
      buffer: fixtures.xlsxValid,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    assert.strictEqual(xlsxUp.status, 202);
    const xlsxId = xlsxUp.body.statements[0].id;
    const xlsxExt = await clientA.req(`/api/statements/${xlsxId}/extract`, { method: 'POST', body: {} });
    assert.strictEqual(xlsxExt.status, 200);
    assert.strictEqual(xlsxExt.body.preview.statement.reconciliationStatus, 'verified');
    assert.strictEqual(xlsxExt.body.preview.rows.length, 3);
    reportRows.push({
      file: 'xlsx_valid.xlsx',
      expectedRows: 3,
      capturedRows: xlsxExt.body.preview.rows.length,
      mismatches: 0,
      status: xlsxExt.body.preview.statement.reconciliationStatus,
    });
    console.log('  ✔ XLSX extracted 3 rows and verified reconciliation.');

    // -----------------------------------------------------------------------
    // 3. XLSX >2 decimal precision flag (never rounded silently)
    // -----------------------------------------------------------------------
    console.log('▶ [3/10] XLSX >2 decimal places flagged (not rounded)...');
    const xlsxPrecUp = await uploadSingleFile(clientA, {
      bankAccountId,
      filename: 'xlsx_precision_gt2.xlsx',
      buffer: fixtures.xlsxPrecision,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    assert.strictEqual(xlsxPrecUp.status, 202);
    const xlsxPrecId = xlsxPrecUp.body.statements[0].id;
    const xlsxPrecExt = await clientA.req(`/api/statements/${xlsxPrecId}/extract`, { method: 'POST', body: {} });
    assert.strictEqual(xlsxPrecExt.status, 200);
    const precPreview = xlsxPrecExt.body.preview;
    assert.strictEqual(precPreview.rows.length, 2);
    assert.strictEqual(precPreview.rows[0].precisionFlagged, true);
    assert.strictEqual(precPreview.rows[0].accuracyStatus, 'failed');
    assert.strictEqual(precPreview.rows[0].amount, null);
    assert.strictEqual(precPreview.rows[0].rawAmountText, '100.125');
    assert.ok(precPreview.rows[0].accuracyErrors.includes('PRECISION_GT_2_DECIMALS'));
    assert.strictEqual(precPreview.statement.reconciliationStatus, 'mismatch');
    assert.strictEqual(precPreview.statement.layoutId, null);
    reportRows.push({
      file: 'xlsx_precision_gt2.xlsx',
      expectedRows: 2,
      capturedRows: precPreview.rows.length,
      mismatches: precPreview.statement.rowCountFailed,
      status: precPreview.statement.reconciliationStatus,
    });
    console.log('  ✔ >2 decimal value 100.125 saved as failed/flagged without silent rounding.');

    // -----------------------------------------------------------------------
    // 4. HTML-table .xls & Tab-separated .xls + unsafe/corrupt .xls rejection
    // -----------------------------------------------------------------------
    console.log('▶ [4/10] Misnamed .xls (HTML table, TSV, unsafe HTML, corrupt text)...');
    const htmlXlsBuf = Buffer.from(
      `<html><body>
        <p>Statement Period: 01/07/2026 to 31/07/2026</p>
        <p>Opening Balance: 10000.00</p>
        <table>
          <tr><th>Date</th><th>Description</th><th>Debit</th><th>Credit</th><th>Balance</th></tr>
          <tr><td>05/07/2026</td><td>Client Retainer</td><td></td><td>20000.00</td><td>30000.00</td></tr>
          <tr><td>06/07/2026</td><td>Office Rent</td><td>8000.00</td><td></td><td>22000.00</td></tr>
        </table>
        <p>Closing Balance: 22000.00</p>
      </body></html>`,
      'utf8'
    );
    const htmlXlsUp = await uploadSingleFile(clientA, {
      bankAccountId,
      filename: 'xls_html_table.xls',
      buffer: htmlXlsBuf,
      mimeType: 'application/vnd.ms-excel',
    });
    assert.strictEqual(htmlXlsUp.status, 202);
    const htmlXlsExt = await clientA.req(`/api/statements/${htmlXlsUp.body.statements[0].id}/extract`, {
      method: 'POST',
      body: {},
    });
    assert.strictEqual(htmlXlsExt.status, 200);
    assert.strictEqual(htmlXlsExt.body.preview.statement.extractionMethod, 'xls_html');
    assert.strictEqual(htmlXlsExt.body.preview.statement.reconciliationStatus, 'verified');
    assert.strictEqual(htmlXlsExt.body.preview.rows.length, 2);
    reportRows.push({
      file: 'xls_html_table.xls',
      expectedRows: 2,
      capturedRows: htmlXlsExt.body.preview.rows.length,
      mismatches: 0,
      status: htmlXlsExt.body.preview.statement.reconciliationStatus,
    });

    const tsvXlsBuf = Buffer.from(
      [
        'Txn Date\tDescription\tDebit\tCredit',
        '01/06/2026\tSoftware Subscription\t1200.00\t0.00',
        '02/06/2026\tConsulting Payout\t0.00\t15000.00',
      ].join('\n'),
      'utf8'
    );
    const tsvXlsUp = await uploadSingleFile(clientA, {
      bankAccountId,
      filename: 'xls_tsv.xls',
      buffer: tsvXlsBuf,
      mimeType: 'application/vnd.ms-excel',
    });
    assert.strictEqual(tsvXlsUp.status, 202);
    const tsvXlsExt = await clientA.req(`/api/statements/${tsvXlsUp.body.statements[0].id}/extract`, {
      method: 'POST',
      body: {},
    });
    assert.strictEqual(tsvXlsExt.status, 200);
    const tsvPrev = tsvXlsExt.body.preview;
    assert.strictEqual(tsvPrev.statement.extractionMethod, 'xls_tsv');
    // Missing opening/closing/running/period -> MUST honestly say not_verifiable & tail not independently verified!
    assert.strictEqual(tsvPrev.statement.reconciliationStatus, 'not_verifiable');
    assert.strictEqual(tsvPrev.statement.openingSource, 'none');
    assert.strictEqual(tsvPrev.statement.closingSource, 'none');
    assert.strictEqual(tsvPrev.statement.tailIndependentlyVerified, false);
    assert.strictEqual(tsvPrev.statement.tailVerificationNote, 'tail not independently verified');
    assert.strictEqual(tsvPrev.statement.reconciliationDetails.checks.row_validity.status, 'passed');
    assert.strictEqual(tsvPrev.statement.reconciliationDetails.checks.period_coverage.status, 'not_verifiable');
    assert.strictEqual(tsvPrev.statement.reconciliationDetails.checks.running_balance_continuity.status, 'not_verifiable');
    assert.strictEqual(tsvPrev.statement.reconciliationDetails.checks.opening_closing_reconciliation.status, 'not_verifiable');
    reportRows.push({
      file: 'xls_tsv.xls',
      expectedRows: 2,
      capturedRows: tsvPrev.rows.length,
      mismatches: 0,
      status: tsvPrev.statement.reconciliationStatus,
    });

    // CSV with running balances ONLY (no printed opening/closing) -> chain_verified with tail note!
    const derivedOnlyCsv = Buffer.from(
      [
        'Txn Date,Narration,Debit,Credit,Balance',
        '01/06/2026,Salary Payout,,20000.00,30000.00',
        '02/06/2026,Grocery Store,500.00,,29500.00',
      ].join('\n'),
      'utf8'
    );
    const derUp = await uploadSingleFile(clientA, {
      bankAccountId,
      filenameOverride: undefined,
      filename: 'csv_derived_only.csv',
      buffer: derivedOnlyCsv,
      mimeType: 'text/csv',
    });
    assert.strictEqual(derUp.status, 202);
    const derExt = await clientA.req(`/api/statements/${derUp.body.statements[0].id}/extract`, {
      method: 'POST',
      body: {},
    });
    assert.strictEqual(derExt.status, 200);
    const derPrev = derExt.body.preview;
    assert.strictEqual(derPrev.statement.reconciliationStatus, 'chain_verified');
    assert.strictEqual(derPrev.statement.openingSource, 'derived');
    assert.strictEqual(derPrev.statement.closingSource, 'derived');
    assert.strictEqual(derPrev.statement.tailIndependentlyVerified, false);
    assert.strictEqual(derPrev.statement.tailVerificationNote, 'tail not independently verified');
    assert.strictEqual(
      derPrev.statement.openingVerificationNote,
      'first row amount not independently confirmed'
    );
    assert.strictEqual(derPrev.statement.reconciliationDetails.checks.running_balance_continuity.status, 'passed');
    assert.strictEqual(derPrev.statement.reconciliationDetails.checks.opening_closing_reconciliation.status, 'not_verifiable');

    // CSV with derived opening + printed Clear Balance closing + continuous chain -> verified!
    const derivedOpenPrintedCloseCsv = Buffer.from(
      [
        'Txn Date,Narration,Debit,Credit,Balance',
        '01/06/2026,Salary Payout,,20000.00,30000.00',
        '02/06/2026,Grocery Store,500.00,,29500.00',
        'Clear Balance: 29500.00',
      ].join('\n'),
      'utf8'
    );
    const derOpenUp = await uploadSingleFile(clientA, {
      bankAccountId,
      filename: 'csv_derived_open_printed_close.csv',
      buffer: derivedOpenPrintedCloseCsv,
      mimeType: 'text/csv',
    });
    assert.strictEqual(derOpenUp.status, 202);
    const derOpenExt = await clientA.req(`/api/statements/${derOpenUp.body.statements[0].id}/extract`, {
      method: 'POST',
      body: {},
    });
    assert.strictEqual(derOpenExt.status, 200);
    const derOpenPrev = derOpenExt.body.preview;
    assert.strictEqual(derOpenPrev.statement.reconciliationStatus, 'verified');
    assert.strictEqual(derOpenPrev.statement.openingSource, 'derived');
    assert.strictEqual(derOpenPrev.statement.closingSource, 'printed');
    assert.strictEqual(derOpenPrev.statement.tailIndependentlyVerified, true);
    assert.strictEqual(
      derOpenPrev.statement.openingVerificationNote,
      'first row amount not independently confirmed'
    );

    // Unsafe HTML .xls & corrupt plain text .xls rejected clearly
    const unsafeXlsUp = await uploadSingleFile(clientA, {
      bankAccountId,
      filename: 'xls_unsafe.xls',
      buffer: Buffer.from('<html><script>alert(1)</script><table><tr><td>x</td></tr></table></html>', 'utf8'),
      mimeType: 'application/vnd.ms-excel',
    });
    assert.strictEqual(unsafeXlsUp.status, 400);
    assert.strictEqual(unsafeXlsUp.body.error, 'UNSAFE_HTML_XLS');

    const corruptXlsUp = await uploadSingleFile(clientA, {
      bankAccountId,
      filename: 'xls_corrupt.xls',
      buffer: Buffer.from('just some random text not excel', 'utf8'),
      mimeType: 'application/vnd.ms-excel',
    });
    assert.strictEqual(corruptXlsUp.status, 400);
    assert.strictEqual(corruptXlsUp.body.error, 'INVALID_FILE_SIGNATURE');
    console.log('  ✔ HTML/TSV .xls extracted with honest not_verifiable checks; unsafe/corrupt .xls blocked.');

    // -----------------------------------------------------------------------
    // 5. Locked Digital PDF (2 pages) + Restart Password Re-prompt
    // -----------------------------------------------------------------------
    console.log('▶ [5/10] Locked digital PDF (pikepdf + pdfplumber) & restart password cache clear...');
    const pdfPwd = 'LockedPdf#3A';
    const pdfUp = await uploadSingleFile(clientA, {
      bankAccountId,
      filename: 'pdf_digital_locked.pdf',
      buffer: fixtures.pdfLocked,
      mimeType: 'application/pdf',
      password: pdfPwd,
    });
    assert.strictEqual(pdfUp.status, 202);
    const lockedPdfId = pdfUp.body.statements[0].id;

    // Simulate server restart clearing in-memory passwords
    clearAllInMemoryPdfPasswords();

    const extractNoPwd = await clientA.req(`/api/statements/${lockedPdfId}/extract`, {
      method: 'POST',
      body: {},
    });
    assert.strictEqual(extractNoPwd.status, 422);
    assert.strictEqual(extractNoPwd.body.error, 'PASSWORD_REQUIRED');
    assert.strictEqual(extractNoPwd.body.details.requiresPassword, true);

    const extractWithPwd = await clientA.req(`/api/statements/${lockedPdfId}/extract`, {
      method: 'POST',
      body: { password: pdfPwd },
    });
    assert.strictEqual(extractWithPwd.status, 200);
    const pdfPrev = extractWithPwd.body.preview;
    assert.strictEqual(pdfPrev.statement.extractionMethod, 'pdf_text');
    assert.strictEqual(pdfPrev.statement.reconciliationStatus, 'verified');
    assert.strictEqual(pdfPrev.rows.length, 2);
    reportRows.push({
      file: 'pdf_digital_locked.pdf',
      expectedRows: 2,
      capturedRows: pdfPrev.rows.length,
      mismatches: 0,
      status: pdfPrev.statement.reconciliationStatus,
    });
    console.log('  ✔ Locked digital PDF required password after restart & extracted cleanly when re-entered.');

    // -----------------------------------------------------------------------
    // 6. Digital PDF with Opening/Closing Reconciliation Mismatch
    // -----------------------------------------------------------------------
    console.log('▶ [6/10] Digital PDF with closing balance mismatch...');
    const pdfMisUp = await uploadSingleFile(clientA, {
      bankAccountId,
      filename: 'pdf_reconciliation_mismatch.pdf',
      buffer: fixtures.pdfMismatch,
      mimeType: 'application/pdf',
    });
    assert.strictEqual(pdfMisUp.status, 202);
    const pdfMisExt = await clientA.req(`/api/statements/${pdfMisUp.body.statements[0].id}/extract`, {
      method: 'POST',
      body: {},
    });
    assert.strictEqual(pdfMisExt.status, 200);
    const misPrev = pdfMisExt.body.preview;
    assert.strictEqual(misPrev.statement.reconciliationStatus, 'mismatch');
    assert.strictEqual(misPrev.statement.reconciliationDelta, '500.00');
    assert.strictEqual(misPrev.statement.reconciliationDetails.checks.opening_closing_reconciliation.status, 'failed');
    assert.strictEqual(misPrev.statement.layoutId, null);
    reportRows.push({
      file: 'pdf_reconciliation_mismatch.pdf',
      expectedRows: 2,
      capturedRows: misPrev.rows.length,
      mismatches: 1,
      status: misPrev.statement.reconciliationStatus,
    });
    console.log('  ✔ Closing balance mismatch (+500.00 delta) caught cleanly.');

    // -----------------------------------------------------------------------
    // 7. Scanned PDF & Photo -> "AI extraction not available yet"
    // -----------------------------------------------------------------------
    console.log('▶ [7/10] Scanned PDF & photo handled as AI extraction not available...');
    const scannedUp = await uploadSingleFile(clientA, {
      bankAccountId,
      filename: 'pdf_scanned.pdf',
      buffer: fixtures.pdfScanned,
      mimeType: 'application/pdf',
    });
    assert.strictEqual(scannedUp.status, 202);
    const scannedExt = await clientA.req(`/api/statements/${scannedUp.body.statements[0].id}/extract`, {
      method: 'POST',
      body: {},
    });
    assert.strictEqual(scannedExt.status, 200);
    assert.strictEqual(scannedExt.body.aiExtractionRequired, true);
    assert.strictEqual(scannedExt.body.message, 'AI extraction not available yet');
    assert.strictEqual(scannedExt.body.statement.status, 'ai_extraction_not_available');

    const pngUp = await uploadSingleFile(clientA, {
      bankAccountId,
      filename: 'photo_stmt.png',
      buffer: makeSyntheticPng('P3A_SCAN'),
      mimeType: 'image/png',
    });
    assert.strictEqual(pngUp.status, 202);
    const pngExt = await clientA.req(`/api/statements/${pngUp.body.statements[0].id}/extract`, {
      method: 'POST',
      body: {},
    });
    assert.strictEqual(pngExt.status, 200);
    assert.strictEqual(pngExt.body.aiExtractionRequired, true);
    assert.strictEqual(pngExt.body.message, 'AI extraction not available yet');
    assert.strictEqual(pngExt.body.statement.status, 'ai_extraction_not_available');
    reportRows.push({
      file: 'pdf_scanned.pdf',
      expectedRows: 0,
      capturedRows: 0,
      mismatches: 0,
      status: 'ai_extraction_not_available',
    });
    reportRows.push({
      file: 'photo_stmt.png',
      expectedRows: 0,
      capturedRows: 0,
      mismatches: 0,
      status: 'ai_extraction_not_available',
    });
    console.log('  ✔ Scanned PDF & PNG marked ai_extraction_not_available cleanly.');

    // -----------------------------------------------------------------------
    // 8. Overlap + Manual Match Flagging (never skipped/merged/deleted) + Zero Segregation Writes
    // -----------------------------------------------------------------------
    console.log('▶ [8/10] Overlap & manual-match duplicate flagging + zero segregation writes...');
    const manualSeg = await clientA.req('/api/segregation', {
      method: 'POST',
      body: {
        name: 'Manual Coffee Entry',
        description: 'Cafe Coffee Day',
        date: '2026-11-22',
        category: 'General',
        amount: 350.00,
        type: 'additional_expense',
      },
    });
    assert.strictEqual(manualSeg.status, 201);
    const manualSegId = manualSeg.body.data.id;

    const overlapCsv = Buffer.from(
      [
        'Txn Date,Particulars,Ref No,Amount,Dr/Cr,Closing Bal',
        // Exact overlap with csv_indian_newest_first.csv row 0:
        '01/11/2026,ACME Corp Salary,UTR001,"50,000.00",Cr,"1,50,000.00"',
        // Matches manual segregation row within +-1 day and exact amount:
        '21/11/2026,Cafe Coffee Day POS,UTR004,350.00,Dr,"1,49,650.00"',
        // Brand new row:
        '25/11/2026,Internet Fiber Bill,UTR005,999.00,Dr,"1,48,651.00"',
      ].join('\n'),
      'utf8'
    );
    const overlapUp = await uploadSingleFile(clientA, {
      bankAccountId,
      filename: 'csv_overlap_and_manual.csv',
      buffer: overlapCsv,
      mimeType: 'text/csv',
    });
    assert.strictEqual(overlapUp.status, 202);
    const overlapExt = await clientA.req(`/api/statements/${overlapUp.body.statements[0].id}/extract`, {
      method: 'POST',
      body: {},
    });
    assert.strictEqual(overlapExt.status, 200);
    const ovPrev = overlapExt.body.preview;
    assert.strictEqual(ovPrev.rows.length, 3);
    assert.strictEqual(ovPrev.rows[0].duplicateStatus, 'exact_statement_duplicate');
    assert.strictEqual(ovPrev.rows[0].isIncluded, false);
    assert.strictEqual(ovPrev.rows[1].duplicateStatus, 'potential_manual_duplicate');
    assert.strictEqual(ovPrev.rows[1].duplicateOfSegregationId, manualSegId);
    assert.strictEqual(ovPrev.rows[1].isIncluded, true, 'Manual match MUST stay included (flagged only)');
    assert.strictEqual(ovPrev.rows[2].duplicateStatus, 'unique');
    assert.strictEqual(ovPrev.rows[2].isIncluded, true);
    reportRows.push({
      file: 'csv_overlap_and_manual.csv',
      expectedRows: 3,
      capturedRows: ovPrev.rows.length,
      mismatches: 0,
      status: ovPrev.statement.reconciliationStatus,
    });

    // Confirm Phase 3A wrote ZERO statement transactions into segregation
    const segRowsRes = await pool.query('SELECT COUNT(*)::int AS total FROM segregation WHERE user_id = $1;', [userAId]);
    assert.strictEqual(segRowsRes.rows[0].total, 1, 'Phase 3A must NEVER write extracted rows to segregation');
    console.log('  ✔ Overlap flagged, manual match flagged & kept included, zero segregation writes.');

    // -----------------------------------------------------------------------
    // 9. Read-only GET /api/statements/:id/preview & Cross-User 404 Isolation
    // -----------------------------------------------------------------------
    console.log('▶ [9/10] Read-only preview endpoint & cross-user 404 isolation...');
    const getPrev = await clientA.req(`/api/statements/${csvId}/preview`);
    assert.strictEqual(getPrev.status, 200);
    assert.strictEqual(getPrev.body.data.ledgerPosted, false);
    assert.strictEqual(getPrev.body.data.classificationAvailable, false);
    assert.strictEqual(getPrev.body.data.monthSummaries.length, 1);
    assert.strictEqual(getPrev.body.data.monthSummaries[0].month, '2026-11');

    assert.strictEqual((await clientB.req(`/api/statements/${csvId}/preview`)).status, 404);
    assert.strictEqual((await clientB.req(`/api/statements/${csvId}/extract`, { method: 'POST', body: {} })).status, 404);
    console.log('  ✔ Preview endpoint & cross-tenant 404 boundaries verified.');

    // -----------------------------------------------------------------------
    // 10. Built-in bank_layouts verification check (seeded rows stay unverified)
    // -----------------------------------------------------------------------
    console.log('▶ [10/10] Built-in bank_layouts seeded rows remain is_verified = FALSE...');
    const seededCheck = await pool.query(
      'SELECT COUNT(*)::int AS c FROM bank_layouts WHERE user_id IS NULL AND is_verified = TRUE;'
    );
    assert.strictEqual(seededCheck.rows[0].c, 0);
    console.log('  ✔ Seeded global bank_layouts remain is_verified = FALSE.');

    console.log('\n------------------------------------------------------------------------');
    console.log('PER-FILE EXTRACTION REPORT (SYNTHETIC PHASE 3A FILES)');
    console.log('------------------------------------------------------------------------');
    for (const r of reportRows) {
      console.log(
        `  ${r.file.padEnd(32)} | expected=${String(r.expectedRows).padStart(2)} | captured=${String(
          r.capturedRows
        ).padStart(2)} | mismatches=${String(r.mismatches).padStart(2)} | status=${r.status}`
      );
    }
    console.log('========================================================================');
    console.log('🎉 ALL 10 PHASE 3A STATEMENT EXTRACTION TESTS PASSED 100%!');
    console.log('========================================================================\n');
  } finally {
    if (createdUserIds.length > 0) {
      await pool.query('DELETE FROM extracted_rows WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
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
  console.error('\n❌ PHASE 3A STATEMENT EXTRACTION TEST FAILED:', err);
  process.exitCode = 1;
});
