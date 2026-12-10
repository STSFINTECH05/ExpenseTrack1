/**
 * STS FINTECH PRIVATE LIMITED
 * Phase 2.9: Conversational Recurring Obligations Card & Deep-Link Integration Test Suite
 *
 * Hermetic verification suite covering:
 * 1. Multilingual intent detection (English, Tamil, Hindi)
 * 2. Non-interference with spending variance and transaction-creation/mutation intents
 * 3. Deterministic execution via processChatMessage (provider: 'deterministic_engine', LLM bypassed)
 * 4. End-to-end routing non-interference for variance and transaction creation prompts
 * 5. Strict privacy sanitization (zero transactions, id, userId, user_id, obligationKey, associated_wallet)
 *    across API responses, recurring_expenses cards, and persisted ai_chat_messages.financial_data rows
 * 6. Strict cross-user isolation & empty-ledger handling across EN/TA/HI
 * 7. Legacy Test 22 compatibility alongside recurring_expenses card contract
 */

const assert = require('assert');
const pool = require('../db');
const { assertTestDatabase, createRandomArgon2Hash } = require('./testDbGuard');
const {
  processChatMessage,
  isRecurringExpensesQuery,
  isSpendingVarianceQuery,
  generateRecurringExpensesResponse,
  generateFinancialCardsAndSuggestions,
  sanitizeRecurringPayload,
} = require('../services/aiChatbot.service');
const {
  detectRecurringExpenses,
} = require('../services/recurringExpense.service');

const EXPECTED_DISCLAIMER =
  'Deterministic pattern screening for informational awareness only. Does not modify financial records, create automated bills, or schedule bank debits.';

// Helper: relative UTC YYYY-MM-DD shifted by months and days so tests pass on any day of the month
function utcMonthsAgoStr(monthsAgo, dayShift = 0) {
  const now = new Date();
  const target = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsAgo, now.getUTCDate() + dayShift)
  );
  const y = target.getUTCFullYear();
  const m = String(target.getUTCMonth() + 1).padStart(2, '0');
  const d = String(target.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function assertNoForbiddenKeys(obj, label) {
  const forbiddenKeys = new Set([
    'transactions',
    'id',
    'userId',
    'user_id',
    'obligationKey',
    'associated_wallet',
    'associatedWallet',
  ]);

  const walk = (node, path) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, idx) => walk(item, `${path}[${idx}]`));
      return;
    }
    for (const key of Object.keys(node)) {
      assert.strictEqual(
        forbiddenKeys.has(key),
        false,
        `${label}: Forbidden privacy key "${key}" found at ${path}.${key}`
      );
      walk(node[key], `${path}.${key}`);
    }
  };

  walk(obj, label);
}

