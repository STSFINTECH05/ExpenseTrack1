#!/usr/bin/env node
'use strict';

/**
 * STS FINTECH PRIVATE LIMITED
 * Phase 3C Universal Statement Layout Stress-Set Verification (12 files)
 *
 * Runs the Python extraction microservice + Node 4-tier accuracy gate over
 * ~/sts_samples/layout_stress/STS_Layout_Stress_Set (if present on disk) and
 * verifies:
 *   - Exact row counts & zero cell mismatches against truth CSVs for L1..L10
 *   - L1, L3, L9 => 'verified' (L1 & L9 with derived opening note; L3 printed opening+closing)
 *   - L2, L4, L5, L6, L7, L8, L10 => 'chain_verified' (tailIndependentlyVerified=false)
 *   - N2 => 'not_verifiable' (no balance column)
 *   - N1 => rejected cleanly with LAYOUT_NOT_RECOGNISED
 */

const assert = require('assert');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const STRESS_DIR = path.join(os.homedir(), 'sts_samples', 'layout_stress', 'STS_Layout_Stress_Set');
const PYTHON_REPO_DIR = path.resolve(__dirname, '../../STS-Fintech-AI-Financial-Intelligence');
const PYTHON_BIN = path.join(PYTHON_REPO_DIR, '.venv', 'bin', 'python');
const EPHEMERAL_HMAC_KEY = crypto.randomBytes(32).toString('hex');

process.env.STS_AI_MICROSERVICE_KEY = EPHEMERAL_HMAC_KEY;

const { evaluateStatementAccuracy } = require('../services/statementAccuracyGate.service');

const EXPECTED_STATUS_BY_LAYOUT = {
  L1: 'verified',
  L2: 'chain_verified',
  L3: 'verified',
  L4: 'chain_verified',
  L5: 'chain_verified',
  L6: 'chain_verified',
  L7: 'chain_verified',
  L8: 'chain_verified',
  L9: 'verified',
  L10: 'chain_verified',
  N1: 'rejected',
  N2: 'not_verifiable',
};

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

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function loadTruthCsv(truthPath) {
  if (!fs.existsSync(truthPath)) return null;
  const lines = fs.readFileSync(truthPath, 'utf8').trim().split(/\r?\n/);
  const headers = parseCsvLine(lines[0]);
  return lines.slice(1).filter(Boolean).map((line) => {
    const vals = parseCsvLine(line);
    const obj = {};
    headers.forEach((h, i) => {
      obj[h] = vals[i] || '';
    });
    return obj;
  });
}

function normWs(str) {
  return String(str || '').replace(/\s+/g, ' ').trim();
}

function normDec(val) {
  if (val === null || val === undefined || String(val).trim() === '') return '';
  return Number(val).toFixed(2);
}

