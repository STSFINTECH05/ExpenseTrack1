/**
 * STS FINTECH PRIVATE LIMITED
 * Phase 3.2: User-Scoped Confirmed Merchant Memory + ML Hybrid Category Suggestion Test Suite
 *
 * Verifies:
 * 1. Tier-1 majority consensus (>= 60%) returns source: 'personal_history' without calling Python ML
 * 2. Single exact historical match with zero conflict returns source: 'personal_history'
 * 3. Ambiguous / tied historical categories fall through seamlessly to Tier-2 Python ML (source: 'ml_microservice')
 * 4. Opposite-direction historical entries are ignored (income vs expense isolation)
 * 5. Strict cross-user isolation: User B never sees User A's confirmed merchant history
 * 6. SQL safety: queries strictly `segregation` with `WHERE user_id = $1`, never `finance_records`, zero IDs/wallets projected
 * 7. DB-error fail-open: transient PostgreSQL errors safely fall through to Tier-2 Python ML
 * 8. Offline resilience: Tier-1 personal_history succeeds even when Python ML is stopped/unconfigured
 * 9. Invariant requiresManualConfirmation === true across both personal_history and ml_microservice
 */

const assert = require('assert');
const http = require('http');
const express = require('express');
const pool = require('../db');
const aiMicroserviceRoutes = require('../routes/aiMicroservice.routes');

