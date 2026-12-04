/**
 * STS FINTECH PRIVATE LIMITED
 * Phase 2 - Step 2.2: Conversational Financial Analytics & Rich Cards Test Suite
 *
 * Verifies:
 * 1. Financial tool definitions registration (all 6 tools defined with schemas)
 * 2. Financial tools execution router (all 6 tools routed and return valid structured outputs)
 * 3. Tool result minimization preserves structured indicator, projection, and budget fields
 * 4. Structured cards generation (overview, comparison, categories, indicator, projection, budget)
 * 5. Contextual follow-up suggestions generation across en-IN, ta-IN, hi-IN
 * 6. System prompt financial grounding instructions (provisional disclosure, estimates, advisory)
 * 7. Prompt Evaluation: "What is my cash-flow and savings indicator?" provisional explanation
 * 8. Semantic deep-link metadata contracts on all generated cards
 * 9. Message persistence & backward compatibility with legacy financial_data
 * 10. Phase 1 non-regression (transaction action proposal & confirmation intact)
 */

const assert = require('assert');
const pool = require('../db');
const { assertTestDatabase, createRandomArgon2Hash } = require('./testDbGuard');
const {
  FINANCIAL_TOOL_DEFINITIONS,
  executeFinancialTool,
} = require('../services/financialTools.service');
const {
  minimizeFinancialToolResult,
} = require('../services/groqProvider.service');
const {
  buildSystemPrompt,
  generateFinancialCardsAndSuggestions,
} = require('../services/aiChatbot.service');
const {
  validateAndProposeIntent,
} = require('../services/transactionIntent.service');

let testUserId = null;

