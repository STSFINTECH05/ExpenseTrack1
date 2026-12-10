/**
 * STS FINTECH PRIVATE LIMITED
 * Phase 2.7: Human-in-the-Loop Personal Category Suggestion Test Suite
 *
 * Hermetic unit & HTTP integration tests verifying:
 * 1. classifyPersonalTransaction HMAC-SHA256 signing, 4-field allowlist, and 2500ms interactive timeout
 * 2. Defense-in-depth PII stripping (emails, UPI VPAs, phones, cards, accounts; zero userId/wallet leakage)
 * 3. V1 (11-class) and V2.2 (19-class) canonical category mapping + strict direction mismatch rejection
 * 4. HTTP 200 graceful degradation on offline microservice, timeout, HTTP 5xx, missing key, and ABSTAIN/NOT_EVALUATED
 * 5. Invariant requiresManualConfirmation === true & INTERNAL_RANKING_ONLY semantics
 * 6. Input validation (400) and session authentication enforcement (401)
 */

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const pool = require('../db');
const aiMicroserviceClient = require('../services/aiMicroserviceClient.service');
const aiMicroserviceRoutes = require('../routes/aiMicroservice.routes');

const TEST_HMAC_SECRET = 'test_hmac_secret_key_for_phase_2_7_must_be_at_least_32_chars';

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✔ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✘ ${name}`);
    console.error(`    ${err.stack || err.message}`);
  }
}

function buildTestApp() {
  const app = express();
  app.use(express.json());
  // Test-only session injector: when x-test-user-id header is provided, simulate authenticated session;
  // omit the header to test real 401 rejection from authenticate middleware.
  app.use((req, _res, next) => {
    const testUserId = req.get('x-test-user-id');
    if (testUserId) {
      req.session = { userId: Number(testUserId) };
    }
    next();
  });
  app.use('/api/ai/microservice', aiMicroserviceRoutes);
  return app;
}

async function startServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function main() {
  console.log('========================================================================');
  console.log('🛡️  STS FINTECH - PHASE 2.7 CATEGORY SUGGESTION TEST SUITE');
  console.log('========================================================================\n');

  const originalFetch = global.fetch;
  const originalPoolQuery = pool.query.bind(pool);
  const originalEnv = {
    STS_AI_MICROSERVICE_URL: process.env.STS_AI_MICROSERVICE_URL,
    STS_AI_MICROSERVICE_KEY: process.env.STS_AI_MICROSERVICE_KEY,
    STS_AI_MICROSERVICE_TIMEOUT_MS: process.env.STS_AI_MICROSERVICE_TIMEOUT_MS,
  };

  const restoreEnv = () => {
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  let testServer = null;
  let testBaseUrl = null;

  try {
    // Mock pool.query for session lookup in authenticate.js
    pool.query = async (sql, params) => {
      if (typeof sql === 'string' && sql.includes('FROM users')) {
        return {
          rows: [
            {
              id: params?.[0] || 42,
              name: 'Phase 2.7 Test User',
              email: 'test@stsfintech.local',
              role: 'finance_member',
            },
          ],
        };
      }
      return { rows: [] };
    };

    const app = buildTestApp();
    const started = await startServer(app);
    testServer = started.server;
    testBaseUrl = started.baseUrl;

    // Helper using originalFetch to hit our local Express test server while global.fetch mocks Python ML
    const callRoute = async (path, { method = 'POST', body, authenticated = true } = {}) => {
      const headers = { 'Content-Type': 'application/json' };
      if (authenticated) {
        headers['x-test-user-id'] = '42';
      }
      const res = await originalFetch(`${testBaseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const json = await res.json();
      return { status: res.status, json };
    };

    // -----------------------------------------------------------------------
    // 1. Client HMAC Signing, 4-Field Allowlist, and 2500ms Timeout
    // -----------------------------------------------------------------------
    await runTest('Client: classifyPersonalTransaction sends HMAC-SHA256 headers and 4-field allowlist', async () => {
      process.env.STS_AI_MICROSERVICE_URL = 'http://127.0.0.1:8000';
      process.env.STS_AI_MICROSERVICE_KEY = TEST_HMAC_SECRET;

      let capturedUrl = null;
      let capturedOptions = null;

      global.fetch = async (url, opts) => {
        capturedUrl = url;
        capturedOptions = opts;
        return new Response(
          JSON.stringify({
            status: 'SUCCESS',
            category: 'Infrastructure & Cloud',
            ranking_score: 0.91,
            score_semantics: 'INTERNAL_RANKING_ONLY',
            requires_manual_confirmation: true,
            abstention_reason: null,
            model_version: 'personal_finance_bundle_v1_candidate',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const result = await aiMicroserviceClient.classifyPersonalTransaction({
        description: 'AWS Cloud GPU Compute',
        amount_inr: 4500,
        transaction_direction: 'expense',
        transaction_date: '2026-12-01',
        userId: 999,
        associated_wallet: 'HDFC Corporate Account',
      });

      assert.strictEqual(result.success, true);
      assert.strictEqual(capturedUrl, 'http://127.0.0.1:8000/internal/v1/personal/classify');
      assert.strictEqual(capturedOptions.method, 'POST');
      assert.strictEqual(aiMicroserviceClient.PERSONAL_CLASSIFY_TIMEOUT_MS, 2500);

      const parsedBody = JSON.parse(capturedOptions.body);
      assert.deepStrictEqual(Object.keys(parsedBody).sort(), [
        'amount_inr',
        'description',
        'transaction_date',
        'transaction_direction',
      ]);
      assert.strictEqual(parsedBody.userId, undefined);
      assert.strictEqual(parsedBody.associated_wallet, undefined);

      // Verify exact canonical HMAC-SHA256 signature against wire bytes
      const ts = capturedOptions.headers['X-STS-Timestamp'];
      const nonce = capturedOptions.headers['X-STS-Nonce'];
      const sig = capturedOptions.headers['X-STS-Signature'];
      assert.ok(ts && nonce && sig);

      const bodySha = crypto
        .createHash('sha256')
        .update(Buffer.from(capturedOptions.body, 'utf8'))
        .digest('hex');
      const canonical = ['POST', '/internal/v1/personal/classify', ts, nonce, bodySha].join('\n');
      const expectedSig = crypto
        .createHmac('sha256', TEST_HMAC_SECRET)
        .update(canonical, 'utf8')
        .digest('hex');
      assert.strictEqual(sig, expectedSig);
    });

    await runTest('Client: classifyPersonalTransaction returns REQUEST_TIMEOUT cleanly on timeout abort', async () => {
      process.env.STS_AI_MICROSERVICE_URL = 'http://127.0.0.1:8000';
      process.env.STS_AI_MICROSERVICE_KEY = TEST_HMAC_SECRET;

      global.fetch = async () => {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      };

      const result = await aiMicroserviceClient.classifyPersonalTransaction({
        description: 'AWS Cloud GPU Compute',
        amount_inr: 4500,
        transaction_direction: 'expense',
        transaction_date: '2026-12-01',
      });

      assert.strictEqual(result.success, false);
      assert.strictEqual(result.error, 'REQUEST_TIMEOUT');
      assert.strictEqual(result.statusCode, 504);
    });

    // -----------------------------------------------------------------------
    // 2. PII Stripping (Route & Helper)
    // -----------------------------------------------------------------------
    await runTest('Security: defense-in-depth PII stripping redacts email, UPI, phone, card, and account before ML call', async () => {
      process.env.STS_AI_MICROSERVICE_URL = 'http://127.0.0.1:8000';
      process.env.STS_AI_MICROSERVICE_KEY = TEST_HMAC_SECRET;

      let forwardedBody = null;
      global.fetch = async (_url, opts) => {
        forwardedBody = JSON.parse(opts.body);
        return new Response(
          JSON.stringify({
            status: 'SUCCESS',
            category: 'Utilities & Bills',
            ranking_score: 0.88,
            score_semantics: 'INTERNAL_RANKING_ONLY',
            requires_manual_confirmation: true,
            model_version: 'personal_finance_bundle_v1_candidate',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const res = await callRoute('/api/ai/microservice/suggest-category', {
        body: {
          description:
            'Electricity bill paid to bescom@okaxis by john.doe@example.com phone +91 9876543210 card ending 4321 acc 123456789012',
          amount_inr: 2450,
          transaction_direction: 'expense',
          transaction_date: '2026-12-01',
          userId: 42,
          associated_wallet: 'HDFC Corporate Account',
        },
      });

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.json.status, 'SUCCESS');
      assert.ok(forwardedBody);
      assert.strictEqual(forwardedBody.userId, undefined);
      assert.strictEqual(forwardedBody.associated_wallet, undefined);
      assert.ok(!forwardedBody.description.includes('bescom@okaxis'));
      assert.ok(!forwardedBody.description.includes('john.doe@example.com'));
      assert.ok(!forwardedBody.description.includes('9876543210'));
      assert.ok(!forwardedBody.description.includes('4321'));
      assert.ok(!forwardedBody.description.includes('123456789012'));
      assert.ok(forwardedBody.description.includes('[UPI]'));
      assert.ok(forwardedBody.description.includes('[EMAIL]'));
      assert.ok(forwardedBody.description.includes('[PHONE]'));
      assert.ok(forwardedBody.description.includes('[CARD]'));
      assert.ok(forwardedBody.description.includes('[ACCT]'));
    });

    // -----------------------------------------------------------------------
    // 3. V1 (11-Class) & V2.2 (19-Class) Mapping + Direction Mismatch Guard
    // -----------------------------------------------------------------------
    await runTest('Mapping: supports all V1 (11-class) and V2.2 (19-class) categories with whitelist fallback', async () => {
      const { mapCategoryForFrontend, FRONTEND_CATEGORY_OPTIONS } = aiMicroserviceRoutes._helpers;

      // V1 exact checks
      assert.deepStrictEqual(mapCategoryForFrontend('Consulting', 'income'), {
        category: 'Consulting',
        directionMismatch: false,
      });
      assert.deepStrictEqual(mapCategoryForFrontend('Infrastructure & Cloud', 'expense'), {
        category: 'Infrastructure & Cloud',
        directionMismatch: false,
      });

      // V2.2 canonical income -> UI checks
      const v2IncomeCases = [
        ['Freelance & Consulting', 'Consulting'],
        ['Investment Returns', 'Investment & Yield'],
        ['Business Income', 'Retainer'],
        ['Rental Income', 'Retainer'],
        ['Salary', 'Payroll & Salaries'],
        ['Other Income', 'General'],
      ];
      for (const [raw, expected] of v2IncomeCases) {
        const mapped = mapCategoryForFrontend(raw, 'income');
        assert.strictEqual(mapped.directionMismatch, false);
        assert.strictEqual(mapped.category, expected);
        assert.ok(FRONTEND_CATEGORY_OPTIONS.includes(mapped.category));
      }

      // V2.2 canonical expense -> UI checks
      const v2ExpenseCases = [
        ['Subscriptions', 'Software Subscription'],
        ['Housing', 'House Rent'],
        ['Utilities', 'Utilities & Bills'],
        ['Transportation', 'Operations & Travel'],
        ['Travel', 'Operations & Travel'],
        ['Financial Services', 'Legal & Compliance'],
        ['Food & Dining', 'Food & Dining'],
        ['Groceries', 'Food & Dining'],
        ['Shopping', 'Shopping'],
        ['Entertainment', 'General'],
        ['Healthcare', 'General'],
        ['Education', 'General'],
        ['Other Expenses', 'General'],
      ];
      for (const [raw, expected] of v2ExpenseCases) {
        const mapped = mapCategoryForFrontend(raw, 'expense');
        assert.strictEqual(mapped.directionMismatch, false);
        assert.strictEqual(mapped.category, expected);
        assert.ok(FRONTEND_CATEGORY_OPTIONS.includes(mapped.category));
      }

      // Unknown category falls back to 'General'
      assert.deepStrictEqual(mapCategoryForFrontend('Experimental Future Label', 'expense'), {
        category: 'General',
        directionMismatch: false,
      });
    });

    await runTest('Mapping: rejects opposite-direction categories via DIRECTION_MISMATCH abstention', async () => {
      process.env.STS_AI_MICROSERVICE_URL = 'http://127.0.0.1:8000';
      process.env.STS_AI_MICROSERVICE_KEY = TEST_HMAC_SECRET;

      // Income form receiving an expense category from upstream
      global.fetch = async () =>
        new Response(
          JSON.stringify({
            status: 'SUCCESS',
            category: 'Office Rent',
            ranking_score: 0.82,
            requires_manual_confirmation: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );

      const incRes = await callRoute('/api/ai/microservice/suggest-category', {
        body: {
          description: 'Client payment',
          amount_inr: 50000,
          type: 'fixed_income',
          transaction_date: '2026-12-01',
        },
      });
      assert.strictEqual(incRes.status, 200);
      assert.strictEqual(incRes.json.status, 'ABSTAIN');
      assert.strictEqual(incRes.json.abstentionReason, 'DIRECTION_MISMATCH');
      assert.strictEqual(incRes.json.suggestion, null);

      // Expense form receiving an income category from upstream
      global.fetch = async () =>
        new Response(
          JSON.stringify({
            status: 'SUCCESS',
            category: 'Salary',
            ranking_score: 0.85,
            requires_manual_confirmation: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );

      const expRes = await callRoute('/api/ai/microservice/suggest-category', {
        body: {
          description: 'Office expense',
          amount_inr: 1200,
          type: 'additional_expense',
          transaction_date: '2026-12-01',
        },
      });
      assert.strictEqual(expRes.status, 200);
      assert.strictEqual(expRes.json.status, 'ABSTAIN');
      assert.strictEqual(expRes.json.abstentionReason, 'DIRECTION_MISMATCH');
      assert.strictEqual(expRes.json.suggestion, null);
    });

    // -----------------------------------------------------------------------
    // 4. HTTP 200 Graceful Degradation & Manual Confirmation Invariant
    // -----------------------------------------------------------------------
    await runTest('Graceful Degradation: returns HTTP 200 UNAVAILABLE when Python service is offline, timed out, 5xx, or unconfigured', async () => {
      process.env.STS_AI_MICROSERVICE_URL = 'http://127.0.0.1:8000';
      process.env.STS_AI_MICROSERVICE_KEY = TEST_HMAC_SECRET;

      // Offline / ECONNREFUSED
      global.fetch = async () => {
        const err = new Error('connect ECONNREFUSED 127.0.0.1:8000');
        err.code = 'ECONNREFUSED';
        throw err;
      };
      const offlineRes = await callRoute('/api/ai/microservice/suggest-category', {
        body: { description: 'AWS Billing', amount_inr: 1500, transaction_direction: 'expense' },
      });
      assert.strictEqual(offlineRes.status, 200);
      assert.deepStrictEqual(offlineRes.json, {
        success: true,
        status: 'UNAVAILABLE',
        suggestion: null,
      });

      // Timeout
      global.fetch = async () => {
        const err = new Error('Request timed out');
        err.name = 'TimeoutError';
        throw err;
      };
      const timeoutRes = await callRoute('/api/ai/microservice/suggest-category', {
        body: { description: 'AWS Billing', amount_inr: 1500, transaction_direction: 'expense' },
      });
      assert.strictEqual(timeoutRes.status, 200);
      assert.deepStrictEqual(timeoutRes.json, {
        success: true,
        status: 'UNAVAILABLE',
        suggestion: null,
      });

      // Upstream 503
      global.fetch = async () =>
        new Response(JSON.stringify({ detail: 'Model loading' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      const err5xxRes = await callRoute('/api/ai/microservice/suggest-category', {
        body: { description: 'AWS Billing', amount_inr: 1500, transaction_direction: 'expense' },
      });
      assert.strictEqual(err5xxRes.status, 200);
      assert.deepStrictEqual(err5xxRes.json, {
        success: true,
        status: 'UNAVAILABLE',
        suggestion: null,
      });

      // Missing STS_AI_MICROSERVICE_KEY
      delete process.env.STS_AI_MICROSERVICE_KEY;
      const missingKeyRes = await callRoute('/api/ai/microservice/suggest-category', {
        body: { description: 'AWS Billing', amount_inr: 1500, transaction_direction: 'expense' },
      });
      assert.strictEqual(missingKeyRes.status, 200);
      assert.deepStrictEqual(missingKeyRes.json, {
        success: true,
        status: 'UNAVAILABLE',
        suggestion: null,
      });
    });

    await runTest('Graceful Degradation & Invariant: forwards ABSTAIN/NOT_EVALUATED cleanly and enforces requiresManualConfirmation === true', async () => {
      process.env.STS_AI_MICROSERVICE_URL = 'http://127.0.0.1:8000';
      process.env.STS_AI_MICROSERVICE_KEY = TEST_HMAC_SECRET;

      global.fetch = async () =>
        new Response(
          JSON.stringify({
            status: 'ABSTAIN',
            category: null,
            ranking_score: null,
            score_semantics: 'INTERNAL_RANKING_ONLY',
            requires_manual_confirmation: true,
            abstention_reason: 'UNSUPPORTED_INCOME_SALARY',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );

      const abstainRes = await callRoute('/api/ai/microservice/suggest-category', {
        body: { description: 'Monthly salary credit', amount_inr: 90000, transaction_direction: 'income' },
      });
      assert.strictEqual(abstainRes.status, 200);
      assert.deepStrictEqual(abstainRes.json, {
        success: true,
        status: 'ABSTAIN',
        abstentionReason: 'UNSUPPORTED_INCOME_SALARY',
        suggestion: null,
      });

      // Even if upstream omits or tries false on requires_manual_confirmation, route enforces true
      global.fetch = async () =>
        new Response(
          JSON.stringify({
            status: 'SUCCESS',
            category: 'Subscriptions',
            ranking_score: 0.93,
            requires_manual_confirmation: false,
            model_version: 'personal_finance_bundle_v1_candidate',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );

      const successRes = await callRoute('/api/ai/microservice/suggest-category', {
        body: { description: 'Figma Pro monthly plan', amount_inr: 1200, transaction_direction: 'expense' },
      });
      assert.strictEqual(successRes.status, 200);
      assert.strictEqual(successRes.json.status, 'SUCCESS');
      assert.strictEqual(successRes.json.suggestion.category, 'Software Subscription');
      assert.strictEqual(successRes.json.suggestion.rawCategory, 'Subscriptions');
      assert.strictEqual(successRes.json.suggestion.scoreSemantics, 'INTERNAL_RANKING_ONLY');
      assert.strictEqual(successRes.json.suggestion.requiresManualConfirmation, true);
    });

    // -----------------------------------------------------------------------
    // 5. Auth (401) & Validation (400)
    // -----------------------------------------------------------------------
    await runTest('Security & Validation: rejects unauthenticated calls with 401 and invalid payloads with 400', async () => {
      const unauthRes = await callRoute('/api/ai/microservice/suggest-category', {
        authenticated: false,
        body: { description: 'AWS Cloud', amount_inr: 500, transaction_direction: 'expense' },
      });
      assert.strictEqual(unauthRes.status, 401);

      const emptyDescRes = await callRoute('/api/ai/microservice/suggest-category', {
        body: { description: '   ', amount_inr: 500, transaction_direction: 'expense' },
      });
      assert.strictEqual(emptyDescRes.status, 400);

      const negAmountRes = await callRoute('/api/ai/microservice/suggest-category', {
        body: { description: 'AWS Cloud', amount_inr: -50, transaction_direction: 'expense' },
      });
      assert.strictEqual(negAmountRes.status, 400);

      const badDirRes = await callRoute('/api/ai/microservice/suggest-category', {
        body: { description: 'AWS Cloud', amount_inr: 500, transaction_direction: 'transfer' },
      });
      assert.strictEqual(badDirRes.status, 400);

      const badDateRes = await callRoute('/api/ai/microservice/suggest-category', {
        body: {
          description: 'AWS Cloud',
          amount_inr: 500,
          transaction_direction: 'expense',
          transaction_date: '2026-02-30',
        },
      });
      assert.strictEqual(badDateRes.status, 400);
    });
  } finally {
    global.fetch = originalFetch;
    pool.query = originalPoolQuery;
    restoreEnv();
    if (testServer) {
      await new Promise((resolve) => testServer.close(resolve));
    }
    await pool.end();
  }

  console.log('\n========================================================================');
  console.log(`SUMMARY: ${passed} passed, ${failed} failed`);
  console.log('========================================================================');
  if (failed > 0) process.exit(1);
}

main().catch(async (err) => {
  console.error('Fatal test suite error:', err);
  try {
    await pool.end();
  } catch (_e) {}
  process.exit(1);
});