async function runStressTableSuite() {
  if (!fs.existsSync(path.join(STRESS_DIR, 'manifest.json'))) {
    console.log(`⏭️  Skipping external stress table suite: ${STRESS_DIR} not found on disk.`);
    return;
  }

  const pyPort = await findFreePort();
  const pyService = await startEphemeralPythonService(pyPort);
  process.env.STS_AI_MICROSERVICE_URL = pyService.baseUrl;
  const { extractStatementViaService } = require('../services/aiMicroserviceClient.service');

  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(STRESS_DIR, 'manifest.json'), 'utf8'));
    assert.strictEqual(manifest.length, 12, 'Expected 12 stress-set files in manifest.json');

    console.log('FILE'.padEnd(40) + ' | ' + 'ROWS'.padEnd(8) + ' | MISM | ' + 'STATUS'.padEnd(15) + ' | ' + 'OPEN OK'.padEnd(16) + ' | ' + 'CLOSE OK'.padEnd(16) + ' | NOTES');
    console.log('-'.repeat(145));

    for (const item of manifest) {
      const { file: fname, layout, rows: expectedRows, opening, closing } = item;
      const ext = fname.split('.').pop().toLowerCase();
      let fpath = null;
      for (const sub of ['pdf', 'data', 'negative']) {
        const cand = path.join(STRESS_DIR, sub, fname);
        if (fs.existsSync(cand)) {
          fpath = cand;
          break;
        }
      }
      assert.ok(fpath, `Missing stress file ${fname}`);
      const buf = fs.readFileSync(fpath);
      const layoutCode = String(layout || '').split('_')[0];
      const expectedStatus = EXPECTED_STATUS_BY_LAYOUT[layoutCode];
      assert.ok(expectedStatus, `No expected gate status configured for ${layout}`);

      const pyResp = await extractStatementViaService({
        fileBuffer: buf,
        fileFormat: ext,
        password: null,
      });

      if (!pyResp.success) {
        assert.strictEqual(expectedStatus, 'rejected', `Unexpected rejection for ${fname}: ${pyResp.message}`);
        assert.strictEqual(pyResp.error, 'LAYOUT_NOT_RECOGNISED', `Expected LAYOUT_NOT_RECOGNISED for ${fname}`);
        assert.strictEqual(expectedRows, 0);
        const cands = pyResp.details?.details?.candidate_headers;
        assert.ok(Array.isArray(cands), 'candidate_headers must be a list');
        console.log(
          `${fname.padEnd(40)} | ${`0/${expectedRows}`.padEnd(8)} | ${'N/A'.padEnd(4)} | ${'rejected'.padEnd(15)} | ${'NO (none)'.padEnd(16)} | ${'NO (none)'.padEnd(16)} | ${pyResp.error}; candidates=${cands.length}`
        );
        continue;
      }

      const pyData = pyResp.data;
      const gate = evaluateStatementAccuracy({
        rows: pyData.rows || [],
        metadata: pyData.metadata || {},
      });

      assert.strictEqual(
        gate.rowCountExtracted,
        expectedRows,
        `${fname}: expected ${expectedRows} rows, got ${gate.rowCountExtracted}`
      );
      assert.strictEqual(
        gate.reconciliationStatus,
        expectedStatus,
        `${fname} (${layout}): expected gate status ${expectedStatus}, got ${gate.reconciliationStatus}`
      );

      let mismatches = 0;
      const truth = loadTruthCsv(path.join(STRESS_DIR, 'truth', `${layout}.csv`));
      if (truth) {
        assert.strictEqual(pyData.rows.length, truth.length);
        const checkBal = layoutCode !== 'N2';
        for (let i = 0; i < truth.length; i++) {
          const r = pyData.rows[i];
          const t = truth[i];
          const rDeb = r.direction === 'debit' ? r.amount_str : '';
          const rCred = r.direction === 'credit' ? r.amount_str : '';
          if (
            (r.txn_date || '') !== (t.date || '') ||
            normWs(r.raw_description) !== normWs(t.narration) ||
            normDec(rDeb) !== normDec(t.debit) ||
            normDec(rCred) !== normDec(t.credit) ||
            (checkBal && normDec(r.balance_after_str) !== normDec(t.balance))
          ) {
            mismatches++;
          }
        }
        assert.strictEqual(mismatches, 0, `${fname}: ${mismatches} truth comparison mismatch(es)`);
      }

      if (expectedStatus === 'verified') {
        assert.strictEqual(gate.closingSource, 'printed');
        assert.strictEqual(gate.tailIndependentlyVerified, true);
        if (gate.openingSource === 'derived') {
          assert.strictEqual(gate.openingVerificationNote, 'first row amount not independently confirmed');
        }
      } else if (expectedStatus === 'chain_verified') {
        assert.strictEqual(gate.tailIndependentlyVerified, false);
        assert.strictEqual(gate.tailVerificationNote, 'tail not independently verified');
      } else if (expectedStatus === 'not_verifiable') {
        assert.strictEqual(gate.reconciliationDetails.checks.running_balance_continuity.status, 'not_verifiable');
      }

      const expOpen = normDec(opening);
      const expClose = normDec(closing);
      const actOpen = normDec(gate.openingBalanceDecimal);
      const actClose = normDec(gate.closingBalanceDecimal);
      if (expectedStatus !== 'not_verifiable') {
        if (expOpen) assert.strictEqual(actOpen, expOpen, `${fname}: opening mismatch`);
        if (expClose) assert.strictEqual(actClose, expClose, `${fname}: closing mismatch`);
      }

      const openOk = actOpen && expOpen && actOpen === expOpen ? `YES (${gate.openingSource})` : `N/A (${gate.openingSource})`;
      const closeOk = actClose && expClose && actClose === expClose ? `YES (${gate.closingSource})` : `N/A (${gate.closingSource})`;
      const notes = [
        `method=${pyData.extraction_method}`,
        gate.openingVerificationNote,
        gate.tailVerificationNote,
      ]
        .filter(Boolean)
        .join('; ');

      console.log(
        `${fname.padEnd(40)} | ${`${gate.rowCountExtracted}/${expectedRows}`.padEnd(8)} | ${String(mismatches).padEnd(4)} | ${gate.reconciliationStatus.padEnd(15)} | ${openOk.padEnd(16)} | ${closeOk.padEnd(16)} | ${notes}`
      );
    }

    console.log('\n🎉 ALL 12 STRESS-SET FILES PASSED REVISED 4-TIER GATE VERIFICATION!');
  } finally {
    await pyService.stop();
  }
}

runStressTableSuite().catch((err) => {
  console.error('\n❌ PHASE 3C STRESS TABLE TEST FAILED:', err);
  process.exitCode = 1;
});
