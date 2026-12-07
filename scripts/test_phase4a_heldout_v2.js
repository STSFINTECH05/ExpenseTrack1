#!/usr/bin/env node
/**
 * STS FINTECH PRIVATE LIMITED
 * Phase 4A Blind Held-Out Evaluation Suite v2 (>= 40 rows)
 *
 * Covers SBI, ICICI, Axis, and Kotak CSV bank statement styles with messy,
 * realistic Indian bank narrations (truncated UPI, bank-specific codes,
 * swapped counterparty word order, CARD AUTO DEBIT, EMI, Insurance, House Rent,
 * Food & Dining, Shopping, Cash Withdrawal, Utilities, Subscriptions, Unknowns).
 *
 * Written BEFORE rule updates and NEVER tuned to.
 * Logs exact accuracy + per-bank breakdown + every single mismatch, and
 * asserts only API contract, tenant safety, and zero-segregation-write invariants.
 */

const assert = require('assert');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const TEST_STORAGE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sts_stmt_p4a_heldout_v2_'));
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

function buildBlindHeldOutV2Dataset() {
  // 1) SBI Savings (last4: 1102) — Separate Debit/Credit columns (20 rows)
  const sbiRows = [
    // Salary across 4 months with varying NEFT text
    { date: '02/01/2025', desc: 'BY TRANSFER-NEFT*UTIB0000102*NEXORA SYSTEMS P LTD*SAL JAN25', ref: 'SBINR1250101', debit: '', credit: '112000.00', bal: '142000.00', bank: 'SBI', expectedType: 'fixed_income', expectedChannel: 'NEFT', expectedCategory: 'Payroll & Salaries' },
    { date: '03/02/2025', desc: 'BY TRANSFER-NEFT*SBIN0004411*NEXORA SYSTEMS PRIVATE LIMITED*FEB PAYROLL', ref: 'SBINR1250201', debit: '', credit: '112000.00', bal: '205000.00', bank: 'SBI', expectedType: 'fixed_income', expectedChannel: 'NEFT', expectedCategory: 'Payroll & Salaries' },
    { date: '01/03/2025', desc: 'BY TRANSFER-NEFT*UTIB0000102*NEXORA SYSTEMS PVT LTD*MARCH SAL', ref: 'SBINR1250301', debit: '', credit: '112000.00', bal: '268000.00', bank: 'SBI', expectedType: 'fixed_income', expectedChannel: 'NEFT', expectedCategory: 'Payroll & Salaries' },
    { date: '02/04/2025', desc: 'BY TRANSFER-NEFT*ICIC0000909*NEXORA SYSTEMS INDIA P LTD*APR25 SALARY', ref: 'SBINR1250401', debit: '', credit: '112000.00', bal: '332000.00', bank: 'SBI', expectedType: 'fixed_income', expectedChannel: 'NEFT', expectedCategory: 'Payroll & Salaries' },

    // House rent with swapped landlord token order across months
    { date: '05/01/2025', desc: 'TO TRANSFER-IMPS/501200011221/GUPTA RAMESH/HOUSE RENT JAN', ref: '501200011221', debit: '26000.00', credit: '', bal: '116000.00', bank: 'SBI', expectedType: 'fixed_expense', expectedChannel: 'IMPS', expectedCategory: 'House Rent' },
    { date: '05/02/2025', desc: 'TO TRANSFER-IMPS/501200022331/RAMESH GUPTA/FLAT RENT FEB', ref: '501200022331', debit: '26000.00', credit: '', bal: '179000.00', bank: 'SBI', expectedType: 'fixed_expense', expectedChannel: 'IMPS', expectedCategory: 'House Rent' },
    { date: '05/03/2025', desc: 'TO TRANSFER-IMPS/501200033441/GUPTA RAMESH/RENT MAR25', ref: '501200033441', debit: '26000.00', credit: '', bal: '242000.00', bank: 'SBI', expectedType: 'fixed_expense', expectedChannel: 'IMPS', expectedCategory: 'House Rent' },

    // LIC Housing / Home Loan EMI via NACH
    { date: '10/01/2025', desc: 'NACH DR-LIC HOUSING FINANCE-EMI 44910', ref: 'NACH449101', debit: '31500.00', credit: '', bal: '84500.00', bank: 'SBI', expectedType: 'fixed_expense', expectedChannel: 'NACH', expectedCategory: 'Loans & EMI' },
    { date: '10/02/2025', desc: 'NACH DR-LIC HOUSING FINANCE-EMI 44911', ref: 'NACH449102', debit: '31500.00', credit: '', bal: '147500.00', bank: 'SBI', expectedType: 'fixed_expense', expectedChannel: 'NACH', expectedCategory: 'Loans & EMI' },
    { date: '10/03/2025', desc: 'NACH DR-LIC HOUSING FINANCE-EMI 44912', ref: 'NACH449103', debit: '31500.00', credit: '', bal: '210500.00', bank: 'SBI', expectedType: 'fixed_expense', expectedChannel: 'NACH', expectedCategory: 'Loans & EMI' },

    // Messy SBI UPI & ATM & Interest & Charges & Card Auto Debit
    { date: '14/01/2025', desc: 'TO TRANSFER-UPI/DR/501488776611/ZOMATO MEDIA/zomat@icici/Food--', ref: '501488776611', debit: '645.00', credit: '', bal: '83855.00', bank: 'SBI', expectedType: 'additional_expense', expectedChannel: 'UPI', expectedCategory: 'Food & Dining' },
    { date: '19/01/2025', desc: 'ATM WDL-SBI ATM INDIRANAGAR BLR/99210', ref: 'ATM99210', debit: '5000.00', credit: '', bal: '78855.00', bank: 'SBI', expectedType: 'additional_expense', expectedChannel: 'ATM', expectedCategory: 'Cash Withdrawal' },
    { date: '24/01/2025', desc: 'TO TRANSFER-UPI/DR/501499881122/BIGBASKET/bb@okhdfcbank/Veg--', ref: '501499881122', debit: '1420.00', credit: '', bal: '77435.00', bank: 'SBI', expectedType: 'additional_expense', expectedChannel: 'UPI', expectedCategory: 'Food & Dining' },
    { date: '28/01/2025', desc: 'BY TRANSFER-UPI/CR/501411223344/KARTHIK R/karthik@oksbi/Movie--', ref: '501411223344', debit: '', credit: '900.00', bal: '78335.00', bank: 'SBI', expectedType: 'additional_income', expectedChannel: 'UPI', expectedCategory: 'General' },
    { date: '16/02/2025', desc: 'SBI CREDIT CARD AUTO DEBIT 5519', ref: 'CCAD5519', debit: '19450.00', credit: '', bal: '128050.00', bank: 'SBI', expectedType: 'additional_expense', expectedCategory: 'Credit Card Bill' },
    { date: '22/02/2025', desc: 'SMS ALERT CHARGES Q4 2024-25', ref: 'CHG9001', debit: '17.70', credit: '', bal: '128032.30', bank: 'SBI', expectedType: 'additional_expense', expectedChannel: 'CHARGES', expectedCategory: 'General' },
    { date: '15/03/2025', desc: 'TO TRANSFER-UPI/DR/507499112233/MYNTRA DESIGNS/myntra@axl/Shirt', ref: '507499112233', debit: '2299.00', credit: '', bal: '208201.00', bank: 'SBI', expectedType: 'additional_expense', expectedChannel: 'UPI', expectedCategory: 'Shopping' },
    { date: '25/03/2025', desc: 'CREDIT INTEREST---SB Q4 FY25', ref: 'INT0325', debit: '', credit: '1124.50', bal: '209325.50', bank: 'SBI', expectedType: 'additional_income', expectedChannel: 'INTEREST', expectedCategory: 'Investment & Yield' },
    { date: '08/04/2025', desc: 'TO TRANSFER-RTGS-ICIC0000101-OWN ACCOUNT TRF', ref: 'RTGS8812', debit: '35000.00', credit: '', bal: '297000.00', bank: 'SBI', expectedType: 'self_transfer', expectedChannel: 'RTGS' },
    { date: '18/04/2025', desc: 'TO TRANSFER-UPI/DR/510844332211/SRI LAKSHMI MEDICAL/q8812@ybl', ref: '510844332211', debit: '540.00', credit: '', bal: '296460.00', bank: 'SBI', expectedType: 'additional_expense', expectedChannel: 'UPI', expectedCategory: 'Uncategorised' },
  ];

  // 2) ICICI Savings (last4: 3398) — Separate Withdrawal/Deposit columns (14 rows)
  const iciciRows = [
    { date: '12/01/2025', desc: 'BIL/ONL/009182736401/MAHAVITARAN MSEDCL/ELEC', ref: 'BILM01', debit: '2210.00', credit: '', bal: '58000.00', bank: 'ICICI', expectedType: 'bill', expectedCategory: 'Utilities & Bills' },
    { date: '12/02/2025', desc: 'BIL/ONL/009182736402/MAHAVITARAN MSEDCL/ELEC', ref: 'BILM02', debit: '2790.00', credit: '', bal: '55210.00', bank: 'ICICI', expectedType: 'bill', expectedCategory: 'Utilities & Bills' },
    { date: '12/03/2025', desc: 'BIL/ONL/009182736403/MAHAVITARAN MSEDCL/ELEC', ref: 'BILM03', debit: '3410.00', credit: '', bal: '51800.00', bank: 'ICICI', expectedType: 'bill', expectedCategory: 'Utilities & Bills' },
    { date: '15/01/2025', desc: 'ACH/GROWW MF SIP/ORDER 71201', ref: 'SIP71201', debit: '15000.00', credit: '', bal: '43000.00', bank: 'ICICI', expectedType: 'investment', expectedChannel: 'NACH', expectedCategory: 'Investment & Yield' },
    { date: '15/02/2025', desc: 'ACH/GROWW MF SIP/ORDER 71202', ref: 'SIP71202', debit: '15000.00', credit: '', bal: '40210.00', bank: 'ICICI', expectedType: 'investment', expectedChannel: 'NACH', expectedCategory: 'Investment & Yield' },
    { date: '18/01/2025', desc: 'VPS/FLIPKART INTERNET/20250118/991201', ref: 'VPS9912', debit: '3499.00', credit: '', bal: '39501.00', bank: 'ICICI', expectedType: 'additional_expense', expectedCategory: 'Shopping' },
    { date: '22/01/2025', desc: 'REV-VPS/FLIPKART INTERNET/REFUND 991201', ref: 'REV9912', debit: '', credit: '3499.00', bal: '43000.00', bank: 'ICICI', expectedType: 'refund', requireRefundLink: true },
    { date: '25/01/2025', desc: 'VIN/AIRTEL POSTPAID/9880011223', ref: 'VIN9880', debit: '942.00', credit: '', bal: '42058.00', bank: 'ICICI', expectedType: 'bill', expectedCategory: 'Utilities & Bills' },
    { date: '04/02/2025', desc: 'MMT/IMPS/503511223344/UBER TRIP BLR/uber@axis', ref: '503511223344', debit: '418.00', credit: '', bal: '39792.00', bank: 'ICICI', expectedType: 'additional_expense', expectedChannel: 'IMPS', expectedCategory: 'Operations & Travel' },
    { date: '14/02/2025', desc: 'CARD AUTO DEBIT 6621', ref: 'CAD6621', debit: '8420.00', credit: '', bal: '31372.00', bank: 'ICICI', expectedType: 'additional_expense', expectedCategory: 'Credit Card Bill' },
    { date: '27/02/2025', desc: 'ATW/ICICI ATM KORAMANGALA/8812', ref: 'ATW8812', debit: '2500.00', credit: '', bal: '28872.00', bank: 'ICICI', expectedType: 'additional_expense', expectedChannel: 'ATM', expectedCategory: 'Cash Withdrawal' },
    { date: '19/03/2025', desc: 'NEFT/INB/GITHUB INC/COPILOT PLAN', ref: 'NEFTGH01', debit: '840.00', credit: '', bal: '50960.00', bank: 'ICICI', expectedType: 'additional_expense', expectedChannel: 'NEFT', expectedCategory: 'Software Subscription' },
    { date: '08/04/2025', desc: 'BY RTGS-SBIN0001234-INWARD TRF', ref: 'RTGS8813', debit: '', credit: '35000.00', bal: '85960.00', bank: 'ICICI', expectedType: 'self_transfer', expectedChannel: 'RTGS' },
    { date: '16/04/2025', desc: 'BIL/INB/NEERAJ HARDWARE/99182', ref: 'BILNH99', debit: '1260.00', credit: '', bal: '84700.00', bank: 'ICICI', expectedType: 'additional_expense', expectedCategory: 'Uncategorised' },
  ];

  // 3) Axis Savings (last4: 7745) — Single Amount + DR/CR column (9 rows)
  const axisRows = [
    { date: '06/01/2025', desc: 'UPI/P2M/500611223344/ZEPTO NOW/zepto@ybl', ref: '500611223344', amt: '560.00', drcr: 'DR', bal: '42000.00', bank: 'Axis', expectedType: 'additional_expense', expectedChannel: 'UPI', expectedCategory: 'Food & Dining' },
    { date: '11/01/2025', desc: 'NACH/DR/BAJAJ FINSERV EMI/LOAN8821', ref: 'BAJ8821', amt: '4850.00', drcr: 'DR', bal: '37150.00', bank: 'Axis', expectedType: 'fixed_expense', expectedChannel: 'NACH', expectedCategory: 'Loans & EMI' },
    { date: '11/02/2025', desc: 'NACH/DR/BAJAJ FINSERV EMI/LOAN8822', ref: 'BAJ8822', amt: '4850.00', drcr: 'DR', bal: '32300.00', bank: 'Axis', expectedType: 'fixed_expense', expectedChannel: 'NACH', expectedCategory: 'Loans & EMI' },
    { date: '17/02/2025', desc: 'CHQ PAID-MICR CTS-CHQ 441021-SUNSHINE APARTMENTS', ref: 'CHQ441021', amt: '3200.00', drcr: 'DR', bal: '29100.00', bank: 'Axis', expectedType: 'additional_expense', expectedChannel: 'CHEQUE', expectedCategory: 'Uncategorised' },
    { date: '24/02/2025', desc: 'INET/AXIS BANK CREDIT CARD AUTO DEBIT 7741', ref: 'AXCC7741', amt: '11300.00', drcr: 'DR', bal: '17800.00', bank: 'Axis', expectedType: 'additional_expense', expectedCategory: 'Credit Card Bill' },
    { date: '03/03/2025', desc: 'UPI/P2M/506211223344/SWIGGY INSTAMART/swg@icici', ref: '506211223344', amt: '790.00', drcr: 'DR', bal: '17010.00', bank: 'Axis', expectedType: 'additional_expense', expectedChannel: 'UPI', expectedCategory: 'Food & Dining' },
    { date: '15/03/2025', desc: 'NEFT/UTIB0000102/APEX ADVISORY SERVICES/CONSULTING INV 14', ref: 'AXNEFT14', amt: '28000.00', drcr: 'CR', bal: '45010.00', bank: 'Axis', expectedType: 'additional_income', expectedChannel: 'NEFT', expectedCategory: 'Consulting' },
    { date: '29/03/2025', desc: 'INT.PD:01-01-2025 TO 31-03-2025', ref: 'AXINTQ1', amt: '412.00', drcr: 'CR', bal: '45422.00', bank: 'Axis', expectedType: 'additional_income', expectedChannel: 'INTEREST', expectedCategory: 'Investment & Yield' },
    { date: '12/04/2025', desc: 'UPI/P2A/510299110022/ANANYA PATEL/ananya@okaxis/Cab split', ref: '510299110022', amt: '350.00', drcr: 'CR', bal: '45772.00', bank: 'Axis', expectedType: 'additional_income', expectedChannel: 'UPI', expectedCategory: 'General' },
  ];

  // 4) Kotak Savings (last4: 9012) — Particulars + Reference No + Debit/Credit/Closing Balance (9 rows)
  const kotakRows = [
    { date: '08/01/2025', desc: 'UPI-SPOTIFY INDIA-5008112201-spot@ybl-SUB', ref: '5008112201', debit: '119.00', credit: '', bal: '34000.00', bank: 'Kotak', expectedType: 'fixed_expense', expectedChannel: 'UPI', expectedCategory: 'Software Subscription' },
    { date: '08/02/2025', desc: 'UPI-SPOTIFY INDIA-5039112202-spot@ybl-SUB', ref: '5039112202', debit: '119.00', credit: '', bal: '33881.00', bank: 'Kotak', expectedType: 'fixed_expense', expectedChannel: 'UPI', expectedCategory: 'Software Subscription' },
    { date: '08/03/2025', desc: 'UPI-SPOTIFY INDIA-5067112203-spot@ybl-SUB', ref: '5067112203', debit: '119.00', credit: '', bal: '33762.00', bank: 'Kotak', expectedType: 'fixed_expense', expectedChannel: 'UPI', expectedCategory: 'Software Subscription' },
    { date: '13/01/2025', desc: 'NACH-DR-HDFC ERGO HEALTH INS-POL9921', ref: 'KKNACH01', debit: '12500.00', credit: '', bal: '21262.00', bank: 'Kotak', expectedType: 'fixed_expense', expectedChannel: 'NACH', expectedCategory: 'Insurance' },
    { date: '20/02/2025', desc: 'POS 5129XXXXXXXX8841 DMART READY BLR', ref: 'POS8841', debit: '1845.00', credit: '', bal: '19417.00', bank: 'Kotak', expectedType: 'additional_expense', expectedChannel: 'POS', expectedCategory: 'Food & Dining' },
    { date: '09/03/2025', desc: 'NEFT/KKBK000011/CLEARTAX GST FILING/REF991', ref: 'KKNEFT99', debit: '2950.00', credit: '', bal: '16467.00', bank: 'Kotak', expectedType: 'additional_expense', expectedChannel: 'NEFT', expectedCategory: 'Legal & Compliance' },
    { date: '17/03/2025', desc: 'IMPS-507600112233-SELF TRF TO SBI 1102', ref: '507600112233', debit: '6000.00', credit: '', bal: '10467.00', bank: 'Kotak', expectedType: 'self_transfer', expectedChannel: 'IMPS' },
    { date: '28/03/2025', desc: 'AWS EMEA CLOUD INFRA INV 202503', ref: 'AWS0325', debit: '3100.00', credit: '', bal: '7367.00', bank: 'Kotak', expectedType: 'additional_expense', expectedCategory: 'Infrastructure & Cloud' },
    { date: '14/04/2025', desc: 'UPI-SHARMA TEA STALL-510488991122-q881@ybl', ref: '510488991122', debit: '95.00', credit: '', bal: '7272.00', bank: 'Kotak', expectedType: 'additional_expense', expectedChannel: 'UPI', expectedCategory: 'Uncategorised' },
  ];

  const sbiCsv = [
    'Txn Date,Description,Ref No./Cheque No.,Debit,Credit,Balance',
    ...sbiRows.map((r) => `${r.date},"${r.desc}",${r.ref},${r.debit},${r.credit},${r.bal}`),
  ].join('\n');

  const iciciCsv = [
    'Transaction Date,Transaction Remarks,Cheque Number,Withdrawal Amount (INR),Deposit Amount (INR),Balance (INR)',
    ...iciciRows.map((r) => `${r.date},"${r.desc}",${r.ref},${r.debit},${r.credit},${r.bal}`),
  ].join('\n');

  const axisCsv = [
    'Trans Date,Particulars,Chq/Ref No,Amount(INR),DR/CR,Balance(INR)',
    ...axisRows.map((r) => `${r.date},"${r.desc}",${r.ref},${r.amt},${r.drcr},${r.bal}`),
  ].join('\n');

  const kotakCsv = [
    'Transaction Date,Particulars,Reference No,Debit,Credit,Closing Balance',
    ...kotakRows.map((r) => `${r.date},"${r.desc}",${r.ref},${r.debit},${r.credit},${r.bal}`),
  ].join('\n');

  return { sbiRows, iciciRows, axisRows, kotakRows, sbiCsv, iciciCsv, axisCsv, kotakCsv };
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

async function runHeldOutV2() {
  console.log('========================================================================');
  console.log('🧪 STS FINTECH - PHASE 4A BLIND HELD-OUT v2 (SBI / ICICI / AXIS / KOTAK)');
  console.log('========================================================================\n');

  const pyPort = await findFreePort();
  process.env.STS_AI_MICROSERVICE_URL = `http://127.0.0.1:${pyPort}`;
  const pyService = await startEphemeralPythonService(pyPort);
  const { baseUrl, close } = await startIsolatedTestServer(app, pool);
  const createdUserIds = [];

  try {
    const ts = Date.now();
    const client = new SessionClient(baseUrl);
    const reg = await client.register(`p4a_heldout_v2_${ts}@stsfintech.test`, 'StrongPass123!', 'Phase4A Blind V2');
    assert.strictEqual(reg.status, 201);
    const userId = reg.body.user.id;
    createdUserIds.push(userId);

    const acctSbi = (await client.req('/api/bank-accounts', { method: 'POST', body: { bankName: 'SBI', accountLast4: '1102', accountType: 'savings' } })).body.data;
    const acctIcici = (await client.req('/api/bank-accounts', { method: 'POST', body: { bankName: 'ICICI Bank', accountLast4: '3398', accountType: 'savings' } })).body.data;
    const acctAxis = (await client.req('/api/bank-accounts', { method: 'POST', body: { bankName: 'Axis Bank', accountLast4: '7745', accountType: 'savings' } })).body.data;
    const acctKotak = (await client.req('/api/bank-accounts', { method: 'POST', body: { bankName: 'Kotak Mahindra Bank', accountLast4: '9012', accountType: 'savings' } })).body.data;

    const ds = buildBlindHeldOutV2Dataset();

    const stmtSbi = await uploadAndExtractCsv(client, { bankAccountId: acctSbi.id, filename: 'sbi_blind.csv', csvText: ds.sbiCsv });
    const stmtIcici = await uploadAndExtractCsv(client, { bankAccountId: acctIcici.id, filename: 'icici_blind.csv', csvText: ds.iciciCsv });
    const stmtAxis = await uploadAndExtractCsv(client, { bankAccountId: acctAxis.id, filename: 'axis_blind.csv', csvText: ds.axisCsv });
    const stmtKotak = await uploadAndExtractCsv(client, { bankAccountId: acctKotak.id, filename: 'kotak_blind.csv', csvText: ds.kotakCsv });

    const classRes = await client.req(`/api/statements/${stmtSbi}/classify`, { method: 'POST', body: {} });
    assert.strictEqual(classRes.status, 200);
    assert.strictEqual(classRes.body.ledgerPosted, false);

    const prevSbi = classRes.body.preview;
    const prevIcici = (await client.req(`/api/statements/${stmtIcici}/preview`)).body.data;
    const prevAxis = (await client.req(`/api/statements/${stmtAxis}/preview`)).body.data;
    const prevKotak = (await client.req(`/api/statements/${stmtKotak}/preview`)).body.data;

    const pairs = [
      ...ds.sbiRows.map((exp, i) => ({ acct: 'SBI-1102', exp, act: prevSbi.rows[i] })),
      ...ds.iciciRows.map((exp, i) => ({ acct: 'ICICI-3398', exp, act: prevIcici.rows[i] })),
      ...ds.axisRows.map((exp, i) => ({ acct: 'Axis-7745', exp, act: prevAxis.rows[i] })),
      ...ds.kotakRows.map((exp, i) => ({ acct: 'Kotak-9012', exp, act: prevKotak.rows[i] })),
    ];

    assert.ok(pairs.length >= 40, `Expected >= 40 held-out v2 rows, got ${pairs.length}`);
    assert.strictEqual(prevSbi.rows.length, ds.sbiRows.length, 'SBI row count mismatch');
    assert.strictEqual(prevIcici.rows.length, ds.iciciRows.length, 'ICICI row count mismatch');
    assert.strictEqual(prevAxis.rows.length, ds.axisRows.length, 'Axis row count mismatch');
    assert.strictEqual(prevKotak.rows.length, ds.kotakRows.length, 'Kotak row count mismatch');

    let exactPassed = 0;
    let typeOnlyPassed = 0;
    const failures = [];
    const bankStats = new Map();

    for (const p of pairs) {
      if (!bankStats.has(p.exp.bank)) {
        bankStats.set(p.exp.bank, { total: 0, exact: 0, typeOnly: 0 });
      }
      const bs = bankStats.get(p.exp.bank);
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
          bank: p.exp.bank,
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

    console.log(`Total blind held-out v2 rows: ${pairs.length}`);
    console.log(`Strict match (type + channel + category + link): ${exactPassed}/${pairs.length} (${((exactPassed / pairs.length) * 100).toFixed(1)}%)`);
    console.log(`Suggested type match only:                      ${typeOnlyPassed}/${pairs.length} (${((typeOnlyPassed / pairs.length) * 100).toFixed(1)}%)\n`);

    console.log('--- Per-Bank Format Breakdown ---');
    for (const [bank, st] of bankStats.entries()) {
      console.log(`  ${bank.padEnd(10)} | exact=${st.exact}/${st.total} (${((st.exact / st.total) * 100).toFixed(1)}%) | typeOnly=${st.typeOnly}/${st.total}`);
    }

    console.log(`\n--- Failures (${failures.length}) ---`);
    for (const f of failures) {
      console.log(`  [${f.acct}] ${f.date} | ${f.desc}`);
      console.log(`    Errors: ${f.errors.join(' ; ')}`);
      console.log(`    Actual: type=${f.actualSummary.type}, ch=${f.actualSummary.channel}, cat=${f.actualSummary.category}, norm=${f.actualSummary.normalizedCounterparty}, reason=${f.actualSummary.reason}`);
    }

    const segCheck = await pool.query('SELECT COUNT(*)::int AS total FROM segregation WHERE user_id = ANY($1::int[]);', [createdUserIds]);
    assert.strictEqual(segCheck.rows[0].total, 0, 'Phase 4A blind held-out v2 run must NEVER write to segregation');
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

runHeldOutV2().catch((err) => {
  console.error('\n❌ BLIND HELD-OUT v2 EVALUATION CRASHED:', err);
  process.exitCode = 1;
});
