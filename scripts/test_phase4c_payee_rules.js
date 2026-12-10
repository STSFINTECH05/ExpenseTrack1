#!/usr/bin/env node
'use strict';

/**
 * STS FINTECH PRIVATE LIMITED
 * Phase 4C Payee Extraction, Learn-From-Me Rules & Merchant Dictionary Suite
 *
 * Acceptance tests:
 *  (a) 11 synthetic formats + order-insensitive key + company suffix key + phone payees
 *  (b) Blind held-out evaluation (>= 90% required; exact count reported)
 *  (c) Cross-statement phone/landlord rules, checkbox confirmation guard,
 *      delete-rule revert, VPA local-part dictionary vs @domain non-match,
 *      grouped uncategorised list ordering, cross-tenant 404 isolation, zero segregation writes.
 */

const assert = require('assert');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const TEST_STORAGE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sts_stmt_p4c_test_'));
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
const {
  detectChannel,
  extractAndNormalizeCounterparty,
  buildCounterpartyMatchKey,
} = require('../services/descriptionNormalizer.service');
const blindHeldoutCases = require('./phase4c_blind_heldout_cases');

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

function buildCsvWithBalances(openingBalance, rows) {
  let bal = openingBalance;
  const lines = ['Date,Narration,Ref No,Debit,Credit,Balance'];
  for (const r of rows) {
    const amt = Number(r.amount);
    if (r.dir === 'Cr') bal += amt;
    else bal -= amt;
    const dr = r.dir === 'Dr' ? amt.toFixed(2) : '';
    const cr = r.dir === 'Cr' ? amt.toFixed(2) : '';
    const descEscaped = r.desc.includes(',') ? `"${r.desc.replace(/"/g, '""')}"` : r.desc;
    lines.push(`${r.date},${descEscaped},${r.ref || ''},${dr},${cr},${bal.toFixed(2)}`);
  }
  return lines.join('\n') + '\n';
}

async function uploadExtractAndClassify(client, { bankAccountId, filename, csvText }) {
  const fd = new FormData();
  if (bankAccountId) fd.append('bankAccountId', bankAccountId);
  fd.append('files', new Blob([Buffer.from(csvText, 'utf8')], { type: 'text/csv' }), filename);
  const up = await client.req('/api/statements/upload', { method: 'POST', body: fd });
  assert.strictEqual(up.status, 202, `Upload failed: ${JSON.stringify(up.body)}`);
  const stmtId = up.body.statements[0].id;
  const ext = await client.req(`/api/statements/${stmtId}/extract`, { method: 'POST', body: {} });
  assert.strictEqual(ext.status, 200, `Extract failed: ${JSON.stringify(ext.body)}`);
  const cls = await client.req(`/api/statements/${stmtId}/classify`, { method: 'POST', body: {} });
  assert.strictEqual(cls.status, 200, `Classify failed: ${JSON.stringify(cls.body)}`);
  return { stmtId, preview: cls.body.preview };
}

