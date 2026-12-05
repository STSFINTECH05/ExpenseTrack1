#!/usr/bin/env node
/**
 * STS FINTECH PRIVATE LIMITED
 * Phase 2 Verification Suite: Encrypted Bank Statement Upload (Upload Only)
 *
 * Strictly uses synthetic in-memory files only (no real statements, no AI/ML,
 * no extraction, no segregation writes) and an isolated server connected to
 * sts_fintech_test.
 */

const assert = require('assert');
const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

// Configure ephemeral test-only encryption key and outside-repo storage root
const TEST_STORAGE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sts_stmt_upload_test_'));
process.env.STATEMENT_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.STATEMENT_STORAGE_DIR = TEST_STORAGE_ROOT;
process.env.STATEMENT_RETENTION_HOURS = '24';

const app = require('../server');
const pool = require('../db');
const { startIsolatedTestServer } = require('./testDbGuard');
const {
  getStatementStorageRoot,
  readAndDecryptBuffer,
  purgeExpiredStatementFiles,
} = require('../services/statementStorage.service');
const { createStatementsRouter } = require('../routes/statements.routes');

// ---------------------------------------------------------------------------
// Synthetic File Generators (100% in-memory)
// ---------------------------------------------------------------------------
function makeSyntheticPng(marker = 'STS_PNG_TEST') {
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(1, 0);
  ihdrData.writeUInt32BE(1, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrCrc = Buffer.alloc(4);
  const textPayload = Buffer.from(marker, 'ascii');
  const textLen = Buffer.alloc(4);
  textLen.writeUInt32BE(textPayload.length, 0);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ihdrLen,
    Buffer.from('IHDR'),
    ihdrData,
    ihdrCrc,
    textLen,
    Buffer.from('tEXt'),
    textPayload,
    Buffer.alloc(4),
    Buffer.from([0x00, 0x00, 0x00, 0x00]),
    Buffer.from('IEND'),
    Buffer.alloc(4),
  ]);
}

function makeSyntheticJpg(marker = 'STS_JPG_TEST') {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
    Buffer.from('JFIF\0\x01\x01\x00\x00\x01\x00\x01\x00\x00', 'latin1'),
    Buffer.from(marker, 'ascii'),
    Buffer.from([0xff, 0xd9]),
  ]);
}

function makeSyntheticHeic(marker = 'STS_HEIC_TEST') {
  const ftyp = Buffer.alloc(24);
  ftyp.writeUInt32BE(24, 0);
  ftyp.write('ftyp', 4, 'ascii');
  ftyp.write('heic', 8, 'ascii');
  ftyp.writeUInt32BE(0, 12);
  ftyp.write('mif1', 16, 'ascii');
  ftyp.write('heic', 20, 'ascii');
  return Buffer.concat([ftyp, Buffer.from(marker, 'ascii')]);
}