async function runTests() {
  const client = await pool.connect();
  const createdUserIds = [];
  let passedCount = 0;

  try {
    await assertTestDatabase(pool);
    console.log('\n======================================================');
    console.log('Phase 2.9: Conversational Recurring Obligations Test Suite');
    console.log('======================================================\n');

    // -------------------------------------------------------------------------
    // Test 1: Multilingual Intent Detection (EN, TA, HI)
    // -------------------------------------------------------------------------
    console.log('Test 1: Multilingual intent detection (EN, TA, HI)');
    {
      const positiveQueries = [
        // English
        'What are my recurring expenses?',
        'Show my subscriptions',
        'List my fixed expenses and bills',
        'What are my monthly commitments?',
        'Show my upcoming bills',
        'What EMIs am I paying?',
        // Tamil
        'மீண்டும் வரும் செலவுகளைக் காட்டு',
        'என் சந்தாக்கள் என்ன?',
        'நிலையான செலவுகளை காட்டு',
        // Hindi
        'आवर्ती खर्च दिखाएं',
        'मेरी सदस्यताएं क्या हैं?',
        'निश्चित खर्च दिखाओ',
        'मेरा सब्सक्रिप्शन दिखाएं',
      ];

      for (const q of positiveQueries) {
        assert.strictEqual(
          isRecurringExpensesQuery(q),
          true,
          `Expected isRecurringExpensesQuery("${q}") to be true`
        );
      }
      console.log(`  ✓ Verified ${positiveQueries.length} recurring/subscription prompts across EN, TA, and HI`);
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 2: Non-Interference with Variance, Mutation & General Analytics Prompts
    // -------------------------------------------------------------------------
    console.log('Test 2: Non-interference with variance, transaction-creation/mutation & analytics prompts');
    {
      const nonRecurringQueries = [
        // Spending variance queries
        'Show my unusual expenses.',
        'Why is my spending higher than normal?',
        'Analyze my spending variations.',
        'வழக்கத்தை விட அதிக செலவு',
        'सामान्य खर्च से अधिक व्यय',
        // Transaction creation / mutation intents
        'Add a recurring monthly Netflix expense of ₹649',
        'Create a fixed expense for Flat Rent ₹15000',
        'Record a subscription payment of ₹499',
        'Update my recurring rent to ₹16000',
        'Delete my Netflix subscription',
        'Cancel Spotify subscription',
        'புதிய சந்தா செலவு ₹499 சேர்',
        'नया आवर्ती खर्च ₹500 जोड़ें',
        // General analytics queries
        'Compare my monthly spending with last month',
        'Show my 50/30/20 budget recommendation',
        'What is my month-end projection?',
        'What is my total income and expenses?',
      ];

      for (const q of nonRecurringQueries) {
        assert.strictEqual(
          isRecurringExpensesQuery(q),
          false,
          `Expected isRecurringExpensesQuery("${q}") to be false`
        );
      }

      assert.strictEqual(isSpendingVarianceQuery('Show my unusual expenses.'), true);
      console.log(`  ✓ Verified ${nonRecurringQueries.length} non-recurring prompts never hijack to recurring bypass`);
      passedCount++;
    }

    // Seed isolated test users in PostgreSQL
    const ts = Date.now();
    const hashA = await createRandomArgon2Hash();
    const resUserA = await client.query(
      `INSERT INTO users (full_name, name, email, password_hash)
       VALUES ('Phase29 User A', 'User A', $1, $2)
       RETURNING id`,
      [`phase29_a_${ts}@stsfintech.com`, hashA]
    );
    const userA = resUserA.rows[0].id;
    createdUserIds.push(userA);

    const hashB = await createRandomArgon2Hash();
    const resUserB = await client.query(
      `INSERT INTO users (full_name, name, email, password_hash)
       VALUES ('Phase29 User B', 'User B', $1, $2)
       RETURNING id`,
      [`phase29_b_${ts}@stsfintech.com`, hashB]
    );
    const userB = resUserB.rows[0].id;
    createdUserIds.push(userB);

    // Seed User A with declared fixed expense, declared bill, and 3 monthly Netflix occurrences
    // Using relative dates (3 months ago + 5 days, 2 months ago + 5 days, 1 month ago + 5 days)
    // so nextExpectedDate (~today + 5 days) falls cleanly inside the 30-day upcoming window on any date.
    const d1 = utcMonthsAgoStr(3, 5);
    const d2 = utcMonthsAgoStr(2, 5);
    const d3 = utcMonthsAgoStr(1, 5);
    const billDate = utcMonthsAgoStr(0, -3);

    await client.query(
      `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES
         ('fixed_expense', 'Flat Rent', 'Monthly apartment lease', $2, '09:00', 'Monthly', 'Housing & Rent', 'HDFC Savings', 15000.00, $1),
         ('bill', 'BESCOM Meter #104928', 'Home electricity', $2, '10:00', 'Monthly', 'Utilities', 'Primary Wallet', 1800.00, $1),
         ('additional_expense', 'Netflix Subscription', 'HD Plan', $3, '11:00', 'One-time', 'Subscriptions', 'HDFC Card', 649.00, $1),
         ('additional_expense', 'Netflix Subscription', 'HD Plan', $4, '11:00', 'One-time', 'Subscriptions', 'HDFC Card', 649.00, $1),
         ('additional_expense', 'Netflix Subscription', 'HD Plan', $5, '11:00', 'One-time', 'Subscriptions', 'HDFC Card', 649.00, $1)`,
      [userA, billDate, d1, d2, d3]
    );

    // -------------------------------------------------------------------------
    // Test 3: Deterministic Execution via processChatMessage (LLM Bypassed) Across EN, TA, HI
    // -------------------------------------------------------------------------
    console.log('Test 3: Deterministic execution via processChatMessage (LLM bypassed) across EN, TA, HI');
    let savedConversationId = null;
    {
      let llmCalled = false;
      const throwingAdapter = async () => {
        llmCalled = true;
        throw new Error('Security Violation: External LLM should NOT be invoked for recurring queries!');
      };

      const prompts = [
        { lang: 'en-IN', text: 'What are my recurring expenses?' },
        { lang: 'ta-IN', text: 'மீண்டும் வரும் செலவுகளைக் காட்டு' },
        { lang: 'hi-IN', text: 'आवर्ती खर्च दिखाएं' },
      ];

      for (const { lang, text } of prompts) {
        const res = await processChatMessage({
          userId: userA,
          userName: 'User A',
          message: text,
          language: lang,
          mockAdapter: throwingAdapter,
        });

        if (!savedConversationId) savedConversationId = res.conversationId;

        assert.strictEqual(res.success, true);
        assert.strictEqual(llmCalled, false, `LLM must be bypassed for ${lang}`);
        assert.strictEqual(res.provider, 'deterministic_engine');
        assert.strictEqual(res.model, 'deterministic_recurring_expenses_v1');
        assert.strictEqual(res.fallbackUsed, false);
        assert.ok(res.answer.includes(EXPECTED_DISCLAIMER), `Disclaimer missing in ${lang} answer`);

        assert.ok(Array.isArray(res.financialCards) && res.financialCards.length === 1);
        const card = res.financialCards[0];
        assert.strictEqual(card.type, 'recurring_expenses');
        assert.strictEqual(card.activeObligationsCount, 3);
        assert.strictEqual(card.declaredCommitmentsCount, 2);
        assert.strictEqual(card.observedSubscriptionsCount, 1);
        assert.strictEqual(card.declaredMonthlyCommitments, 16800);
        assert.strictEqual(card.observedSubscriptionsMonthlyEquivalent, 649);
        assert.strictEqual(card.totalMonthlyRecurring, 17449);
        assert.strictEqual(card.upcomingCommitmentsTotal, 649);
        assert.strictEqual(card.upcomingCommitmentsCount, 1);
        assert.strictEqual(card.advisoryDisclaimer, EXPECTED_DISCLAIMER);
        assert.deepStrictEqual(card.deepLink, {
          tab: 'intelligence',
          section: 'recurring-expenses-section',
        });
        assert.ok(card.topUpcomingItems.length === 3);
        assert.strictEqual(card.topUpcomingItems[0].name, 'Netflix Subscription');
      }

      console.log('  ✓ Deterministic bypass, metrics, card contract, and EN/TA/HI responses verified');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 4: E2E Routing Non-Interference (Variance & Transaction Creation)
    // -------------------------------------------------------------------------
    console.log('Test 4: E2E routing non-interference for variance & transaction creation');
    {
      let llmCalledForVariance = false;
      const varianceRes = await processChatMessage({
        userId: userA,
        userName: 'User A',
        message: 'Show my unusual expenses.',
        language: 'en-IN',
        mockAdapter: async () => {
          llmCalledForVariance = true;
          throw new Error('Should not be called');
        },
      });

      assert.strictEqual(llmCalledForVariance, false);
      assert.strictEqual(varianceRes.model, 'deterministic_statistical_variance_v1');
      assert.ok(varianceRes.financialCards.some((c) => c.type === 'spending_variance'));

      let llmCalledForMutation = false;
      const mutationRes = await processChatMessage({
        userId: userA,
        userName: 'User A',
        message: 'Add a recurring monthly Netflix expense of ₹649',
        language: 'en-IN',
        mockAdapter: async () => {
          llmCalledForMutation = true;
          return {
            success: true,
            answer: 'Prepared a proposal to add Netflix.',
            provider: 'groq',
            model: 'openai/gpt-oss-20b',
          };
        },
      });

      assert.strictEqual(mutationRes.success, true);
      assert.strictEqual(
        llmCalledForMutation,
        true,
        'Transaction creation prompt mentioning recurring must route to LLM + proposeTransactionIntent'
      );
      assert.strictEqual(mutationRes.provider, 'groq');
      console.log('  ✓ Variance and transaction-creation prompts preserved without interference');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 5: Strict Privacy Sanitization in API Response, Card & DB Rows
    // -------------------------------------------------------------------------
    console.log('Test 5: Strict privacy sanitization in response, card & persisted DB rows');
    {
      const rawRecurring = await detectRecurringExpenses(userA, { lookbackDays: 730 });
      const sanitized = sanitizeRecurringPayload(rawRecurring);
      assertNoForbiddenKeys(sanitized, 'sanitizeRecurringPayload');

      const directCards = generateFinancialCardsAndSuggestions(
        rawRecurring,
        'Show my subscriptions',
        'en-IN'
      );
      const recCard = directCards.cards.find((c) => c.type === 'recurring_expenses');
      assert.ok(recCard, 'Expected recurring_expenses card from raw engine payload');
      assertNoForbiddenKeys(recCard, 'directCardFromRawEngine');

      const dbRes = await client.query(
        `SELECT financial_data FROM ai_chat_messages WHERE conversation_id = $1 AND role = 'assistant'`,
        [savedConversationId]
      );
      assert.ok(dbRes.rows.length >= 1);
      for (const row of dbRes.rows) {
        const parsed =
          typeof row.financial_data === 'string'
            ? JSON.parse(row.financial_data)
            : row.financial_data;
        assertNoForbiddenKeys(parsed, 'persisted_ai_chat_messages.financial_data');
      }

      console.log('  ✓ Zero raw transactions, id, userId, obligationKey, or associated_wallet exposed');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 6: Cross-User Isolation & Empty-Ledger Handling (EN, TA, HI)
    // -------------------------------------------------------------------------
    console.log('Test 6: Cross-user isolation & empty-ledger handling across EN, TA, HI');
    {
      for (const [lang, prompt] of [
        ['en-IN', 'What are my recurring expenses?'],
        ['ta-IN', 'மீண்டும் வரும் செலவுகளைக் காட்டு'],
        ['hi-IN', 'आवर्ती खर्च दिखाएं'],
      ]) {
        const resB = await processChatMessage({
          userId: userB,
          userName: 'User B',
          message: prompt,
          language: lang,
        });

        assert.strictEqual(resB.success, true);
        assert.strictEqual(resB.provider, 'deterministic_engine');
        assert.strictEqual(resB.financialCards[0].type, 'recurring_expenses');
        assert.strictEqual(resB.financialCards[0].activeObligationsCount, 0);
        assert.strictEqual(resB.financialCards[0].totalMonthlyRecurring, 0);
        assert.strictEqual(resB.financialCards[0].topUpcomingItems.length, 0);
        assert.ok(resB.answer.includes(EXPECTED_DISCLAIMER));
        assert.strictEqual(resB.answer.includes('Netflix'), false);
        assert.strictEqual(resB.answer.includes('BESCOM'), false);
        assert.strictEqual(resB.answer.includes('Flat Rent'), false);
      }

      const emptyTextEn = generateRecurringExpensesResponse({ topUpcomingItems: [], summary: { activeObligationsCount: 0 } }, 'en-IN');
      assert.ok(emptyTextEn.includes(EXPECTED_DISCLAIMER));
      console.log('  ✓ Strict user isolation and empty-ledger disclaimer verified across EN, TA, HI');
      passedCount++;
    }

    // -------------------------------------------------------------------------
    // Test 7: Legacy Test 22 Compatibility Check
    // -------------------------------------------------------------------------
    console.log('Test 7: Legacy recurring card compatibility alongside recurring_expenses');
    {
      const legacyPayload = {
        type: 'recurring',
        detectedContractualCommitments: [
          { groupName: 'Netflix', cadence: 'MONTHLY', medianAmount: 999, estimatedMonthlyEquivalent: 999 },
        ],
        summary: { totalCommittedMonthlyEquivalent: 999, activeRecurringCount: 1 },
        declaredCommitments: { fixedExpenses: [], bills: [] },
      };
      const legacyOut = generateFinancialCardsAndSuggestions(
        legacyPayload,
        'What are my recurring expenses?',
        'en-IN'
      );
      assert.ok(legacyOut.cards.some((c) => c.type === 'recurring'));
      assertNoForbiddenKeys(legacyOut.cards[0], 'legacyCard');

      console.log('  ✓ Legacy recurring card compatibility preserved with strict sanitization');
      passedCount++;
    }

    console.log('\n======================================================');
    console.log(`ALL ${passedCount} OF 7 PHASE 2.9 TESTS PASSED WITH 100% SUCCESS!`);
    console.log('======================================================\n');
  } finally {
    try {
      if (createdUserIds.length > 0) {
        await client.query('DELETE FROM ai_chat_messages WHERE user_id = ANY($1::int[])', [createdUserIds]);
        await client.query('DELETE FROM ai_conversations WHERE user_id = ANY($1::int[])', [createdUserIds]);
        await client.query('DELETE FROM segregation WHERE user_id = ANY($1::int[])', [createdUserIds]);
        await client.query('DELETE FROM users WHERE id = ANY($1::int[])', [createdUserIds]);
      }
    } catch (cleanupErr) {
      console.warn('Cleanup warning:', cleanupErr.message);
    }
    client.release();
    await pool.end();
  }
}

runTests()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('Phase 2.9 test suite failed:', err);
    process.exit(1);
  });