function runTestA_SyntheticPayeeExtraction() {
  console.log('\n--- Test (a): 11 Synthetic Formats + Matching Key + Phone Payee ---');

  const cases = [
    { raw: 'POS SI-NETFLIX COM MUMBAI IN', expectedDisplay: 'Netflix' },
    { raw: 'BILLPAY-TNPDCL ELECTRICITY BILL CONS 0912345', expectedDisplay: 'TNPDCL Electricity Bill' },
    {
      raw: 'UPI-9876543210-9876543210@ybl-PAYMENT FROM PHONE',
      expectedDisplay: 'Phone 9876543210',
      expectedKey: '9876543210',
      isPhone: true,
    },
    { raw: 'UPI/DR/412345678901/SWIGGY/swiggy@axisbank/ORDER FOOD', expectedDisplay: 'Swiggy' },
    {
      raw: 'UPI-RAMESH KUMAR-ramesh@okicici-HDFC0000123-412345678901-GROCERY',
      expectedDisplay: 'Ramesh Kumar',
      expectedVpa: 'ramesh@okicici',
    },
    {
      raw: 'NEFT CR-SBIN0001234-VYAPAR TRDG CO-INV 9988',
      expectedDisplay: 'Vyapar Trdg Co',
      expectedKey: 'TRDG VYAPAR',
    },
    {
      raw: 'NEFT/HDFC0000234/VYAPAR TRDG PVT LTD/PAYMENT',
      expectedDisplay: 'Vyapar Trdg Pvt Ltd',
      expectedKey: 'TRDG VYAPAR',
    },
    { raw: 'IMPS-512345678901-KIRANA STORE-ICIC0000123-MILK', expectedDisplay: 'Kirana Store' },
    { raw: 'ACH/NACH-DR-HDFC HOME LOAN EMI/991234', expectedDisplay: 'HDFC Home Loan EMI' },
    { raw: 'ATM WDL/SBI ATM CHENNAI/2026-05-01/123456', expectedDisplay: 'SBI ATM' },
    { raw: 'INT.PD:01-01-2026 TO 31-03-2026', expectedDisplay: 'Interest Paid' },
  ];

  for (const c of cases) {
    const ch = detectChannel(c.raw);
    const info = extractAndNormalizeCounterparty(c.raw, null, ch);
    assert.strictEqual(
      info.counterpartyDisplay,
      c.expectedDisplay,
      `Mismatch for "${c.raw}": expected "${c.expectedDisplay}", got "${info.counterpartyDisplay}"`
    );
    if (c.expectedKey) {
      assert.strictEqual(info.counterpartyKey, c.expectedKey, `Key mismatch for "${c.raw}"`);
    }
    if (c.expectedVpa) {
      assert.strictEqual(info.vpaHandle, c.expectedVpa, `VPA mismatch for "${c.raw}"`);
    }
    if (c.isPhone) {
      assert.strictEqual(info.isPhonePayee, true, `Expected isPhonePayee=true for "${c.raw}"`);
    }
  }

  // Name-order insensitivity + strict distinction from different full names
  const rameshKumarKey = buildCounterpartyMatchKey('RAMESH KUMAR');
  const kumarRameshKey = buildCounterpartyMatchKey('KUMAR RAMESH');
  const rameshBabuKey = buildCounterpartyMatchKey('RAMESH BABU');
  assert.strictEqual(rameshKumarKey, kumarRameshKey, 'Order-insensitive key must match RAMESH KUMAR == KUMAR RAMESH');
  assert.notStrictEqual(rameshKumarKey, rameshBabuKey, 'RAMESH KUMAR must NOT match RAMESH BABU');

  // Company suffix words dropped from key, preserved in display
  const vyaparCo = extractAndNormalizeCounterparty('NEFT-VYAPAR TRDG CO', null, 'NEFT');
  const vyaparPvtLtd = extractAndNormalizeCounterparty('NEFT-VYAPAR TRDG PVT LTD', null, 'NEFT');
  assert.strictEqual(vyaparCo.counterpartyDisplay, 'Vyapar Trdg Co');
  assert.strictEqual(vyaparPvtLtd.counterpartyDisplay, 'Vyapar Trdg Pvt Ltd');
  assert.strictEqual(vyaparCo.counterpartyKey, vyaparPvtLtd.counterpartyKey);

  // Geographic qualifier INDIA dropped in match key (2+ distinctive tokens) while preserved in display
  const nexoraBase = extractAndNormalizeCounterparty('BY TRANSFER-NEFT*UTIB0000102*NEXORA SYSTEMS P LTD*SAL JAN25', null, 'NEFT');
  const nexoraIndia = extractAndNormalizeCounterparty('BY TRANSFER-NEFT*ICIC0000909*NEXORA SYSTEMS INDIA P LTD*APR25 SALARY', null, 'NEFT');
  assert.strictEqual(nexoraIndia.counterpartyDisplay, 'Nexora Systems India P Ltd');
  assert.strictEqual(nexoraBase.counterpartyKey, nexoraIndia.counterpartyKey);

  // Known acronym merchants keep upper case in display name (DMART, ICCL, TNPDCL, HP, LIC, IRCTC)
  const acronymChecks = [
    ['POS 4111XXXXXXXX1111 DMART READY BANGALORE', 'DMART Ready'],
    ['ACH/NACH-DR-ICCL GROWW SIP/881122', 'ICCL Groww SIP'],
    ['BILLPAY-TNPDCL ELECTRICITY BILL CONS 0912345', 'TNPDCL Electricity Bill'],
    ['POS 5129XXXXXXXX8841 HP PETROL PUMP MUMBAI', 'HP Petrol Pump'],
    ['NACH DR-LIC OF INDIA PREMIUM-POL 991122', 'LIC Of India Premium'],
    ['UPI/DR/412345678999/IRCTC RAIL/irctc@paytm/Ticket', 'IRCTC Rail'],
  ];
  for (const [rawDesc, expectedDisp] of acronymChecks) {
    const info = extractAndNormalizeCounterparty(rawDesc, null, detectChannel(rawDesc));
    assert.strictEqual(info.counterpartyDisplay, expectedDisp, `Acronym display mismatch for "${rawDesc}"`);
  }

  console.log(`Test (a) PASSED: ${cases.length}/${cases.length} synthetic formats + key & acronym invariants verified.`);
}