function makeSyntheticPdf(pageCount = 1, marker = 'STS_PDF_TEST') {
  const pageRefs = [];
  const pageObjs = [];
  for (let i = 0; i < pageCount; i++) {
    const objId = 3 + i;
    pageRefs.push(`${objId} 0 R`);
    pageObjs.push(`${objId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n`);
  }
  const body =
    `%PDF-1.4\n` +
    `% ${marker}\n` +
    `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n` +
    `2 0 obj\n<< /Type /Pages /Kids [${pageRefs.join(' ')}] /Count ${pageCount} >>\nendobj\n` +
    pageObjs.join('') +
    `trailer\n<< /Root 1 0 R >>\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

// Synthetic PDF 1.4 R=3 encrypted with real Standard Security Handler (/U, /O, /P, /ID)
function makeSyntheticEncryptedPdfR3(userPassword, ownerPassword = 'OwnerMasterPass') {
  const PDF_PAD = Buffer.from([
    0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41,
    0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
    0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80,
    0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
  ]);
  const pad = (s) => {
    const b = Buffer.from(s || '', 'latin1');
    return b.length >= 32 ? b.subarray(0, 32) : Buffer.concat([b, PDF_PAD.subarray(0, 32 - b.length)]);
  };
  const md5 = (b) => crypto.createHash('md5').update(b).digest();
  const rc4 = (key, data) => {
    const s = new Uint8Array(256);
    for (let i = 0; i < 256; i++) s[i] = i;
    let j = 0;
    for (let i = 0; i < 256; i++) {
      j = (j + s[i] + key[i % key.length]) & 0xff;
      [s[i], s[j]] = [s[j], s[i]];
    }
    const out = Buffer.allocUnsafe(data.length);
    let i = 0;
    j = 0;
    for (let k = 0; k < data.length; k++) {
      i = (i + 1) & 0xff;
      j = (j + s[i]) & 0xff;
      [s[i], s[j]] = [s[j], s[i]];
      out[k] = data[k] ^ s[(s[i] + s[j]) & 0xff];
    }
    return out;
  };

  const docId = crypto.randomBytes(16);
  const pVal = -3904;

  // Compute /O (Algorithm 3, R=3, 128-bit)
  let oDigest = md5(pad(ownerPassword));
  for (let i = 0; i < 50; i++) oDigest = md5(oDigest);
  const ownerKey = oDigest.subarray(0, 16);
  let oEnc = rc4(ownerKey, pad(userPassword));
  for (let i = 1; i <= 19; i++) {
    const k = Buffer.from(ownerKey.map((b) => b ^ i));
    oEnc = rc4(k, oEnc);
  }
  const O = oEnc;

  // Compute file encryption key (Algorithm 2, R=3)
  const pBuf = Buffer.alloc(4);
  pBuf.writeInt32LE(pVal, 0);
  let fDigest = md5(Buffer.concat([pad(userPassword), O, pBuf, docId]));
  for (let i = 0; i < 50; i++) fDigest = md5(fDigest.subarray(0, 16));
  const encKey = fDigest.subarray(0, 16);

  // Compute /U (Algorithm 5, R=3)
  const uDigest = md5(Buffer.concat([PDF_PAD, docId]));
  let uEnc = rc4(encKey, uDigest);
  for (let i = 1; i <= 19; i++) {
    const k = Buffer.from(encKey.map((b) => b ^ i));
    uEnc = rc4(k, uEnc);
  }
  const U = Buffer.concat([uEnc, Buffer.alloc(16, 0)]);

  const body =
    `%PDF-1.4\n` +
    `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n` +
    `2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n` +
    `3 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n` +
    `4 0 obj\n<< /Filter /Standard /V 2 /R 3 /Length 128 /P ${pVal} /O <${O.toString('hex')}> /U <${U.toString('hex')}> >>\nendobj\n` +
    `trailer\n<< /Root 1 0 R /Encrypt 4 0 R /ID [<${docId.toString('hex')}> <${docId.toString('hex')}>] >>\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

// Synthetic PDF 2.0 R=6 encrypted (SHA-256 + ISO 32000-2 Algorithm 2.B)
function makeSyntheticEncryptedPdfR6(userPassword) {
  const pwdUtf8 = Buffer.from(userPassword, 'utf8').subarray(0, 127);
  const uValidationSalt = crypto.randomBytes(8);
  const uKeySalt = crypto.randomBytes(8);

  const alg2b = (pw, salt, uKey48 = Buffer.alloc(0)) => {
    let k = crypto.createHash('sha256').update(Buffer.concat([pw, salt, uKey48])).digest();
    let round = 0;
    let lastByte = 0;
    while (round < 64 || lastByte > round - 32) {
      const unit = Buffer.concat([pw, k, uKey48]);
      const k1 = Buffer.concat(Array(64).fill(unit));
      const c = crypto.createCipheriv('aes-128-cbc', k.subarray(0, 16), k.subarray(16, 32));
      c.setAutoPadding(false);
      const e = Buffer.concat([c.update(k1), c.final()]);
      let mod3 = 0;
      for (let i = 0; i < 16; i++) mod3 += e[i];
      mod3 %= 3;
      const alg = mod3 === 0 ? 'sha256' : mod3 === 1 ? 'sha384' : 'sha512';
      k = crypto.createHash(alg).update(e).digest();
      lastByte = e[e.length - 1];
      round++;
    }
    return k.subarray(0, 32);
  };

  const uHash = alg2b(pwdUtf8, uValidationSalt);
  const U = Buffer.concat([uHash, uValidationSalt, uKeySalt]);
  const O = crypto.randomBytes(48);

  const body =
    `%PDF-2.0\n` +
    `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n` +
    `2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n` +
    `3 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n` +
    `4 0 obj\n<< /Filter /Standard /V 5 /R 6 /Length 256 /P -1028 /O <${O.toString('hex')}> /U <${U.toString('hex')}> >>\nendobj\n` +
    `trailer\n<< /Root 1 0 R /Encrypt 4 0 R >>\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

// Minimal valid ZIP builder for XLSX (and bomb/XXE/macro variants)
function buildZipArchive(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const method = entry.compress ? 8 : 0;
    const compBuf = entry.compress ? zlib.deflateRawSync(rawBuf) : rawBuf;
    const declaredUncompressed =
      entry.spoofUncompressedSize !== undefined ? entry.spoofUncompressedSize : rawBuf.length;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(0, 14);
    lfh.writeUInt32LE(compBuf.length, 18);
    lfh.writeUInt32LE(declaredUncompressed, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, compBuf);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(0, 16);
    cdh.writeUInt32LE(compBuf.length, 20);
    cdh.writeUInt32LE(declaredUncompressed, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt32LE(offset, 42);

    cdParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function makeSyntheticXlsx({ includeMacro = false, xxe = false, zipBomb = false } = {}) {
  const sheetXml = xxe
    ? '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><worksheet><sheetData><row r="1"><c r="A1"><v>&xxe;</v></c></row></sheetData></worksheet>'
    : zipBomb
    ? Buffer.concat([
        Buffer.from('<?xml version="1.0"?><worksheet><sheetData><!-- '),
        Buffer.alloc(28 * 1024 * 1024, 0x41), // 28 MB repetitive payload compresses tiny -> triggers maxOutputLength bomb guard
        Buffer.from(' --></sheetData></worksheet>'),
      ])
    : '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1"><v>1250</v></c></row></sheetData></worksheet>';

  const entries = [
    { name: '[Content_Types].xml', data: '<Types></Types>', compress: true },
    { name: 'xl/workbook.xml', data: '<workbook></workbook>', compress: true },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: sheetXml,
      compress: true,
      // Spoof uncompressed header to 100 bytes to test real inflateRawSync maxOutputLength bomb guard
      spoofUncompressedSize: zipBomb ? 100 : undefined,
    },
  ];
  if (includeMacro) {
    entries.push({ name: 'xl/vbaProject.bin', data: Buffer.from('VBA_MACRO_BYTES'), compress: false });
  }
  return buildZipArchive(entries);
}

// Minimal valid OLE2 CFBF container for synthetic XLS (or non-Excel OLE2 / macro XLS)
function makeSyntheticOle2({ streamName = 'Workbook', macroStream = false } = {}) {
  // 512-byte header + 1 sector (sector 0 at offset 512) containing 128-byte directory slots
  const buf = Buffer.alloc(1024, 0);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(buf, 0);
  buf.writeUInt16LE(9, 30); // sectorShift = 9 (512 bytes)
  buf.writeInt32LE(0, 48); // firstDirSector = 0

  const writeDirEntry = (slotIdx, name) => {
    const off = 512 + slotIdx * 128;
    const utf16 = Buffer.from(name + '\0', 'utf16le');
    utf16.copy(buf, off);
    buf.writeUInt16LE(utf16.length, off + 64);
  };

  writeDirEntry(0, 'Root Entry');
  writeDirEntry(1, streamName);
  if (macroStream) {
    writeDirEntry(2, '_VBA_PROJECT_CUR');
  }
  return buf;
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

  async req(reqPath, { method = 'GET', body = null, headers = {}, omitCsrf = false } = {}) {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && !this.csrfToken && !omitCsrf) {
      await this.refreshCsrf();
    }
    const reqHeaders = { ...headers };
    if (this.cookie) reqHeaders.Cookie = this.cookie;
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && this.csrfToken && !omitCsrf) {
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

async function runTests() {
  console.log('========================================================================');
  console.log('🛡️  STS FINTECH - PHASE 2 STATEMENT UPLOAD VERIFICATION SUITE');
  console.log('========================================================================\n');

  const { baseUrl, close } = await startIsolatedTestServer(app, pool);
  const createdUserIds = [];

  try {
    const ts = Date.now();
    const clientA = new SessionClient(baseUrl);
    const clientB = new SessionClient(baseUrl);
    const unauthClient = new SessionClient(baseUrl);

    const regA = await clientA.register(`p2_user_a_${ts}@stsfintech.test`, 'StrongPass123!', 'Phase2 User A');
    assert.strictEqual(regA.status, 201);
    const userAId = regA.body.user.id;
    createdUserIds.push(userAId);

    const regB = await clientB.register(`p2_user_b_${ts}@stsfintech.test`, 'StrongPass123!', 'Phase2 User B');
    assert.strictEqual(regB.status, 201);
    const userBId = regB.body.user.id;
    createdUserIds.push(userBId);

    // -------------------------------------------------------------------------
    // TEST 1: Authentication & CSRF enforcement
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 1] Auth & CSRF boundaries...');
    assert.strictEqual((await unauthClient.req('/api/bank-accounts')).status, 401);
    assert.strictEqual((await unauthClient.req('/api/statements')).status, 401);
    const unauthUploadFd = new FormData();
    unauthUploadFd.append('files', new Blob([makeSyntheticPng()], { type: 'image/png' }), 'test.png');
    assert.strictEqual(
      (await unauthClient.req('/api/statements/upload', { method: 'POST', body: unauthUploadFd })).status,
      401
    );
    const noCsrfFd = new FormData();
    noCsrfFd.append('files', new Blob([makeSyntheticPng()], { type: 'image/png' }), 'test.png');
    assert.strictEqual(
      (await clientA.req('/api/statements/upload', { method: 'POST', body: noCsrfFd, omitCsrf: true })).status,
      403
    );
    console.log('  ✔ 401 unauthenticated and 403 missing CSRF enforced.');

    // -------------------------------------------------------------------------
    // TEST 2: External storage directory guard (must reject inside repos)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 2] External storage path safety guard...');
    const savedDir = process.env.STATEMENT_STORAGE_DIR;
    process.env.STATEMENT_STORAGE_DIR = path.resolve(__dirname, '..', 'uploads');
    assert.throws(() => getStatementStorageRoot(), /outside application repositories/);
    process.env.STATEMENT_STORAGE_DIR = savedDir;
    console.log('  ✔ Storage path inside repository strictly rejected.');

    // -------------------------------------------------------------------------
    // TEST 3: Bank Account CRUD (bank_name + last 4 digits only)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 3] Bank Account creation & last-4-only validation...');
    const badFullAcct = await clientA.req('/api/bank-accounts', {
      method: 'POST',
      body: { bankName: 'HDFC Bank', accountLast4: '1234', accountNumber: '123456789012' },
    });
    assert.strictEqual(badFullAcct.status, 400);
    assert.strictEqual(badFullAcct.body.error, 'FULL_ACCOUNT_NUMBER_NOT_ALLOWED');

    const badLast4 = await clientA.req('/api/bank-accounts', {
      method: 'POST',
      body: { bankName: 'HDFC Bank', accountLast4: '123456' },
    });
    assert.strictEqual(badLast4.status, 400);

    const acctRes = await clientA.req('/api/bank-accounts', {
      method: 'POST',
      body: { bankName: 'HDFC Bank', accountLast4: '4321', accountType: 'savings' },
    });
    assert.strictEqual(acctRes.status, 201);
    const bankAccountA = acctRes.body.data;
    assert.strictEqual(bankAccountA.accountLast4, '4321');

    // User B cannot use User A's bankAccountId
    const crossBankFd = new FormData();
    crossBankFd.append('bankAccountId', bankAccountA.id);
    crossBankFd.append('files', new Blob([makeSyntheticPng('CROSS_BANK')], { type: 'image/png' }), 'p.png');
    const crossBankRes = await clientB.req('/api/statements/upload', { method: 'POST', body: crossBankFd });
    assert.strictEqual(crossBankRes.status, 404);
    console.log('  ✔ Bank account last-4 enforcement & cross-tenant 404 verified.');

    // -------------------------------------------------------------------------
    // TEST 4: Multi-format upload + Photo Group + AES-256-GCM ciphertext check + Zero segregation writes
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 4] Multi-format upload, photo grouping & AES-256-GCM verification...');
    const csvMarker = 'SYNTHETIC_CSV_SECRET_MARKER_2026,1500.00';
    const csvBuf = Buffer.from(`Date,Narration,Debit,Credit,Balance\n01/11/2026,${csvMarker},1500.00,0,50000.00\n`, 'utf8');
    const pdfBuf = makeSyntheticPdf(2, 'SYNTHETIC_PDF_MARKER');
    const pngBuf = makeSyntheticPng('PAGE_ONE_PNG');
    const jpgBuf = makeSyntheticJpg('PAGE_TWO_JPG');
    const heicBuf = makeSyntheticHeic('SINGLE_HEIC');
    const xlsBuf = makeSyntheticOle2({ streamName: 'Workbook' });
    const xlsxBuf = makeSyntheticXlsx();

    const uploadFd = new FormData();
    uploadFd.append('bankAccountId', bankAccountA.id);
    uploadFd.append('files', new Blob([csvBuf], { type: 'text/csv' }), 'hdfc_nov.csv');
    uploadFd.append('files', new Blob([pdfBuf], { type: 'application/pdf' }), 'hdfc_dec.pdf');
    uploadFd.append('files', new Blob([pngBuf], { type: 'image/png' }), 'page1.png');
    uploadFd.append('files', new Blob([jpgBuf], { type: 'image/jpeg' }), 'page2.jpg');
    uploadFd.append('files', new Blob([heicBuf], { type: 'image/heic' }), 'receipt_stmt.heic');
    uploadFd.append('files', new Blob([xlsBuf], { type: 'application/vnd.ms-excel' }), 'legacy.xls');
    uploadFd.append('files', new Blob([xlsxBuf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'modern.xlsx');
    uploadFd.append(
      'statementGroups',
      JSON.stringify([
        { type: 'photo_group', label: 'Mobile Photo Statement', fileIndices: [2, 3] },
      ])
    );

    const upRes = await clientA.req('/api/statements/upload', { method: 'POST', body: uploadFd });
    assert.strictEqual(upRes.status, 202);
    assert.strictEqual(upRes.body.extractionAvailable, true);
    assert.match(upRes.body.message, /ready for deterministic extraction/i);
    assert.strictEqual(upRes.body.job.status, 'uploaded');
    assert.strictEqual(upRes.body.job.totalStatements, 6); // 2 photos grouped into 1 + 5 others
    assert.strictEqual(upRes.body.job.totalPages, 8); // 2-page PDF + 6 single pages

    const photoStmt = upRes.body.statements.find((s) => s.fileFormat === 'photo_group');
    assert.ok(photoStmt, 'Expected photo_group statement');
    assert.strictEqual(photoStmt.pageCount, 2);
    assert.strictEqual(photoStmt.pages.length, 2);

    // Ensure ZERO transactions were posted to segregation
    const segCount = await pool.query('SELECT COUNT(*)::int AS c FROM segregation WHERE user_id = $1;', [userAId]);
    assert.strictEqual(segCount.rows[0].c, 0, 'Upload-only phase must never write to segregation');

    // Verify response omits internal storage/IV/tag metadata
    const csvStmt = upRes.body.statements.find((s) => s.fileFormat === 'csv');
    assert.strictEqual(csvStmt.storage_rel_path, undefined);
    assert.strictEqual(csvStmt.encryption_iv, undefined);
    assert.strictEqual(csvStmt.encryption_tag, undefined);

    // Verify encrypted ciphertext on disk does NOT contain plaintext & decrypts identically
    const dbCsv = await pool.query(
      'SELECT storage_rel_path, encryption_iv, encryption_tag FROM statement_files WHERE id = $1;',
      [csvStmt.id]
    );
    const encFilePath = path.join(TEST_STORAGE_ROOT, dbCsv.rows[0].storage_rel_path);
    assert.ok(fs.existsSync(encFilePath), 'Encrypted file must exist outside repo');
    const diskBytes = fs.readFileSync(encFilePath);
    assert.ok(!diskBytes.toString('utf8').includes(csvMarker), 'Ciphertext on disk must not expose plaintext');
    const decryptedCsv = readAndDecryptBuffer({
      userId: userAId,
      storageRelPath: dbCsv.rows[0].storage_rel_path,
      encryptionIvHex: dbCsv.rows[0].encryption_iv,
      encryptionTagHex: dbCsv.rows[0].encryption_tag,
    });
    assert.ok(decryptedCsv.equals(csvBuf), 'AES-256-GCM decryption must match original CSV bytes');
    console.log('  ✔ All 7 formats + photo grouping + AES-256-GCM + zero segregation writes verified.');

    // -------------------------------------------------------------------------
    // TEST 5: Password-protected PDFs (R=3 & R=6, wrong & right, in-memory only)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 5] Password-protected PDFs (R=3 unlock + R=6 direct, never persisted)...');
    const r3Pass = 'SecretBank#2026';
    const r6Pass = 'ModernPdf#2026';
    const pdfR3 = makeSyntheticEncryptedPdfR3(r3Pass);
    const pdfR6 = makeSyntheticEncryptedPdfR6(r6Pass);

    // Upload R=3 without password -> needs_password / awaiting_password
    const lockedFd = new FormData();
    lockedFd.append('files', new Blob([pdfR3], { type: 'application/pdf' }), 'locked_r3.pdf');
    const lockedRes = await clientA.req('/api/statements/upload', { method: 'POST', body: lockedFd });
    assert.strictEqual(lockedRes.status, 202);
    assert.strictEqual(lockedRes.body.job.status, 'awaiting_password');
    const lockedStmtId = lockedRes.body.statements[0].id;
    const lockedJobId = lockedRes.body.job.id;
    assert.strictEqual(lockedRes.body.statements[0].status, 'needs_password');

    // Wrong password -> 422 INVALID_PDF_PASSWORD
    const wrongUnlock = await clientA.req(`/api/statements/${lockedStmtId}/unlock`, {
      method: 'POST',
      body: { password: 'WrongPassword!' },
    });
    assert.strictEqual(wrongUnlock.status, 422);
    assert.strictEqual(wrongUnlock.body.error, 'INVALID_PDF_PASSWORD');

    // Right password -> 200 & statement/job transition to 'uploaded'
    const rightUnlock = await clientA.req(`/api/statements/${lockedStmtId}/unlock`, {
      method: 'POST',
      body: { password: r3Pass },
    });
    assert.strictEqual(rightUnlock.status, 200);
    assert.strictEqual(rightUnlock.body.data.statement.status, 'uploaded');
    assert.strictEqual(rightUnlock.body.data.job.status, 'uploaded');

    // Upload R=6 with password in memory -> immediately 'uploaded'
    const r6Fd = new FormData();
    r6Fd.append('password', r6Pass);
    r6Fd.append('files', new Blob([pdfR6], { type: 'application/pdf' }), 'locked_r6.pdf');
    const r6Res = await clientA.req('/api/statements/upload', { method: 'POST', body: r6Fd });
    assert.strictEqual(r6Res.status, 202);
    assert.strictEqual(r6Res.body.job.status, 'uploaded');
    assert.strictEqual(r6Res.body.statements[0].status, 'uploaded');

    // Verify passwords are NOT persisted in DB tables
    const dbDumpCheck = await pool.query(
      `SELECT j::text AS jt, s::text AS st
       FROM import_jobs j
       JOIN statement_files s ON s.import_job_id = j.id
       WHERE j.user_id = $1;`,
      [userAId]
    );
    for (const row of dbDumpCheck.rows) {
      assert.ok(!row.jt.includes(r3Pass) && !row.jt.includes(r6Pass), 'Password must never persist in import_jobs');
      assert.ok(!row.st.includes(r3Pass) && !row.st.includes(r6Pass), 'Password must never persist in statement_files');
    }
    console.log('  ✔ Wrong password rejected (422), right password unlocked (R=3 & R=6), zero password persistence.');

    // -------------------------------------------------------------------------
    // TEST 6: Fake extensions & magic-byte spoofing rejection
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 6] Fake extensions & magic-byte rejection...');
    const fakeCases = [
      { name: 'png_as_pdf.pdf', buf: makeSyntheticPng('FAKE_PDF'), expected: 'FILE_TYPE_MISMATCH' },
      { name: 'text_as_pdf.pdf', buf: Buffer.from('Not a PDF file at all', 'utf8'), expected: 'INVALID_FILE_SIGNATURE' },
      { name: 'exe_as_csv.csv', buf: Buffer.from('MZ\x90\x00\x03\x00\x00\x00\x04\x00', 'latin1'), expected: 'INVALID_FILE_SIGNATURE' },
      { name: 'zip_as_xlsx.xlsx', buf: buildZipArchive([{ name: 'readme.txt', data: 'not excel' }]), expected: 'INVALID_FILE_SIGNATURE' },
      { name: 'ole_doc_as_xls.xls', buf: makeSyntheticOle2({ streamName: 'WordDocument' }), expected: 'INVALID_FILE_SIGNATURE' },
      { name: 'script.sh', buf: Buffer.from('#!/bin/sh\necho pwn', 'utf8'), expected: 'UNSUPPORTED_FILE_TYPE' },
    ];
    for (const fc of fakeCases) {
      const fd = new FormData();
      fd.append('files', new Blob([fc.buf]), fc.name);
      const r = await clientA.req('/api/statements/upload', { method: 'POST', body: fd });
      assert.strictEqual(r.status, 400, `Expected 400 for fake file ${fc.name}, got ${r.status}`);
      assert.strictEqual(r.body.error, fc.expected, `Expected ${fc.expected} for ${fc.name}, got ${r.body.error}`);
    }
    console.log('  ✔ All 6 fake-extension / magic-byte spoofing attempts rejected cleanly.');

    // -------------------------------------------------------------------------
    // TEST 7: Oversized (>25 MB) & too many pages (>120)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 7] Oversized file (>25 MB) & too many pages (>120)...');
    const oversizedBuf = Buffer.alloc(25 * 1024 * 1024 + 1024, 0x41);
    const overFd = new FormData();
    overFd.append('files', new Blob([oversizedBuf]), 'huge.csv');
    const overRes = await clientA.req('/api/statements/upload', { method: 'POST', body: overFd });
    assert.strictEqual(overRes.status, 413);
    assert.strictEqual(overRes.body.error, 'FILE_TOO_LARGE');

    const pdf125 = makeSyntheticPdf(125, 'TOO_MANY');
    const pdf125Fd = new FormData();
    pdf125Fd.append('files', new Blob([pdf125], { type: 'application/pdf' }), '125pages.pdf');
    const pdf125Res = await clientA.req('/api/statements/upload', { method: 'POST', body: pdf125Fd });
    assert.strictEqual(pdf125Res.status, 400);
    assert.strictEqual(pdf125Res.body.error, 'TOO_MANY_PAGES');

    const batch121Fd = new FormData();
    for (let i = 0; i < 121; i++) {
      batch121Fd.append('files', new Blob([makeSyntheticPng(`P_${i}`)], { type: 'image/png' }), `p_${i}.png`);
    }
    const batch121Res = await clientA.req('/api/statements/upload', { method: 'POST', body: batch121Fd });
    assert.strictEqual(batch121Res.status, 400);
    assert.strictEqual(batch121Res.body.error, 'TOO_MANY_PAGES');
    console.log('  ✔ 25 MB per-file cap and 120-page limit strictly enforced.');

    // -------------------------------------------------------------------------
    // TEST 8: Malicious Excel guards (ZIP bomb, XXE, VBA macros)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 8] Malicious Excel guards (ZIP bomb, XXE, macros)...');
    const maliciousExcelCases = [
      { name: 'bomb.xlsx', buf: makeSyntheticXlsx({ zipBomb: true }), expected: 'UNSAFE_ARCHIVE_BOMB' },
      { name: 'xxe.xlsx', buf: makeSyntheticXlsx({ xxe: true }), expected: 'UNSAFE_XML_ENTITY' },
      { name: 'macro.xlsx', buf: makeSyntheticXlsx({ includeMacro: true }), expected: 'UNSAFE_SPREADSHEET_MACRO' },
      { name: 'macro.xls', buf: makeSyntheticOle2({ streamName: 'Workbook', macroStream: true }), expected: 'UNSAFE_SPREADSHEET_MACRO' },
    ];
    for (const mc of maliciousExcelCases) {
      const fd = new FormData();
      fd.append('files', new Blob([mc.buf]), mc.name);
      const r = await clientA.req('/api/statements/upload', { method: 'POST', body: fd });
      assert.strictEqual(r.status, 400, `Expected 400 for ${mc.name}, got ${r.status}`);
      assert.strictEqual(r.body.error, mc.expected, `Expected ${mc.expected} for ${mc.name}, got ${r.body.error}`);
    }
    console.log('  ✔ ZIP bomb, XXE DOCTYPE/ENTITY, and VBA macros blocked.');

    // -------------------------------------------------------------------------
    // TEST 9: Duplicate file rejection (409)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 9] Duplicate file detection...');
    const dupFd = new FormData();
    dupFd.append('files', new Blob([csvBuf], { type: 'text/csv' }), 'hdfc_nov_copy.csv');
    const dupRes = await clientA.req('/api/statements/upload', { method: 'POST', body: dupFd });
    assert.strictEqual(dupRes.status, 409);
    assert.strictEqual(dupRes.body.error, 'DUPLICATE_STATEMENT_FILE');

    // User B CAN upload the same CSV independently (per-user SHA-256 isolation)
    const userBDupFd = new FormData();
    userBDupFd.append('files', new Blob([csvBuf], { type: 'text/csv' }), 'user_b_copy.csv');
    const userBDupRes = await clientB.req('/api/statements/upload', { method: 'POST', body: userBDupFd });
    assert.strictEqual(userBDupRes.status, 202);
    console.log('  ✔ Same-user duplicate rejected with 409; per-user SHA-256 isolation preserved.');

    // -------------------------------------------------------------------------
    // TEST 10: Cross-user isolation (404 on job ID & statement ID)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 10] Cross-user isolation (404 on another user job/statement)...');
    assert.strictEqual((await clientB.req(`/api/statements/${csvStmt.id}`)).status, 404);
    assert.strictEqual((await clientB.req(`/api/statements/${csvStmt.id}`, { method: 'DELETE' })).status, 404);
    assert.strictEqual(
      (await clientB.req(`/api/statements/${lockedStmtId}/unlock`, { method: 'POST', body: { password: r3Pass } })).status,
      404
    );
    assert.strictEqual((await clientB.req(`/api/statements/jobs/${lockedJobId}`)).status, 404);
    assert.strictEqual((await clientB.req(`/api/statements/jobs/${lockedJobId}/retry`, { method: 'POST', body: {} })).status, 404);
    console.log('  ✔ Cross-user access masked with 404 across all job and statement endpoints.');

    // -------------------------------------------------------------------------
    // TEST 11: Real job retry & configurable retention auto-expiry cleanup
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 11] Import job retry & retention auto-expiry deletion...');
    const retryRes = await clientA.req(`/api/statements/jobs/${lockedJobId}/retry`, {
      method: 'POST',
      body: { passwords: [r3Pass] },
    });
    assert.strictEqual(retryRes.status, 200);
    assert.strictEqual(retryRes.body.data.status, 'uploaded');
    assert.strictEqual(retryRes.body.data.retryCount, 1);

    // Force expiry of User B's statement to test purgeExpiredStatementFiles
    const userBStmtId = userBDupRes.body.statements[0].id;
    const dbB = await pool.query(
      'SELECT storage_rel_path FROM statement_files WHERE id = $1;',
      [userBStmtId]
    );
    const userBEncPath = path.join(TEST_STORAGE_ROOT, dbB.rows[0].storage_rel_path);
    assert.ok(fs.existsSync(userBEncPath));

    await pool.query(
      `UPDATE statement_files SET expires_at = NOW() - INTERVAL '5 minutes' WHERE id = $1;`,
      [userBStmtId]
    );
    await pool.query(
      `UPDATE statement_pages SET expires_at = NOW() - INTERVAL '5 minutes' WHERE statement_file_id = $1;`,
      [userBStmtId]
    );
    const purgeResult = await purgeExpiredStatementFiles(pool);
    assert.ok(purgeResult.purgedFiles >= 1 && purgeResult.purgedPages >= 1);
    assert.ok(!fs.existsSync(userBEncPath), 'Expired encrypted statement file must be deleted from disk');

    const getExpired = await clientA.req(`/api/statements/${csvStmt.id}`);
    assert.strictEqual(getExpired.status, 200);
    const getUserBExpired = await clientB.req(`/api/statements/${userBStmtId}`);
    assert.strictEqual(getUserBExpired.status, 200);
    assert.strictEqual(getUserBExpired.body.data.storageAvailable, false);
    console.log('  ✔ Job retry state transition and retention auto-expiry verified.');

    // -------------------------------------------------------------------------
    // TEST 12: Dedicated upload rate limit (429)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 12] Dedicated upload rate limit enforcement (429)...');
    const rlApp = express();
    rlApp.use(express.json());
    rlApp.use((req, _res, next) => {
      req.session = { userId: userAId };
      next();
    });
    rlApp.use('/api/statements', createStatementsRouter({ uploadMaxPerWindow: 2 }));
    const rlServer = http.createServer(rlApp);
    await new Promise((r) => rlServer.listen(0, '127.0.0.1', r));
    try {
      const rlBase = `http://127.0.0.1:${rlServer.address().port}`;
      for (let i = 0; i < 2; i++) {
        const fd = new FormData();
        fd.append('files', new Blob([makeSyntheticPng(`RL_${i}`)], { type: 'image/png' }), `rl_${i}.png`);
        const r = await fetch(`${rlBase}/api/statements/upload`, { method: 'POST', body: fd });
        assert.strictEqual(r.status, 202);
      }
      const fd3 = new FormData();
      fd3.append('files', new Blob([makeSyntheticPng('RL_3')], { type: 'image/png' }), 'rl_3.png');
      const r3 = await fetch(`${rlBase}/api/statements/upload`, { method: 'POST', body: fd3 });
      assert.strictEqual(r3.status, 429);
      const j3 = await r3.json();
      assert.strictEqual(j3.error, 'UPLOAD_RATE_LIMIT_EXCEEDED');
    } finally {
      rlServer.closeAllConnections?.();
      await new Promise((r) => rlServer.close(r));
    }
    console.log('  ✔ Dedicated upload rate limiter triggers 429 UPLOAD_RATE_LIMIT_EXCEEDED.');

    // -------------------------------------------------------------------------
    // TEST 13: Statement deletion removes encrypted files from disk
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 13] Statement delete cleans up encrypted storage files...');
    const delRes = await clientA.req(`/api/statements/${csvStmt.id}`, { method: 'DELETE' });
    assert.strictEqual(delRes.status, 200);
    assert.ok(!fs.existsSync(encFilePath), 'Deleted statement encrypted file must be unlinked from disk');
    console.log('  ✔ Encrypted storage file unlinked on DELETE /api/statements/:id.');

    console.log('\n========================================================================');
    console.log('🎉 ALL 13 PHASE 2 STATEMENT UPLOAD TESTS PASSED 100%!');
    console.log('========================================================================\n');
  } finally {
    if (createdUserIds.length > 0) {
      await pool.query('DELETE FROM statement_files WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM import_jobs WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM bank_accounts WHERE user_id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
      await pool.query("DELETE FROM user_sessions WHERE (sess->>'userId') = ANY($1::text[]);", [createdUserIds.map(String)]).catch(() => {});
      await pool.query('DELETE FROM users WHERE id = ANY($1::int[]);', [createdUserIds]).catch(() => {});
    }
    fs.rmSync(TEST_STORAGE_ROOT, { recursive: true, force: true });
    await close();
    await pool.end().catch(() => {});
  }
}

runTests().catch((err) => {
  console.error('\n❌ PHASE 2 STATEMENT UPLOAD TEST FAILED:', err);
  process.exitCode = 1;
});
