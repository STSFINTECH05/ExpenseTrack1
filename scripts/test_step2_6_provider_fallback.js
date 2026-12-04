/**
 * STS FINTECH PRIVATE LIMITED
 * Phase 2.6: Groq Rate-Limit -> Local Ollama Graceful Fallback & Observability Test Suite
 *
 * Hermetic unit & integration tests verifying:
 * 1. Loopback-only SSRF protection (http/https on 127.0.0.1, localhost, ::1, [::1]) & config isolation
 * 2. Groq HTTP 429 (AI_RATE_LIMIT_REACHED) -> single-hop Ollama fallback with tool calling & data minimization
 * 3. Groq HTTP 503 (GROQ_UNAVAILABLE) -> single-hop Ollama fallback
 * 4. Fail-closed behavior on 401/403/404/missing-key (never masks config/auth errors with fallback)
 * 5. Graceful localized error handling (en-IN, ta-IN, hi-IN) when Groq hits 429/503 and Ollama is offline
 * 6. Ollama HTTP 400 non-tool model fallback (read-only grounded vs fail-closed on transaction mutations)
 * 7. Ollama timeout / network exception safety (never throws unhandled error)
 * 8. Spending variance deterministic bypass preservation (provider: 'deterministic_engine', zero LLM calls)
 * 9. Conversation persistence of isolated _providerMeta without leaking into financial card payloads
 */

const assert = require('assert');
const pool = require('../db');
const { assertTestDatabase, createRandomArgon2Hash } = require('./testDbGuard');
const {
  assertLocalUrl,
  getOllamaConfig,
  executeChatInference,
  executeOllamaChatInference,
  DEFAULT_OLLAMA_MODEL,
} = require('../services/aiProvider.service');
const {
  isSpendingVarianceQuery,
  buildLocalizedProviderErrorMessage,
  processChatMessage,
  getConversationMessages,
} = require('../services/aiChatbot.service');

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