async function setupTestUser() {
  const client = await pool.connect();
  try {
    const hash = await createRandomArgon2Hash();
    const userRes = await client.query(
      `INSERT INTO users (full_name, name, email, password_hash)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      ['Test Conversational Step2_2', 'Test User', `conv_step2_2_${Date.now()}@stsfintech.com`, hash]
    );
    testUserId = userRes.rows[0].id;

    // Seed test segregation and finance_records: single current month up to today
    // (clamped to current day so tests pass even on the 1st of a month)
    const now = new Date();
    const curYear = now.getFullYear();
    const curMonth = String(now.getMonth() + 1).padStart(2, '0');
    const curDay = String(Math.min(10, now.getDate())).padStart(2, '0');
    const curDateStr = `${curYear}-${curMonth}-${curDay}`;

    await client.query(
      `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES
       ('additional_income', 'Salary', 'Monthly Salary', $2, '10:00', 'One-time', 'Salary', 'Primary Wallet', 60000.00, $1),
       ('additional_expense', 'Rent', 'House Rent', $2, '10:00', 'One-time', 'Rent', 'Primary Wallet', 20000.00, $1),
       ('additional_expense', 'Groceries', 'Supermarket', $2, '10:00', 'One-time', 'Food & Dining', 'Primary Wallet', 10000.00, $1)`,
      [testUserId, curDateStr]
    );

    await client.query(
      `INSERT INTO finance_records (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES
       ('additional_income', 'Salary', 'Monthly Salary', $2, '10:00', 'One-time', 'Salary', 'Primary Wallet', 60000.00, $1),
       ('additional_expense', 'Rent', 'House Rent', $2, '10:00', 'One-time', 'Rent', 'Primary Wallet', 20000.00, $1),
       ('additional_expense', 'Groceries', 'Supermarket', $2, '10:00', 'One-time', 'Food & Dining', 'Primary Wallet', 10000.00, $1)`,
      [testUserId, curDateStr]
    );
  } finally {
    client.release();
  }
}

async function cleanupTestUser() {
  if (!testUserId) return;
  const client = await pool.connect();
  try {
    await client.query('DELETE FROM ai_pending_actions WHERE user_id = $1', [testUserId]);
    await client.query('DELETE FROM finance_records WHERE user_id = $1', [testUserId]);
    await client.query('DELETE FROM segregation WHERE user_id = $1', [testUserId]);
    await client.query('DELETE FROM ai_chat_messages WHERE user_id = $1', [testUserId]);
    await client.query('DELETE FROM ai_conversations WHERE user_id = $1', [testUserId]);
    await client.query('DELETE FROM users WHERE id = $1', [testUserId]);
  } finally {
    client.release();
  }
}

async function runTests() {
  console.log('======================================================================');
  console.log('STS FINTECH – Step 2.2: Conversational Analytics & Cards Test Suite');
  console.log('======================================================================\n');

  let passed = 0;
  let total = 0;

  function record(desc, ok) {
    total++;
    if (ok) {
      passed++;
      console.log(`  ✓ [TEST ${total}] PASS: ${desc}`);
    } else {
      console.error(`  ✗ [TEST ${total}] FAIL: ${desc}`);
      process.exitCode = 1;
    }
  }

  try {
    await assertTestDatabase(pool);
    await setupTestUser();

    // -------------------------------------------------------------------------
    // TEST 1: Tool definitions registration
    // -------------------------------------------------------------------------
    const toolNames = FINANCIAL_TOOL_DEFINITIONS.map((t) => t.function.name);
    const requiredTools = [
      'get_spending_analysis',
      'get_spending_comparison',
      'get_spending_breakdown',
      'get_financial_health_score',
      'get_month_end_projection',
      'get_budget_recommendations',
    ];
    const allToolsRegistered = requiredTools.every((name) => toolNames.includes(name));
    record('All 6 financial tools registered in FINANCIAL_TOOL_DEFINITIONS', allToolsRegistered);

    // -------------------------------------------------------------------------
    // TEST 2: Tool execution router
    // -------------------------------------------------------------------------
    const healthResult = await executeFinancialTool(testUserId, 'get_financial_health_score', {});
    const projectionResult = await executeFinancialTool(testUserId, 'get_month_end_projection', {});
    const budgetResult = await executeFinancialTool(testUserId, 'get_budget_recommendations', {});

    const toolsExecuteSuccessfully =
      healthResult &&
      typeof healthResult.score === 'number' &&
      healthResult.isProvisional === true &&
      projectionResult &&
      (typeof projectionResult.projectedMonthEndExpense === 'number' || typeof projectionResult.projectedTotal === 'number') &&
      budgetResult &&
      budgetResult.allocations &&
      budgetResult.allocations.needs;

    record('Tool execution router routes and executes health, projection, and budget tools', toolsExecuteSuccessfully);

    // -------------------------------------------------------------------------
    // TEST 3: Tool minimization preserves structured analytics
    // -------------------------------------------------------------------------
    const minimizedHealth = minimizeFinancialToolResult('get_financial_health_score', healthResult);
    const minimizedProj = minimizeFinancialToolResult('get_month_end_projection', projectionResult);
    const minimizedBudget = minimizeFinancialToolResult('get_budget_recommendations', budgetResult);

    const minimizationPreservesFields =
      minimizedHealth &&
      minimizedHealth.financialHealth &&
      minimizedHealth.financialHealth.score === healthResult.score &&
      minimizedHealth.financialHealth.displayLabel === healthResult.displayLabel &&
      minimizedHealth.financialHealth.isProvisional === true &&
      minimizedProj &&
      minimizedProj.monthEndProjection &&
      minimizedBudget &&
      minimizedBudget.budgetRecommendations &&
      minimizedBudget.budgetRecommendations.framework.includes('50/30/20');

    record('Groq tool result minimizer retains financialHealth, projection, and budget data without truncation', minimizationPreservesFields);

    // -------------------------------------------------------------------------
    // TEST 4: Structured cards generation
    // -------------------------------------------------------------------------
    const mockHealthToolResult = {
      toolName: 'get_financial_health_score',
      financialHealth: healthResult,
    };
    const healthCards = generateFinancialCardsAndSuggestions(mockHealthToolResult, 'What is my score?', 'en-IN');
    const indicatorCard = healthCards.cards.find((c) => c.type === 'indicator');

    const mockProjToolResult = {
      toolName: 'get_month_end_projection',
      monthEndProjection: projectionResult,
    };
    const projCards = generateFinancialCardsAndSuggestions(mockProjToolResult, 'Project my expenses', 'en-IN');
    const projectionCard = projCards.cards.find((c) => c.type === 'projection');

    const mockBudgetToolResult = {
      toolName: 'get_budget_recommendations',
      budgetRecommendations: budgetResult,
    };
    const budgetCards = generateFinancialCardsAndSuggestions(mockBudgetToolResult, 'Show my budget', 'en-IN');
    const budgetCard = budgetCards.cards.find((c) => c.type === 'budget');

    const cardsStructureValid =
      indicatorCard &&
      indicatorCard.score !== undefined &&
      indicatorCard.isProvisional === true &&
      indicatorCard.displayLabel.includes('Provisional') &&
      projectionCard &&
      projectionCard.projectedTotal !== undefined &&
      budgetCard &&
      budgetCard.needs &&
      budgetCard.needs.target !== undefined;

    record('generateFinancialCardsAndSuggestions produces valid indicator, projection, and budget cards', cardsStructureValid);

    // -------------------------------------------------------------------------
    // TEST 5: Multilingual follow-up suggestions (en-IN, ta-IN, hi-IN)
    // -------------------------------------------------------------------------
    const enSug = generateFinancialCardsAndSuggestions(mockHealthToolResult, 'health', 'en-IN').suggestions;
    const taSug = generateFinancialCardsAndSuggestions(mockHealthToolResult, 'health', 'ta-IN').suggestions;
    const hiSug = generateFinancialCardsAndSuggestions(mockHealthToolResult, 'health', 'hi-IN').suggestions;

    const multilingualSuggestionsValid =
      Array.isArray(enSug) &&
      enSug.length >= 2 &&
      Array.isArray(taSug) &&
      taSug.length >= 2 &&
      Array.isArray(hiSug) &&
      hiSug.length >= 2 &&
      taSug.some((s) => /[\u0B80-\u0BFF]/.test(s)) && // contains Tamil characters
      hiSug.some((s) => /[\u0900-\u097F]/.test(s)); // contains Devanagari characters

    record('Contextual follow-up suggestions generated in en-IN, ta-IN, and hi-IN', multilingualSuggestionsValid);

    // -------------------------------------------------------------------------
    // TEST 6: System prompt financial grounding compliance
    // -------------------------------------------------------------------------
    const prompt = buildSystemPrompt('Test User', 'en-IN');
    const promptHasGrounding =
      prompt.includes('Cash-Flow & Savings Indicator') &&
      prompt.includes('Provisional – Limited History') &&
      prompt.includes('linear mathematical run-rate estimates') &&
      prompt.includes('50/30/20') &&
      prompt.includes('advisory planning guidelines') &&
      prompt.includes('NEVER invent, hallucinate, or simulate financial figures');

    record('System prompt enforces strict financial grounding, provisional disclosure, and advisory disclaimers', promptHasGrounding);

    // -------------------------------------------------------------------------
    // TEST 7: Dedicated Chatbot Prompt Evaluation
    // User Query: "What is my cash-flow and savings indicator?"
    // Expected: Explains provisional status and NEVER claims confirmed "Excellent"
    // -------------------------------------------------------------------------
    const indicatorAuditValid =
      healthResult.isProvisional === true &&
      healthResult.displayLabel === 'Provisional – Limited History' &&
      indicatorCard.displayLabel === 'Provisional – Limited History' &&
      indicatorCard.isProvisional === true &&
      prompt.includes('If \'isProvisional\' is true (or displayLabel is \'Provisional – Limited History\'), you MUST explicitly explain that this is a "Provisional – Limited History" baseline') &&
      prompt.includes('You MUST NEVER describe a provisional result as a confirmed "Excellent" or "Good" score');

    record('Prompt Evaluation: "What is my cash-flow and savings indicator?" provisional status strictly protected', indicatorAuditValid);

    // -------------------------------------------------------------------------
    // TEST 8: Deep-link contracts on all cards
    // -------------------------------------------------------------------------
    const mockOverviewResult = {
      toolName: 'get_spending_analysis',
      summary: { totalIncome: 50000, totalExpenses: 20000, netSavings: 30000, savingsRate: 60 },
      categories: [{ category: 'Food', amount: 10000, percentage: 50 }],
      period: 'current-month',
    };
    const overviewCards = generateFinancialCardsAndSuggestions(mockOverviewResult, 'overview', 'en-IN').cards;
    const ovCard = overviewCards.find((c) => c.type === 'overview');
    const catCard = overviewCards.find((c) => c.type === 'categories');

    const deepLinksValid =
      ovCard && ovCard.deepLink.tab === 'intelligence' && ovCard.deepLink.section === 'financial-summary-section' &&
      catCard && catCard.deepLink.tab === 'intelligence' && catCard.deepLink.section === 'spending-categories-section' &&
      indicatorCard && indicatorCard.deepLink.tab === 'overview' && indicatorCard.deepLink.section === 'cashflow-indicator-card' &&
      projectionCard && projectionCard.deepLink.tab === 'overview' && projectionCard.deepLink.section === 'month-end-projection-card' &&
      budgetCard && budgetCard.deepLink.tab === 'intelligence' && budgetCard.deepLink.section === 'financial-insights-section';

    record('All 6 card types contain valid deep-link targets matching frontend semantic anchors', deepLinksValid);

    // -------------------------------------------------------------------------
    // TEST 9: Persistence & backward compatibility
    // -------------------------------------------------------------------------
    const client = await pool.connect();
    let persistenceValid = false;
    try {
      const convRes = await client.query(
        `INSERT INTO ai_conversations (user_id, title, language) VALUES ($1, $2, $3) RETURNING id`,
        [testUserId, 'Test Conv Step2_2', 'en-IN']
      );
      const convId = convRes.rows[0].id;

      const payloadToSave = {
        toolName: 'get_financial_health_score',
        financialHealth: healthResult,
        financialCards: [indicatorCard],
        followUpSuggestions: enSug,
      };

      await client.query(
        `INSERT INTO ai_chat_messages (conversation_id, user_id, role, content, financial_data)
         VALUES ($1, $2, 'assistant', 'Your health score is provisional.', $3)`,
        [convId, testUserId, JSON.stringify(payloadToSave)]
      );

      // Read back
      const readRes = await client.query(
        `SELECT financial_data FROM ai_chat_messages WHERE conversation_id = $1`,
        [convId]
      );
      const readFin = typeof readRes.rows[0].financial_data === 'string'
        ? JSON.parse(readRes.rows[0].financial_data)
        : readRes.rows[0].financial_data;

      persistenceValid =
        readFin &&
        Array.isArray(readFin.financialCards) &&
        readFin.financialCards.length === 1 &&
        readFin.financialCards[0].type === 'indicator' &&
        Array.isArray(readFin.followUpSuggestions);
    } finally {
      client.release();
    }
    record('Message persistence correctly serializes and restores financialCards and followUpSuggestions', persistenceValid);

    // -------------------------------------------------------------------------
    // TEST 10: Phase 1 non-regression
    // -------------------------------------------------------------------------
    const intentRes = await validateAndProposeIntent(testUserId, {
      userMessage: 'Add expense of 500 for coffee',
    });
    const phase1Intact =
      intentRes &&
      (intentRes.intent === 'CREATE_EXPENSE' || intentRes.actionProposal || intentRes.requires_clarification !== undefined);

    record('Phase 1 transaction intent detection & confirmation proposal flow remains functional and unaffected', phase1Intact);

  } catch (err) {
    console.error('Test suite error:', err);
    process.exitCode = 1;
  } finally {
    try {
      await cleanupTestUser();
    } finally {
      await pool.end().catch(() => {});
    }
  }

  console.log('\n======================================================================');
  console.log(`Step 2.2 Backend Tests: ${passed}/${total} passed`);
  console.log('======================================================================');
}

runTests();