const TEST_HMAC_SECRET = 'test_hmac_secret_key_for_phase_3_2_must_be_at_least_32_chars';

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
  console.log('🛡️  STS FINTECH - PHASE 3.2 USER MERCHANT MEMORY + HYBRID TEST SUITE');
  console.log('========================================================================\n');

  const originalFetch = global.fetch;
  const originalPoolQuery = pool.query.bind(pool);
  const originalEnv = {
    STS_AI_MICROSERVICE_URL: process.env.STS_AI_MICROSERVICE_URL,
    STS_AI_MICROSERVICE_KEY: process.env.STS_AI_MICROSERVICE_KEY,
  };

  const restoreEnv = () => {
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  // Simulated multi-tenant segregation rows in memory
  let ledgerRows = [];
  let forceSegregationError = false;
  let lastSegregationSql = null;
  let lastSegregationParams = null;

  let testServer = null;
  let testBaseUrl = null;

  try {
    pool.query = async (sql, params) => {
      if (typeof sql === 'string' && sql.includes('FROM users')) {
        const uid = Number(params?.[0] || 101);
        return {
          rows: [
            {
              id: uid,
              name: `Test User ${uid}`,
              email: `user${uid}@stsfintech.local`,
              role: 'finance_member',
            },
          ],
        };
      }

      if (typeof sql === 'string' && sql.includes('FROM segregation')) {
        lastSegregationSql = sql;
        lastSegregationParams = params;
        if (forceSegregationError) {
          const err = new Error('Simulated PostgreSQL transient error');
          err.code = 'ECONNRESET';
          throw err;
        }
        const uid = Number(params[0]);
        const allowedTypes = new Set(params[1] || []);
        const filtered = ledgerRows.filter(
          (r) =>
            r.user_id === uid &&
            allowedTypes.has(r.type) &&
            Number(r.amount) > 0 &&
            typeof r.category === 'string' &&
            r.category.trim() !== ''
        );
        return {
          rows: filtered.map((r) => ({
            name: r.name,
            description: r.description,
            category: r.category,
          })),
        };
      }

      return { rows: [] };
    };

    const app = buildTestApp();
    const started = await startServer(app);
    testServer = started.server;
    testBaseUrl = started.baseUrl;

    const callRoute = async (body, userId = 101) => {
      const headers = { 'Content-Type': 'application/json' };
      if (userId !== null) headers['x-test-user-id'] = String(userId);
      const res = await originalFetch(`${testBaseUrl}/api/ai/microservice/suggest-category`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      return { status: res.status, json: await res.json() };
    };

    // -----------------------------------------------------------------------
    // 1. Majority Consensus (>= 60%) skips Python ML & returns personal_history
    // -----------------------------------------------------------------------
    await runTest('Tier 1: >= 60% majority consensus returns personal_history without calling Python ML', async () => {
      process.env.STS_AI_MICROSERVICE_URL = 'http://127.0.0.1:8000';
      process.env.STS_AI_MICROSERVICE_KEY = TEST_HMAC_SECRET;

      ledgerRows = [
        { user_id: 101, type: 'additional_expense', amount: 649, name: 'Netflix Order #101', description: 'Monthly plan', category: 'Subscriptions' },
        { user_id: 101, type: 'fixed_expense', amount: 649, name: 'Netflix Autopay', description: 'OTT renewal', category: 'Software Subscription' },
        { user_id: 101, type: 'additional_expense', amount: 649, name: 'Netflix Ref #202', description: 'Streaming', category: 'Subscriptions' },
        { user_id: 101, type: 'additional_expense', amount: 649, name: 'Netflix', description: 'Misc note', category: 'General' },
      ];

      let mlCalled = false;
      global.fetch = async () => {
        mlCalled = true;
        throw new Error('Python ML should not be called on clear Tier-1 consensus');
      };

      const res = await callRoute(
        {
          description: 'Netflix - Order #9981',
          amount_inr: 649,
          transaction_direction: 'expense',
        },
        101
      );

      assert.strictEqual(mlCalled, false);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.json.success, true);
      assert.strictEqual(res.json.status, 'SUCCESS');
      assert.strictEqual(res.json.source, 'personal_history');
      assert.strictEqual(res.json.suggestion.category, 'Software Subscription');
      assert.strictEqual(res.json.suggestion.source, 'personal_history');
      assert.strictEqual(res.json.suggestion.historyMatchCount, 3);
      assert.strictEqual(res.json.suggestion.historyTotalMatches, 4);
      assert.strictEqual(res.json.suggestion.scoreSemantics, 'PERSONAL_HISTORY_CONSENSUS');
      assert.strictEqual(res.json.suggestion.requiresManualConfirmation, true);

      // Verify SQL projection & strict user_id + segregation isolation
      assert.ok(lastSegregationSql.includes('FROM segregation'));
      assert.strictEqual(lastSegregationSql.includes('finance_records'), false);
      assert.ok(lastSegregationSql.includes('WHERE user_id = $1'));
      assert.strictEqual(lastSegregationSql.includes('SELECT name, description, category'), true);
      assert.strictEqual(lastSegregationSql.includes('associated_wallet'), false);
      assert.strictEqual(lastSegregationSql.includes('wallet_id'), false);
      assert.strictEqual(lastSegregationParams[0], 101);
    });

    // -----------------------------------------------------------------------
    // 2. Single Exact Historical Match (zero conflict) returns personal_history
    // -----------------------------------------------------------------------
    await runTest('Tier 1: single exact historical match (1/1) with word-bounded prefix returns personal_history', async () => {
      ledgerRows = [
        { user_id: 101, type: 'bill', amount: 1850, name: 'BESCOM Meter 4412', description: 'Electricity bill', category: 'Utilities & Bills' },
      ];

      let mlCalled = false;
      global.fetch = async () => {
        mlCalled = true;
        return new Response(JSON.stringify({ status: 'ABSTAIN' }), { status: 200 });
      };

      const res = await callRoute(
        {
          description: 'BESCOM Meter 4412 - November unit charges',
          amount_inr: 1920,
          transaction_direction: 'expense',
        },
        101
      );

      assert.strictEqual(mlCalled, false);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.json.status, 'SUCCESS');
      assert.strictEqual(res.json.source, 'personal_history');
      assert.strictEqual(res.json.suggestion.category, 'Utilities & Bills');
      assert.strictEqual(res.json.suggestion.historyMatchCount, 1);
      assert.strictEqual(res.json.suggestion.historyTotalMatches, 1);
      assert.strictEqual(res.json.suggestion.requiresManualConfirmation, true);
    });

    // -----------------------------------------------------------------------
    // 3. Ambiguous / Tied Historical Categories Fall Through to Tier-2 Python ML
    // -----------------------------------------------------------------------
    await runTest('Tier 1 -> Tier 2: ambiguous/tied history (50/50 split) falls through seamlessly to Python ML', async () => {
      process.env.STS_AI_MICROSERVICE_URL = 'http://127.0.0.1:8000';
      process.env.STS_AI_MICROSERVICE_KEY = TEST_HMAC_SECRET;

      ledgerRows = [
        { user_id: 101, type: 'additional_expense', amount: 1200, name: 'Amazon Retail', description: 'Books', category: 'General' },
        { user_id: 101, type: 'additional_expense', amount: 3200, name: 'Amazon Retail', description: 'AWS credits', category: 'Infrastructure & Cloud' },
      ];

      let mlCalled = false;
      global.fetch = async () => {
        mlCalled = true;
        return new Response(
          JSON.stringify({
            status: 'SUCCESS',
            category: 'Shopping',
            ranking_score: 0.87,
            score_semantics: 'INTERNAL_RANKING_ONLY',
            requires_manual_confirmation: false,
            model_version: 'personal_finance_bundle_v1_candidate',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const res = await callRoute(
        {
          description: 'Amazon Retail Order #5541',
          amount_inr: 1499,
          transaction_direction: 'expense',
        },
        101
      );

      assert.strictEqual(mlCalled, true);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.json.status, 'SUCCESS');
      assert.strictEqual(res.json.source, 'ml_microservice');
      assert.strictEqual(res.json.suggestion.source, 'ml_microservice');
      assert.strictEqual(res.json.suggestion.category, 'Shopping');
      assert.strictEqual(res.json.suggestion.rawCategory, 'Shopping');
      assert.strictEqual(res.json.suggestion.requiresManualConfirmation, true);
    });

    // -----------------------------------------------------------------------
    // 4. Opposite-Direction Historical Entries Are Excluded
    // -----------------------------------------------------------------------
    await runTest('Direction Isolation: expense history never leaks into income suggestions (falls through to ML)', async () => {
      process.env.STS_AI_MICROSERVICE_URL = 'http://127.0.0.1:8000';
      process.env.STS_AI_MICROSERVICE_KEY = TEST_HMAC_SECRET;

      ledgerRows = [
        { user_id: 101, type: 'fixed_expense', amount: 25000, name: 'Acme Corp', description: 'Office lease', category: 'Office Rent' },
        { user_id: 101, type: 'fixed_expense', amount: 25000, name: 'Acme Corp', description: 'Office lease', category: 'Office Rent' },
      ];

      let mlCalled = false;
      global.fetch = async () => {
        mlCalled = true;
        return new Response(
          JSON.stringify({
            status: 'SUCCESS',
            category: 'Freelance & Consulting',
            ranking_score: 0.89,
            requires_manual_confirmation: true,
            model_version: 'personal_finance_bundle_v1_candidate',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const res = await callRoute(
        {
          description: 'Acme Corp',
          amount_inr: 45000,
          transaction_direction: 'income',
        },
        101
      );

      assert.strictEqual(mlCalled, true);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.json.source, 'ml_microservice');
      assert.strictEqual(res.json.suggestion.category, 'Consulting');
      assert.strictEqual(res.json.suggestion.requiresManualConfirmation, true);
    });

    // -----------------------------------------------------------------------
    // 5. Cross-User Isolation: User B Never Sees User A's Confirmed History
    // -----------------------------------------------------------------------
    await runTest('Cross-User Isolation: User B never sees User A merchant memory', async () => {
      process.env.STS_AI_MICROSERVICE_URL = 'http://127.0.0.1:8000';
      process.env.STS_AI_MICROSERVICE_KEY = TEST_HMAC_SECRET;

      ledgerRows = [
        { user_id: 101, type: 'additional_expense', amount: 4200, name: 'Cloudflare', description: 'CDN Pro', category: 'Infrastructure & Cloud' },
        { user_id: 101, type: 'additional_expense', amount: 4200, name: 'Cloudflare', description: 'CDN Pro', category: 'Infrastructure & Cloud' },
      ];

      let mlCalled = false;
      global.fetch = async () => {
        mlCalled = true;
        return new Response(
          JSON.stringify({
            status: 'ABSTAIN',
            abstention_reason: 'LOW_CONFIDENCE',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      // Query as User B (userId = 202)
      const resUserB = await callRoute(
        {
          description: 'Cloudflare',
          amount_inr: 4200,
          transaction_direction: 'expense',
        },
        202
      );

      assert.strictEqual(lastSegregationParams[0], 202);
      assert.strictEqual(mlCalled, true);
      assert.strictEqual(resUserB.status, 200);
      assert.strictEqual(resUserB.json.status, 'ABSTAIN');
      assert.strictEqual(resUserB.json.suggestion, null);
    });

    // -----------------------------------------------------------------------
    // 6. DB-Error Fail-Open to Tier-2 Python ML
    // -----------------------------------------------------------------------
    await runTest('Resilience: transient DB error fails open to Tier-2 Python ML cleanly', async () => {
      process.env.STS_AI_MICROSERVICE_URL = 'http://127.0.0.1:8000';
      process.env.STS_AI_MICROSERVICE_KEY = TEST_HMAC_SECRET;
      forceSegregationError = true;

      let mlCalled = false;
      global.fetch = async () => {
        mlCalled = true;
        return new Response(
          JSON.stringify({
            status: 'SUCCESS',
            category: 'Utilities',
            ranking_score: 0.92,
            requires_manual_confirmation: true,
            model_version: 'personal_finance_bundle_v1_candidate',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const res = await callRoute(
        {
          description: 'Airtel Broadband Bill',
          amount_inr: 999,
          transaction_direction: 'expense',
        },
        101
      );

      forceSegregationError = false;
      assert.strictEqual(mlCalled, true);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.json.status, 'SUCCESS');
      assert.strictEqual(res.json.source, 'ml_microservice');
      assert.strictEqual(res.json.suggestion.category, 'Utilities & Bills');
      assert.strictEqual(res.json.suggestion.requiresManualConfirmation, true);
    });

    // -----------------------------------------------------------------------
    // 7. Offline Resilience: Tier 1 Works Even When Python Microservice Is Stopped
    // -----------------------------------------------------------------------
    await runTest('Offline Resilience: Tier-1 personal_history works when Python microservice is offline/unconfigured', async () => {
      delete process.env.STS_AI_MICROSERVICE_URL;
      delete process.env.STS_AI_MICROSERVICE_KEY;

      ledgerRows = [
        { user_id: 101, type: 'additional_income', amount: 85000, name: 'TechNova Retainer', description: 'Monthly advisory', category: 'Retainer' },
        { user_id: 101, type: 'additional_income', amount: 85000, name: 'TechNova Retainer', description: 'Monthly advisory', category: 'Retainer' },
      ];

      global.fetch = async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:8000');
      };

      const res = await callRoute(
        {
          description: 'TechNova Retainer - Dec Invoice #12',
          amount_inr: 85000,
          transaction_direction: 'income',
        },
        101
      );

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.json.status, 'SUCCESS');
      assert.strictEqual(res.json.source, 'personal_history');
      assert.strictEqual(res.json.suggestion.category, 'Retainer');
      assert.strictEqual(res.json.suggestion.requiresManualConfirmation, true);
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
  console.log(`PHASE 3.2 SUMMARY: ${passed} passed, ${failed} failed`);
  console.log('========================================================================');

  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal test suite error:', err);
  process.exit(1);
});