async function main() {
  console.log('========================================================================');
  console.log('🛡️  STS FINTECH - PHASE 2.6 PROVIDER FALLBACK & OBSERVABILITY TEST SUITE');
  console.log('========================================================================\n');

  const originalEnv = {
    AI_PROVIDER: process.env.AI_PROVIDER,
    AI_MODEL: process.env.AI_MODEL,
    GROQ_API_KEY: process.env.GROQ_API_KEY,
    OLLAMA_BASE_URL: process.env.OLLAMA_BASE_URL,
    OLLAMA_MODEL: process.env.OLLAMA_MODEL,
  };

  const restoreEnv = () => {
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  let tempUserId = null;

  try {
    await assertTestDatabase(pool);
    // -----------------------------------------------------------------------
    // 1. SSRF Loopback & Dedicated Ollama Config Isolation
    // -----------------------------------------------------------------------
    await runTest('SSRF: accepts loopback http/https URLs (127.0.0.1, localhost, ::1, [::1])', async () => {
      assert.strictEqual(assertLocalUrl('http://127.0.0.1:11434'), true);
      assert.strictEqual(assertLocalUrl('http://localhost:11434'), true);
      assert.strictEqual(assertLocalUrl('http://[::1]:11434'), true);
      assert.strictEqual(assertLocalUrl('https://127.0.0.1:11434'), true);
    });

    await runTest('SSRF: rejects external hosts, LAN IPs, and non-http schemes', async () => {
      const badUrls = [
        'https://api.openai.com/v1',
        'http://192.168.1.50:11434',
        'http://169.254.169.254/latest/meta-data',
        'file:///etc/passwd',
        'ftp://127.0.0.1:11434',
        '',
      ];
      for (const bad of badUrls) {
        assert.throws(() => assertLocalUrl(bad), /Security Violation|Invalid OLLAMA_BASE_URL/);
      }
    });

    await runTest('Config Isolation: getOllamaConfig ignores Groq AI_MODEL during fallback', async () => {
      process.env.AI_PROVIDER = 'groq';
      process.env.AI_MODEL = 'openai/gpt-oss-20b';
      delete process.env.OLLAMA_MODEL;
      delete process.env.OLLAMA_BASE_URL;

      const fallbackCfg = getOllamaConfig({ isPrimary: false });
      assert.strictEqual(fallbackCfg.model, DEFAULT_OLLAMA_MODEL);
      assert.strictEqual(fallbackCfg.baseUrl, 'http://127.0.0.1:11434');

      process.env.OLLAMA_MODEL = 'qwen2.5:14b';
      const explicitCfg = getOllamaConfig({ isPrimary: false });
      assert.strictEqual(explicitCfg.model, 'qwen2.5:14b');
      restoreEnv();
    });

    // -----------------------------------------------------------------------
    // 2. Groq 429 & 503 -> Single-Hop Ollama Fallback (with Tool Calling)
    // -----------------------------------------------------------------------
    await runTest('Fallback 429: Groq AI_RATE_LIMIT_REACHED falls back once to Ollama with data minimization', async () => {
      process.env.AI_PROVIDER = 'groq';
      process.env.AI_MODEL = 'openai/gpt-oss-20b';
      process.env.GROQ_API_KEY = 'gsk_test_dummy_key_for_unit_test_only';
      delete process.env.OLLAMA_MODEL;

      let groqCalls = 0;
      let ollamaCalls = 0;
      const sentToolPayloads = [];

      const res = await executeChatInference({
        userId: 101,
        messages: [{ role: 'user', content: 'How much did I spend this month?' }],
        _testAdapters: {
          executeGroqChatInference: async () => {
            groqCalls++;
            return {
              success: false,
              error: 'AI_RATE_LIMIT_REACHED',
              message: 'Rate limit reached.',
            };
          },
          checkLocalAiHealth: async () => ({
            available: true,
            provider: 'ollama',
            model: DEFAULT_OLLAMA_MODEL,
          }),
          executeFinancialTool: async (uid, fnName) => {
            assert.strictEqual(uid, 101);
            assert.strictEqual(fnName, 'getExpenseSummary');
            return {
              user_id: 101,
              raw_transactions: [{ id: 1, secret: 'sensitive' }],
              totalExpenses: 12500,
              count: 4,
            };
          },
          sendOllamaChatRequest: async ({ messages }) => {
            ollamaCalls++;
            if (ollamaCalls === 1) {
              return {
                message: {
                  role: 'assistant',
                  tool_calls: [{ function: { name: 'getExpenseSummary', arguments: { period: '30d' } } }],
                },
              };
            }
            const toolMsg = messages.find((m) => m.role === 'tool');
            sentToolPayloads.push(JSON.parse(toolMsg.content));
            return {
              message: {
                role: 'assistant',
                content: 'You spent ₹12,500.00 across 4 transactions.',
              },
            };
          },
        },
      });

      assert.strictEqual(groqCalls, 1, 'Groq must be called exactly once (no retry loop)');
      assert.strictEqual(ollamaCalls, 2, 'Ollama should complete tool call + synthesis');
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.provider, 'ollama');
      assert.strictEqual(res.model, DEFAULT_OLLAMA_MODEL);
      assert.strictEqual(res.fallbackUsed, true);
      assert.strictEqual(res.fallbackReason, 'GROQ_RATE_LIMIT');
      assert.strictEqual(sentToolPayloads[0].user_id, undefined, 'user_id must be stripped');
      assert.strictEqual(sentToolPayloads[0].raw_transactions, undefined, 'raw_transactions must be stripped');
      assert.strictEqual(sentToolPayloads[0].totalExpenses, 12500);
      restoreEnv();
    });

    await runTest('Fallback 503: Groq GROQ_UNAVAILABLE falls back once to Ollama', async () => {
      process.env.AI_PROVIDER = 'groq';
      process.env.GROQ_API_KEY = 'gsk_test_dummy_key_for_unit_test_only';

      const res = await executeChatInference({
        userId: 101,
        messages: [{ role: 'user', content: 'Hello' }],
        _testAdapters: {
          executeGroqChatInference: async () => ({
            success: false,
            error: 'GROQ_UNAVAILABLE',
            message: 'HTTP 503 from Groq',
          }),
          checkLocalAiHealth: async () => ({ available: true, model: DEFAULT_OLLAMA_MODEL }),
          sendOllamaChatRequest: async () => ({
            message: { role: 'assistant', content: 'Local Ollama response.' },
          }),
        },
      });

      assert.strictEqual(res.success, true);
      assert.strictEqual(res.provider, 'ollama');
      assert.strictEqual(res.fallbackUsed, true);
      assert.strictEqual(res.fallbackReason, 'GROQ_UNAVAILABLE');
      restoreEnv();
    });

    // -----------------------------------------------------------------------
    // 3. Fail-Closed on Non-Fallback Errors (401 / 403 / 404 / Missing Key)
    // -----------------------------------------------------------------------
    await runTest('Fail-Closed: 401/403/404/GROQ_API_KEY_MISSING do NOT trigger Ollama fallback', async () => {
      process.env.AI_PROVIDER = 'groq';
      process.env.GROQ_API_KEY = 'gsk_test_dummy_key_for_unit_test_only';

      const nonFallbackErrors = [
        'INVALID_GROQ_API_KEY',
        'GROQ_ACCESS_FORBIDDEN',
        'MODEL_UNAVAILABLE',
        'GROQ_API_KEY_MISSING',
      ];

      for (const errCode of nonFallbackErrors) {
        let ollamaCalled = false;
        const res = await executeChatInference({
          userId: 101,
          messages: [{ role: 'user', content: 'Test' }],
          _testAdapters: {
            executeGroqChatInference: async () => ({
              success: false,
              error: errCode,
              message: 'Config error',
            }),
            checkLocalAiHealth: async () => {
              ollamaCalled = true;
              return { available: true };
            },
          },
        });

        assert.strictEqual(res.success, false);
        assert.strictEqual(res.error, errCode);
        assert.strictEqual(res.fallbackUsed, false);
        assert.strictEqual(ollamaCalled, false, `${errCode} must not trigger fallback`);
      }
      restoreEnv();
    });

    // -----------------------------------------------------------------------
    // 4. Offline Ollama Graceful Localized Error Handling
    // -----------------------------------------------------------------------
    await runTest('Offline Fallback: Groq 429 + Ollama offline preserves 429 error & localized messages', async () => {
      process.env.AI_PROVIDER = 'groq';
      process.env.GROQ_API_KEY = 'gsk_test_dummy_key_for_unit_test_only';

      const res = await executeChatInference({
        userId: 101,
        messages: [{ role: 'user', content: 'Analyze my spending' }],
        _testAdapters: {
          executeGroqChatInference: async () => ({
            success: false,
            error: 'AI_RATE_LIMIT_REACHED',
            message: 'Rate limit reached.',
          }),
          checkLocalAiHealth: async () => ({
            available: false,
            error: 'LOCAL_AI_UNAVAILABLE',
            message: 'Connection refused',
          }),
        },
      });

      assert.strictEqual(res.success, false);
      assert.strictEqual(res.error, 'AI_RATE_LIMIT_REACHED');
      assert.strictEqual(res.fallbackAttempted, true);
      assert.strictEqual(res.fallbackError, 'LOCAL_AI_UNAVAILABLE');

      const enMsg = buildLocalizedProviderErrorMessage('AI_RATE_LIMIT_REACHED', 'en-IN', true);
      const taMsg = buildLocalizedProviderErrorMessage('AI_RATE_LIMIT_REACHED', 'ta-IN', true);
      const hiMsg = buildLocalizedProviderErrorMessage('AI_RATE_LIMIT_REACHED', 'hi-IN', true);
      assert.ok(enMsg.includes('Ollama'));
      assert.ok(taMsg.includes('Ollama') && /[\u0B80-\u0BFF]/.test(taMsg));
      assert.ok(hiMsg.includes('Ollama') && /[\u0900-\u097F]/.test(hiMsg));
      restoreEnv();
    });

    // -----------------------------------------------------------------------
    // 5. Non-Tool Ollama Model Fallback (Read-Only vs Mutation Block)
    // -----------------------------------------------------------------------
    await runTest('Ollama HTTP 400 tool-unsupported: read-only grounded fallback succeeds; mutations fail closed', async () => {
      let sentToolsArg = 'unset';
      const readOnlyRes = await executeOllamaChatInference({
        userId: 101,
        messages: [{ role: 'user', content: 'Show my spending summary' }],
        isPrimary: false,
        _testAdapters: {
          checkLocalAiHealth: async () => ({ available: true, model: DEFAULT_OLLAMA_MODEL }),
          executeFinancialTool: async () => ({
            summary: { totalIncome: 50000, totalExpenses: 20000, netSavings: 30000 },
          }),
          sendOllamaChatRequest: async ({ tools }) => {
            sentToolsArg = tools;
            if (tools) {
              const err = new Error('Ollama chat request failed (HTTP 400): model does not support tools');
              err.status = 400;
              err.responseBody = 'registry.ollama.ai/library/model does not support tools';
              throw err;
            }
            return { message: { role: 'assistant', content: 'Your 30-day expenses are ₹20,000.00.' } };
          },
        },
      });

      assert.strictEqual(readOnlyRes.success, true);
      assert.strictEqual(readOnlyRes.toolsSupported, false);
      assert.strictEqual(sentToolsArg, null);

      const mutationRes = await executeOllamaChatInference({
        userId: 101,
        messages: [{ role: 'user', content: 'Add ₹500 expense for lunch today' }],
        isPrimary: false,
        _testAdapters: {
          checkLocalAiHealth: async () => ({ available: true, model: DEFAULT_OLLAMA_MODEL }),
          sendOllamaChatRequest: async () => {
            const err = new Error('Ollama chat request failed (HTTP 400): does not support tools');
            err.status = 400;
            err.responseBody = 'does not support tools';
            throw err;
          },
        },
      });

      assert.strictEqual(mutationRes.success, false);
      assert.strictEqual(mutationRes.error, 'MODEL_TOOLS_UNSUPPORTED');
    });

    // -----------------------------------------------------------------------
    // 6. Ollama Timeout / Exception Safety
    // -----------------------------------------------------------------------
    await runTest('Ollama Timeout: AbortError returns structured LOCAL_AI_UNAVAILABLE without throwing', async () => {
      const res = await executeOllamaChatInference({
        userId: 101,
        messages: [{ role: 'user', content: 'Hello' }],
        isPrimary: false,
        _testAdapters: {
          checkLocalAiHealth: async () => ({ available: true, model: DEFAULT_OLLAMA_MODEL }),
          sendOllamaChatRequest: async () => {
            const abortErr = new Error('The operation was aborted');
            abortErr.name = 'AbortError';
            throw abortErr;
          },
        },
      });

      assert.strictEqual(res.success, false);
      assert.strictEqual(res.error, 'LOCAL_AI_UNAVAILABLE');
    });

    // -----------------------------------------------------------------------
    // 7. Spending Variance Deterministic Bypass & _providerMeta Persistence
    // -----------------------------------------------------------------------
    await runTest('Deterministic Bypass: variance queries bypass Groq & Ollama and isolate _providerMeta', async () => {
      assert.strictEqual(isSpendingVarianceQuery('Do I have any unusual expenses?'), true);
      assert.strictEqual(isSpendingVarianceQuery('எனக்கு அசாதாரண செலவு உள்ளதா?'), true);
      assert.strictEqual(isSpendingVarianceQuery('क्या कोई असामान्य खर्च है?'), true);

      const email = `p26_test_${Date.now()}@stsfintech.com`;
      const hash = await createRandomArgon2Hash();
      const userInsert = await pool.query(
        `INSERT INTO users (name, full_name, email, password_hash) VALUES ($1, $1, $2, $3) RETURNING id;`,
        ['Phase 2.6 Test User', email, hash]
      );
      tempUserId = userInsert.rows[0].id;

      // Force missing Groq key & unreachable Ollama URL to prove neither is contacted
      process.env.AI_PROVIDER = 'groq';
      delete process.env.GROQ_API_KEY;
      process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:59999';

      const chatRes = await processChatMessage({
        userId: tempUserId,
        userName: 'Phase 2.6 Test User',
        message: 'Do I have any unusual expenses?',
        language: 'en-IN',
      });

      assert.strictEqual(chatRes.success, true);
      assert.strictEqual(chatRes.provider, 'deterministic_engine');
      assert.strictEqual(chatRes.fallbackUsed, false);

      const savedMsgs = await getConversationMessages(chatRes.conversationId, 10);
      const assistantSaved = savedMsgs.find((m) => m.role === 'assistant');
      assert.ok(assistantSaved, 'Assistant message should be persisted');
      const finData =
        typeof assistantSaved.financial_data === 'string'
          ? JSON.parse(assistantSaved.financial_data)
          : assistantSaved.financial_data;
      assert.strictEqual(finData._providerMeta.provider, 'deterministic_engine');
      assert.strictEqual(finData._providerMeta.fallbackUsed, false);
      restoreEnv();
    });

    console.log('\n------------------------------------------------------------------------');
    console.log(`Phase 2.6 Results: ${passed} passed, ${failed} failed`);
    console.log('------------------------------------------------------------------------');
    if (failed > 0) process.exitCode = 1;
  } finally {
    restoreEnv();
    if (tempUserId) {
      try {
        await pool.query(`DELETE FROM ai_conversations WHERE user_id = $1;`, [tempUserId]);
        await pool.query(`DELETE FROM users WHERE id = $1;`, [tempUserId]);
      } catch (cleanupErr) {
        console.warn('Cleanup warning:', cleanupErr.message);
      }
    }
    await pool.end().catch(() => {});
  }
}

main();