function runTestB_BlindHeldout() {
  console.log('\n--- Test (b): Blind Held-Out Dataset (44 unseen narrations) ---');
  let passed = 0;
  const misses = [];

  for (const c of blindHeldoutCases) {
    const ch = detectChannel(c.raw);
    const info = extractAndNormalizeCounterparty(c.raw, null, ch);
    if (info.counterpartyDisplay === c.expectedDisplay) {
      passed++;
    } else {
      misses.push({
        id: c.id,
        style: c.style,
        expected: c.expectedDisplay,
        actual: info.counterpartyDisplay,
      });
    }
  }

  const total = blindHeldoutCases.length;
  const pct = ((passed / total) * 100).toFixed(1);
  console.log(`Blind held-out accuracy: ${passed}/${total} (${pct}%)`);
  if (misses.length > 0) {
    console.log('Misses:', JSON.stringify(misses, null, 2));
  }
  assert.ok(passed / total >= 0.9, `Blind held-out accuracy ${pct}% is below 90% threshold`);
  console.log('Test (b) PASSED.');
}

async function runTestC_RulesAndDictionaryIntegration(pyBaseUrl, baseUrl, createdUserIds) {
  console.log('\n--- Test (c): Rules, VPA Dictionary, Grouping, Delete Revert & Isolation ---');
  const suffix = crypto.randomBytes(4).toString('hex');
  const userA = new SessionClient(baseUrl);
  const userB = new SessionClient(baseUrl);

  const regA = await userA.register(`p4c_a_${suffix}@example.com`, 'StrongPass!123', 'Phase4C UserA');
  assert.strictEqual(regA.status, 201);
  const userAId = regA.body.user.id;
  createdUserIds.push(userAId);

  const regB = await userB.register(`p4c_b_${suffix}@example.com`, 'StrongPass!123', 'Phase4C UserB');
  assert.strictEqual(regB.status, 201);
  const userBId = regB.body.user.id;
  createdUserIds.push(userBId);

  const acctRes = await userA.req('/api/bank-accounts', {
    method: 'POST',
    body: { bankName: 'HDFC Bank', accountLast4: '4321', accountType: 'savings' },
  });
  assert.strictEqual(acctRes.status, 201);
  const bankAccountId = acctRes.body.data.id;

  // Statement 1: dictionary VPA local match, @domain non-match, 2 phone payees, Ramesh Kumar, Netflix, TNPDCL
  const stmt1Rows = [
    { date: '02/04/2026', desc: 'POS SI-NETFLIX COM MUMBAI IN', ref: 'REF101', amount: 649.0, dir: 'Dr' },
    { date: '03/04/2026', desc: 'BILLPAY-TNPDCL ELECTRICITY BILL CONS 0912345', ref: 'REF102', amount: 1450.0, dir: 'Dr' },
    { date: '04/04/2026', desc: 'UPI/DR/411122223333/XYZ MERCHANT/swiggy@okicici/ORDER', ref: 'REF103', amount: 420.0, dir: 'Dr' },
    { date: '05/04/2026', desc: 'UPI/DR/411122223334/RAJU TEA STALL/raju@okhdfcbank/CHAI', ref: 'REF104', amount: 80.0, dir: 'Dr' },
    { date: '06/04/2026', desc: 'UPI-9876543210-9876543210@ybl-PAYMENT FROM PHONE', ref: 'REF105', amount: 1500.0, dir: 'Dr' },
    { date: '07/04/2026', desc: 'UPI/DR/411122223336/9876543210/9876543210@ybl/VEGETABLES', ref: 'REF106', amount: 600.0, dir: 'Dr' },
    { date: '08/04/2026', desc: 'UPI-9123456789-9123456789@ibl-PAYMENT FROM PHONE', ref: 'REF107', amount: 900.0, dir: 'Dr' },
    { date: '09/04/2026', desc: 'NEFT/SBIN0004321/RAMESH KUMAR/TRANSFER', ref: 'REF108', amount: 18000.0, dir: 'Dr' },
    { date: '10/04/2026', desc: 'IMPS-512345678901-SHARMA HARDWARE-ICIC0000123-TOOLS', ref: 'REF109', amount: 350.0, dir: 'Dr' },
  ];
  const { stmtId: stmt1Id, preview: p1 } = await uploadExtractAndClassify(userA, {
    bankAccountId,
    filename: 'apr_2026.csv',
    csvText: buildCsvWithBalances(100000, stmt1Rows),
  });

  const findByRef = (preview, ref) => preview.rows.find((r) => r.bankReference === ref);

  // Verify display names and VPA dictionary / domain isolation
  assert.strictEqual(findByRef(p1, 'REF101').counterpartyDisplay, 'Netflix');
  assert.strictEqual(findByRef(p1, 'REF101').suggestedCategory, 'Software Subscription');
  assert.strictEqual(findByRef(p1, 'REF102').counterpartyDisplay, 'TNPDCL Electricity Bill');
  assert.strictEqual(findByRef(p1, 'REF102').suggestedCategory, 'Utilities & Bills');

  // VPA local part "swiggy@" matched Swiggy -> Food & Dining
  assert.strictEqual(findByRef(p1, 'REF103').vpaHandle, 'swiggy@okicici');
  assert.strictEqual(findByRef(p1, 'REF103').suggestedCategory, 'Food & Dining');

  // @okhdfcbank domain MUST NOT match Banking / HDFC!
  assert.strictEqual(findByRef(p1, 'REF104').counterpartyDisplay, 'Raju Tea Stall');
  assert.strictEqual(findByRef(p1, 'REF104').vpaHandle, 'raju@okhdfcbank');
  assert.strictEqual(findByRef(p1, 'REF104').suggestedCategory, 'Uncategorised');

  // Phone payee checks
  const phoneRow1 = findByRef(p1, 'REF105');
  const phoneRow2 = findByRef(p1, 'REF106');
  const otherPhoneRow1 = findByRef(p1, 'REF107');
  assert.strictEqual(phoneRow1.counterpartyDisplay, 'Phone 9876543210');
  assert.strictEqual(phoneRow1.counterpartyKey, '9876543210');
  assert.strictEqual(phoneRow1.isPhonePayee, true);
  assert.strictEqual(phoneRow2.counterpartyDisplay, 'Phone 9876543210');
  assert.strictEqual(otherPhoneRow1.counterpartyDisplay, 'Phone 9123456789');

  // Verify grouped uncategorised list sorted descending by total amount
  assert.ok(Array.isArray(p1.uncategorisedGroups) && p1.uncategorisedGroups.length >= 4);
  assert.strictEqual(p1.uncategorisedGroups[0].displayName, 'Ramesh Kumar');
  assert.strictEqual(p1.uncategorisedGroups[0].totalAmount, '18000.00');
  const phoneGroup = p1.uncategorisedGroups.find((g) => g.groupKey === '9876543210');
  assert.ok(phoneGroup, 'Expected Phone 9876543210 uncategorised group');
  assert.strictEqual(phoneGroup.rowCount, 2);
  assert.strictEqual(phoneGroup.totalAmount, '2100.00');

  // Statement 2: same phone number 9876543210, different phone 9123456789, and reversed name KUMAR RAMESH
  const stmt2Rows = [
    { date: '05/05/2026', desc: 'UPI/DR/511122223335/9876543210/9876543210@okaxis/FRUITS', ref: 'REF201', amount: 850.0, dir: 'Dr' },
    { date: '06/05/2026', desc: 'UPI/DR/511122223336/9123456789/9123456789@ibl/AUTO', ref: 'REF202', amount: 250.0, dir: 'Dr' },
    { date: '09/05/2026', desc: 'NEFT/SBIN0004321/KUMAR RAMESH/MAY PAYMENT', ref: 'REF203', amount: 18000.0, dir: 'Dr' },
    { date: '10/05/2026', desc: 'NEFT/SBIN0004321/KUMAR RAMESH/MAINT', ref: 'REF204', amount: 2000.0, dir: 'Dr' },
  ];
  const { stmtId: stmt2Id } = await uploadExtractAndClassify(userA, {
    bankAccountId,
    filename: 'may_2026.csv',
    csvText: buildCsvWithBalances(80000, stmt2Rows),
  });

  // Guard 1: applyToSimilar: true WITHOUT confirmSaveRule: true MUST reject 400 & create 0 rules
  const unconfirmedRes = await userA.req(`/api/statements/${stmt1Id}/rows/${phoneRow1.id}`, {
    method: 'PATCH',
    body: {
      suggestedType: 'additional_expense',
      suggestedCategory: 'Groceries',
      applyToSimilar: true,
      confirmSaveRule: false,
    },
  });
  assert.strictEqual(unconfirmedRes.status, 400);
  assert.strictEqual(unconfirmedRes.body.error, 'RULE_CONFIRMATION_REQUIRED');

  // Guard 2: unticked checkbox (applyToSimilar: false) updates ONLY the row (or group) and creates 0 rules
  const kiranaRow = findByRef(p1, 'REF109');
  const singleSaveRes = await userA.req(`/api/statements/${stmt1Id}/rows/${kiranaRow.id}`, {
    method: 'PATCH',
    body: {
      suggestedType: 'additional_expense',
      suggestedCategory: 'Groceries',
      applyToSimilar: false,
    },
  });
  assert.strictEqual(singleSaveRes.status, 200);
  assert.strictEqual(singleSaveRes.body.savedRule, null);
  const rulesEmpty = await userA.req('/api/statements/rules');
  assert.strictEqual(rulesEmpty.status, 200);
  assert.strictEqual(rulesEmpty.body.count, 0, 'Unticked checkbox must never create a rule');

  // Phone Payee Rule: tick "Remember this payee" on Phone 9876543210 -> Groceries
  const phoneRuleRes = await userA.req(`/api/statements/${stmt1Id}/rows/${phoneRow1.id}`, {
    method: 'PATCH',
    body: {
      suggestedType: 'additional_expense',
      suggestedCategory: 'Groceries',
      applyToSimilar: true,
      confirmSaveRule: true,
    },
  });
  assert.strictEqual(phoneRuleRes.status, 200);
  assert.ok(phoneRuleRes.body.savedRule, 'Expected savedRule for Phone 9876543210');
  assert.strictEqual(phoneRuleRes.body.savedRule.patternType, 'counterparty_key');
  assert.strictEqual(phoneRuleRes.body.savedRule.patternValue, '9876543210');
  assert.strictEqual(phoneRuleRes.body.savedRule.displayLabel, 'Phone 9876543210');
  // 1 other row in stmt1 + 1 row in stmt2 = 2
  assert.strictEqual(phoneRuleRes.body.updatedSimilarCount, 2);

  // Check Statement 2 preview: 9876543210 is Groceries, 9123456789 is STILL Uncategorised
  const p2AfterPhone = (await userA.req(`/api/statements/${stmt2Id}/preview`)).body.data;
  assert.strictEqual(findByRef(p2AfterPhone, 'REF201').suggestedCategory, 'Groceries');
  assert.strictEqual(findByRef(p2AfterPhone, 'REF201').classificationSource, 'category_rule');
  assert.strictEqual(findByRef(p2AfterPhone, 'REF202').suggestedCategory, 'Uncategorised');

  // Statement 3 future upload: Phone 9876543210 auto-classified by rule on /classify
  const stmt3Rows = [
    { date: '05/06/2026', desc: 'UPI-9876543210-9876543210@ybl-PROVISIONS', ref: 'REF301', amount: 950.0, dir: 'Dr' },
    { date: '06/06/2026', desc: 'UPI-9123456789-9123456789@ibl-MISC', ref: 'REF302', amount: 150.0, dir: 'Dr' },
  ];
  const { preview: p3 } = await uploadExtractAndClassify(userA, {
    bankAccountId,
    filename: 'jun_2026.csv',
    csvText: buildCsvWithBalances(60000, stmt3Rows),
  });
  assert.strictEqual(findByRef(p3, 'REF301').suggestedCategory, 'Groceries');
  assert.strictEqual(findByRef(p3, 'REF301').classificationSource, 'category_rule');
  assert.strictEqual(findByRef(p3, 'REF302').suggestedCategory, 'Uncategorised');

  // Landlord rule: Ramesh Kumar (Statement 1) -> House Rent (fixed_expense) applies to Kumar Ramesh (Statement 2)
  const landlordRow1 = findByRef(p1, 'REF108');
  const landlordRuleRes = await userA.req(`/api/statements/${stmt1Id}/rows/${landlordRow1.id}`, {
    method: 'PATCH',
    body: {
      suggestedType: 'fixed_expense',
      suggestedCategory: 'House Rent',
      applyToSimilar: true,
      confirmSaveRule: true,
    },
  });
  assert.strictEqual(landlordRuleRes.status, 200);
  const landlordRuleId = landlordRuleRes.body.savedRule.id;
  assert.strictEqual(landlordRuleRes.body.savedRule.patternValue, 'KUMAR RAMESH');

  const p2AfterLandlord = (await userA.req(`/api/statements/${stmt2Id}/preview`)).body.data;
  const stmt2LandlordA = findByRef(p2AfterLandlord, 'REF203');
  const stmt2LandlordB = findByRef(p2AfterLandlord, 'REF204');
  assert.strictEqual(stmt2LandlordA.suggestedCategory, 'House Rent');
  assert.strictEqual(stmt2LandlordA.classificationSource, 'category_rule');
  assert.strictEqual(stmt2LandlordB.suggestedCategory, 'House Rent');
  assert.strictEqual(stmt2LandlordB.classificationSource, 'category_rule');

  // Manually edit REF204 in Statement 2 (isUserEdited = true) so rule delete must NOT revert it
  const manualEditRes = await userA.req(`/api/statements/${stmt2Id}/rows/${stmt2LandlordB.id}`, {
    method: 'PATCH',
    body: {
      suggestedType: 'additional_expense',
      suggestedCategory: 'General',
      applyToSimilar: false,
    },
  });
  assert.strictEqual(manualEditRes.status, 200);

  // Tenant isolation: User B cannot view or delete User A's rule
  const rulesB = await userB.req('/api/statements/rules');
  assert.strictEqual(rulesB.status, 200);
  assert.strictEqual(rulesB.body.count, 0);
  const delB = await userB.req(`/api/statements/rules/${landlordRuleId}`, { method: 'DELETE' });
  assert.strictEqual(delB.status, 404);

  // User A deletes landlord rule -> ONLY rule-applied REF203 reverts to Uncategorised; user-edited REF108 & REF204 stay!
  const delA = await userA.req(`/api/statements/rules/${landlordRuleId}`, { method: 'DELETE' });
  assert.strictEqual(delA.status, 200);
  assert.strictEqual(delA.body.data.revertedRowCount, 1);

  const p2AfterDelete = (await userA.req(`/api/statements/${stmt2Id}/preview`)).body.data;
  assert.strictEqual(findByRef(p2AfterDelete, 'REF203').suggestedCategory, 'Uncategorised');
  assert.strictEqual(findByRef(p2AfterDelete, 'REF203').needsReview, true);
  assert.strictEqual(findByRef(p2AfterDelete, 'REF204').suggestedCategory, 'General');
  assert.strictEqual(findByRef(p2AfterDelete, 'REF204').isUserEdited, true);

  // Group bulk apply without checkbox creates 0 new rules
  const preGroupRules = (await userA.req('/api/statements/rules')).body.count;
  const rajuRow = findByRef(p1, 'REF104');
  const bulkRes = await userA.req(`/api/statements/${stmt1Id}/rows/${rajuRow.id}`, {
    method: 'PATCH',
    body: {
      suggestedType: 'additional_expense',
      suggestedCategory: 'Food & Dining',
      applyToRowIds: [rajuRow.id],
      applyToSimilar: false,
    },
  });
  assert.strictEqual(bulkRes.status, 200);
  const postGroupRules = (await userA.req('/api/statements/rules')).body.count;
  assert.strictEqual(postGroupRules, preGroupRules, 'Group bulk edit without Remember checkbox must not create a rule');

  // Reclassify on pre-012 rows (NULL payee keys) backfills payee keys & preserves hand-edited rows
  const handRow = findByRef(p1, 'REF104');
  const autoRow = findByRef(p1, 'REF101');
  await pool.query(
    `UPDATE extracted_rows
        SET counterparty_display = NULL,
            counterparty_key = NULL,
            vpa_handle = NULL
      WHERE statement_file_id = $1 AND user_id = $2;`,
    [stmt1Id, userAId]
  );
  const reclsRes = await userA.req(`/api/statements/${stmt1Id}/classify`, { method: 'POST', body: {} });
  assert.strictEqual(reclsRes.status, 200);
  const p1AfterRecls = reclsRes.body.preview;
  const handAfter = findByRef(p1AfterRecls, 'REF104');
  const autoAfter = findByRef(p1AfterRecls, 'REF101');
  assert.ok(handAfter.counterpartyKey, 'Reclassify must backfill counterparty_key on hand-edited row');
  assert.ok(handAfter.counterpartyDisplay, 'Reclassify must backfill counterparty_display on hand-edited row');
  assert.strictEqual(handAfter.suggestedCategory, 'Food & Dining', 'Reclassify must NOT change hand-edited category');
  assert.strictEqual(handAfter.suggestedType, 'additional_expense', 'Reclassify must NOT change hand-edited type');
  assert.strictEqual(handAfter.isUserEdited, true, 'Reclassify must preserve is_user_edited = true');
  assert.ok(autoAfter.counterpartyKey, 'Reclassify must backfill counterparty_key on non-edited row');
  assert.strictEqual(autoAfter.isUserEdited, false);

  // Verify ZERO segregation rows were written during all of Phase 4C
  const segCountRes = await pool.query(
    `SELECT COUNT(*)::int AS c FROM segregation WHERE user_id = ANY($1::int[]);`,
    [[userAId, userBId]]
  );
  assert.strictEqual(segCountRes.rows[0].c, 0, 'Phase 4C must NEVER write to segregation');

  console.log('Test (c) PASSED: phone/landlord rules, @domain isolation, delete-rule revert, group bulk & tenant isolation verified.');
}

async function main() {
  let pyService = null;
  let testServer = null;
  const createdUserIds = [];
  try {
    runTestA_SyntheticPayeeExtraction();
    runTestB_BlindHeldout();

    const pyPort = await findFreePort();
    pyService = await startEphemeralPythonService(pyPort);
    process.env.STS_AI_MICROSERVICE_URL = pyService.baseUrl;

    testServer = await startIsolatedTestServer(app, pool);
    await runTestC_RulesAndDictionaryIntegration(pyService.baseUrl, testServer.baseUrl, createdUserIds);

    console.log('\nALL PHASE 4C TESTS PASSED!');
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
    if (testServer) await testServer.close();
    if (pyService) await pyService.stop();
    await pool.end().catch(() => {});
    fs.rmSync(TEST_STORAGE_ROOT, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('Phase 4C test suite FAILED:', err);
  process.exit(1);
});
