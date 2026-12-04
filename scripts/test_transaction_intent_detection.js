/**
 * STS FINTECH PRIVATE LIMITED
 * AI Transaction Assistant - Step 2.2: Structured Transaction Intent Detection Verification Suite
 *
 * Verifies all required test scenarios:
 * [Core Step 2 Scenarios 1-15]:
 * 1.  CREATE_EXPENSE intent recognition
 * 2.  CREATE_FIXED_EXPENSE intent recognition
 * 3.  CREATE_INCOME intent recognition
 * 4.  CREATE_FIXED_INCOME intent recognition
 * 5.  SEARCH_TRANSACTIONS intent recognition (safe read-only)
 * 6.  UPDATE_TRANSACTION intent recognition (proposal only, requires target)
 * 7.  DELETE_TRANSACTION intent recognition (proposal only, requires target)
 * 8.  Missing amount handling (prompts for clarification)
 * 9.  Missing description/name handling (prompts for clarification)
 * 10. Ambiguous deletion handling (single vs multiple candidate disambiguation)
 * 11. UNKNOWN intent handling (graceful guidance)
 * 12. Invalid record type rejection (strict validation)
 * 13. Malformed structured LLM output handling (robust error boundary)
 * 14. Existing read-only tools regression tests (all 10 original tools functional)
 * 15. Database mutation prevention assertion (records count before == records count after)
 *
 * [Step 2.2 Targeted Scenarios A-J]:
 * A. Delete using amount only with a single unrelated record (does NOT match unrelated record)
 * B. Delete using amount only when multiple records exist (prompts for disambiguation)
 * C. Exact amount match (proposes deletion of exact record)
 * D. No matching amount (clarification prompt when amount does not exist)
 * E. Amount combined with a keyword (disambiguates same-amount records)
 * F. Update using amount only (target_amount matching)
 * G. Invalid calendar dates (2026-02-30, 2026-13-01, 2026-00-10, malformed)
 * H. Valid leap-year date (2024-02-29 accepted, 2026-02-29 rejected)
 * I. Existing keyword search behavior preserved
 * J. User isolation (User A cannot match or delete User B's amount records)
 */

const assert = require('assert');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const pool = require('../db');
const { assertTestDatabase, createRandomArgon2Hash } = require('./testDbGuard');
const {
  SUPPORTED_INTENTS,
  INTENT_TO_RECORD_TYPE,
  VALID_RECORD_TYPES,
  STANDARD_CATEGORIES,
  TRANSACTION_INTENT_TOOL_DEFINITION,
  validateCalendarDate,
  normalizeDate,
  searchUserTransactions,
  validateAndProposeIntent,
} = require('../services/transactionIntent.service');

const {
  executeFinancialTool,
  FINANCIAL_TOOL_DEFINITIONS,
} = require('../services/financialTools.service');

const {
  processChatMessage,
  buildSystemPrompt,
} = require('../services/aiChatbot.service');

// Helper to query table row count
async function getTableRowCount(tableName) {
  try {
    const res = await pool.query(`SELECT COUNT(*)::int AS count FROM ${tableName};`);
    return res.rows[0].count;
  } catch (err) {
    return null;
  }
}

// Track financial tables to assert zero mutation
const FINANCIAL_TABLES = [
  'segregation',
  'finance_records',
  'incomes',
  'expenses',
  'fixed_incomes',
  'fixed_expenses',
  'bills',
];

async function getFinancialTableCounts() {
  const counts = {};
  for (const table of FINANCIAL_TABLES) {
    const c = await getTableRowCount(table);
    if (c !== null) {
      counts[table] = c;
    }
  }
  return counts;
}

async function runTestSuite() {
  console.log('========================================================================');
  console.log('🚀 STS FINTECH - STEP 2.2: TRANSACTION INTENT & DATE VALIDATION SUITE');
  console.log('========================================================================\n');

  let passedTests = 0;
  const totalTests = 25; // 15 core + 10 Step 2.2 tests

  await assertTestDatabase(pool);

  // -------------------------------------------------------------------------
  // Baseline: Capture Database Row Counts (Pre-Test Snapshot)
  // -------------------------------------------------------------------------
  console.log('📊 Capturing pre-test database snapshot to enforce ZERO-MUTATION invariant...');
  const countsBefore = await getFinancialTableCounts();
  console.log('  Active financial table row counts before tests:', countsBefore);

  let testUserId = null;
  let testUserBId = null;
  let testTx1Id = null;
  let testTx2Id = null;
  let testTx3Id = null;
  let userBTxId = null;

  try {
    // 1. Setup primary test user
    const userRes = await pool.query(
      `SELECT id FROM users WHERE email = 'intent_test_user@stsfintech.com';`
    );
    if (userRes.rows.length > 0) {
      testUserId = userRes.rows[0].id;
    } else {
      const hashA = await createRandomArgon2Hash();
      const newUser = await pool.query(
        `INSERT INTO users (full_name, name, email, password_hash)
         VALUES ('Intent Test User', 'Intent Test User', 'intent_test_user@stsfintech.com', $1)
         RETURNING id;`,
        [hashA]
      );
      testUserId = newUser.rows[0].id;
    }

    // 2. Setup secondary test user for isolation testing (User B)
    const userBRes = await pool.query(
      `SELECT id FROM users WHERE email = 'intent_user_b@stsfintech.com';`
    );
    if (userBRes.rows.length > 0) {
      testUserBId = userBRes.rows[0].id;
    } else {
      const hashB = await createRandomArgon2Hash();
      const newUserB = await pool.query(
        `INSERT INTO users (full_name, name, email, password_hash)
         VALUES ('Intent User B', 'Intent User B', 'intent_user_b@stsfintech.com', $1)
         RETURNING id;`,
        [hashB]
      );
      testUserBId = newUserB.rows[0].id;
    }

    // Clean any prior fixtures
    await pool.query(
      `DELETE FROM segregation WHERE user_id IN ($1, $2) AND name LIKE 'INTENT_TEST_%';`,
      [testUserId, testUserBId]
    );

    // Seed User A fixtures:
    // Tx1: ₹450.00 'INTENT_TEST_LUNCH'
    const s1 = await pool.query(
      `INSERT INTO segregation (user_id, type, name, description, amount, date, time, schedule, category, associated_wallet)
       VALUES ($1, 'additional_expense', 'INTENT_TEST_LUNCH', 'Client team lunch', 450.00, CURRENT_DATE, '13:00', 'One-time', 'Food & Dining', 'Primary Wallet')
       RETURNING id;`,
      [testUserId]
    );
    testTx1Id = s1.rows[0].id;

    // Tx2: ₹350.00 'INTENT_TEST_COFFEE'
    const s2 = await pool.query(
      `INSERT INTO segregation (user_id, type, name, description, amount, date, time, schedule, category, associated_wallet)
       VALUES ($1, 'additional_expense', 'INTENT_TEST_COFFEE', 'Starbucks coffee meeting', 350.00, CURRENT_DATE, '15:30', 'One-time', 'Food & Dining', 'Primary Wallet')
       RETURNING id;`,
      [testUserId]
    );
    testTx2Id = s2.rows[0].id;

    // Tx3: ₹500.00 'INTENT_TEST_GROCERY_A' (for multi-match testing)
    const s3 = await pool.query(
      `INSERT INTO segregation (user_id, type, name, description, amount, date, time, schedule, category, associated_wallet)
       VALUES ($1, 'additional_expense', 'INTENT_TEST_GROCERY_A', 'Supermarket grocery', 500.00, CURRENT_DATE, '17:00', 'One-time', 'Groceries', 'Primary Wallet')
       RETURNING id;`,
      [testUserId]
    );
    testTx3Id = s3.rows[0].id;

    // Tx4: ₹500.00 'INTENT_TEST_GROCERY_B' (second ₹500 transaction for multi-match testing)
    const s4 = await pool.query(
      `INSERT INTO segregation (user_id, type, name, description, amount, date, time, schedule, category, associated_wallet)
       VALUES ($1, 'additional_expense', 'INTENT_TEST_GROCERY_B', 'Pharmacy medicines', 500.00, CURRENT_DATE, '18:00', 'One-time', 'Healthcare', 'Primary Wallet')
       RETURNING id;`,
      [testUserId]
    );

    // Seed User B fixture:
    // ₹450.00 'INTENT_TEST_USER_B_EXPENSE' (same amount as User A's Tx1 to verify isolation)
    const sB = await pool.query(
      `INSERT INTO segregation (user_id, type, name, description, amount, date, time, schedule, category, associated_wallet)
       VALUES ($1, 'additional_expense', 'INTENT_TEST_USER_B_EXPENSE', 'User B Private Expense', 450.00, CURRENT_DATE, '12:00', 'One-time', 'General', 'Primary Wallet')
       RETURNING id;`,
      [testUserBId]
    );
    userBTxId = sB.rows[0].id;

    console.log(`  Seeded test fixtures: User A (Tx1=#${testTx1Id}, Tx2=#${testTx2Id}, Tx3=#${testTx3Id}), User B (TxB=#${userBTxId})\n`);

    // Re-snapshot after fixture setup
    const fixtureBaselineCounts = await getFinancialTableCounts();

    // -------------------------------------------------------------------------
    // TEST 1: CREATE_EXPENSE Intent Recognition
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 1] Verifying CREATE_EXPENSE intent recognition and proposal...');
    const expenseProposal = await validateAndProposeIntent(testUserId, {
      intent: 'CREATE_EXPENSE',
      amount: 520.5,
      name: 'Dinner at Barbeque Nation',
      description: 'Dinner with colleagues',
      category: 'Food & Dining',
      date: 'today',
      associated_wallet: 'HDFC Corporate Account',
    });

    assert.strictEqual(expenseProposal.intent, 'CREATE_EXPENSE');
    assert.strictEqual(expenseProposal.record_type, 'additional_expense');
    assert.strictEqual(expenseProposal.requires_clarification, false);
    assert.strictEqual(expenseProposal.missing_fields.length, 0);
    assert.ok(expenseProposal.actionProposal, 'actionProposal must be present');
    assert.strictEqual(expenseProposal.actionProposal.action, 'PROPOSE_TRANSACTION_CREATE');
    assert.strictEqual(expenseProposal.actionProposal.status, 'PROPOSED_PENDING_CONFIRMATION');
    assert.strictEqual(expenseProposal.actionProposal.record_type, 'additional_expense');
    assert.strictEqual(expenseProposal.actionProposal.amount, 520.5);
    assert.strictEqual(expenseProposal.actionProposal.name, 'Dinner at Barbeque Nation');
    assert.strictEqual(expenseProposal.actionProposal.category, 'Food & Dining');
    assert.strictEqual(expenseProposal.actionProposal.schedule, 'One-time');
    assert.strictEqual(expenseProposal.actionProposal.requires_confirmation, true);
    console.log('  ✔ CREATE_EXPENSE successfully parsed into structured proposal.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 2: CREATE_FIXED_EXPENSE Intent Recognition
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 2] Verifying CREATE_FIXED_EXPENSE intent recognition and proposal...');
    const fixedExpenseProposal = await validateAndProposeIntent(testUserId, {
      intent: 'CREATE_FIXED_EXPENSE',
      amount: 22000,
      name: 'Apartment Monthly Rent',
      category: 'Housing & Rent',
      schedule: 'Monthly (1st)',
    });

    assert.strictEqual(fixedExpenseProposal.intent, 'CREATE_FIXED_EXPENSE');
    assert.strictEqual(fixedExpenseProposal.record_type, 'fixed_expense');
    assert.strictEqual(fixedExpenseProposal.requires_clarification, false);
    assert.ok(fixedExpenseProposal.actionProposal);
    assert.strictEqual(fixedExpenseProposal.actionProposal.record_type, 'fixed_expense');
    assert.strictEqual(fixedExpenseProposal.actionProposal.amount, 22000);
    assert.strictEqual(fixedExpenseProposal.actionProposal.schedule, 'Monthly (1st)');
    assert.strictEqual(fixedExpenseProposal.actionProposal.requires_confirmation, true);
    console.log('  ✔ CREATE_FIXED_EXPENSE successfully parsed into structured proposal.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 3: CREATE_INCOME Intent Recognition
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 3] Verifying CREATE_INCOME intent recognition and proposal...');
    const incomeProposal = await validateAndProposeIntent(testUserId, {
      intent: 'CREATE_INCOME',
      amount: 18500,
      name: 'Advisory Retainer Fee',
      category: 'Consulting',
    });

    assert.strictEqual(incomeProposal.intent, 'CREATE_INCOME');
    assert.strictEqual(incomeProposal.record_type, 'additional_income');
    assert.strictEqual(incomeProposal.requires_clarification, false);
    assert.ok(incomeProposal.actionProposal);
    assert.strictEqual(incomeProposal.actionProposal.record_type, 'additional_income');
    assert.strictEqual(incomeProposal.actionProposal.amount, 18500);
    assert.strictEqual(incomeProposal.actionProposal.name, 'Advisory Retainer Fee');
    assert.strictEqual(incomeProposal.actionProposal.schedule, 'One-time');
    assert.strictEqual(incomeProposal.actionProposal.requires_confirmation, true);
    console.log('  ✔ CREATE_INCOME successfully parsed into structured proposal.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 4: CREATE_FIXED_INCOME Intent Recognition
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 4] Verifying CREATE_FIXED_INCOME intent recognition and proposal...');
    const fixedIncomeProposal = await validateAndProposeIntent(testUserId, {
      intent: 'CREATE_FIXED_INCOME',
      amount: 110000,
      name: 'Monthly Executive Salary',
      category: 'Payroll & Salaries',
      schedule: 'Monthly (1st)',
    });

    assert.strictEqual(fixedIncomeProposal.intent, 'CREATE_FIXED_INCOME');
    assert.strictEqual(fixedIncomeProposal.record_type, 'fixed_income');
    assert.strictEqual(fixedIncomeProposal.requires_clarification, false);
    assert.ok(fixedIncomeProposal.actionProposal);
    assert.strictEqual(fixedIncomeProposal.actionProposal.record_type, 'fixed_income');
    assert.strictEqual(fixedIncomeProposal.actionProposal.amount, 110000);
    assert.strictEqual(fixedIncomeProposal.actionProposal.schedule, 'Monthly (1st)');
    assert.strictEqual(fixedIncomeProposal.actionProposal.requires_confirmation, true);
    console.log('  ✔ CREATE_FIXED_INCOME successfully parsed into structured proposal.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 5: SEARCH_TRANSACTIONS Intent Recognition (Safe Read-Only)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 5] Verifying SEARCH_TRANSACTIONS safe read-only search...');
    const searchRes = await validateAndProposeIntent(testUserId, {
      intent: 'SEARCH_TRANSACTIONS',
      search_query: 'INTENT_TEST',
    });

    assert.strictEqual(searchRes.intent, 'SEARCH_TRANSACTIONS');
    assert.strictEqual(searchRes.requires_clarification, false);
    assert.ok(Array.isArray(searchRes.candidates));
    assert.ok(searchRes.candidates.length >= 2);
    assert.ok(searchRes.candidates.some((c) => c.name === 'INTENT_TEST_LUNCH'));
    assert.ok(searchRes.candidates.some((c) => c.name === 'INTENT_TEST_COFFEE'));

    // Check dispatch via executeFinancialTool with amount
    const toolSearch = await executeFinancialTool(testUserId, 'searchTransactions', {
      query: 'INTENT_TEST_LUNCH',
      amount: 450.0,
    });
    assert.strictEqual(toolSearch.currency, 'INR');
    assert.strictEqual(toolSearch.count, 1);
    assert.strictEqual(toolSearch.transactions[0].name, 'INTENT_TEST_LUNCH');
    assert.strictEqual(toolSearch.transactions[0].amount, 450);
    console.log('  ✔ SEARCH_TRANSACTIONS correctly performs safe parameterized ledger search with amount.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 6: UPDATE_TRANSACTION Intent Recognition (Proposal Only)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 6] Verifying UPDATE_TRANSACTION intent recognition...');
    const updateProposal = await validateAndProposeIntent(testUserId, {
      intent: 'UPDATE_TRANSACTION',
      target_transaction_id: testTx1Id,
      amount: 600.0,
      name: 'Client Team Lunch & Desserts',
      category: 'Food & Dining',
    });

    assert.strictEqual(updateProposal.intent, 'UPDATE_TRANSACTION');
    assert.strictEqual(updateProposal.record_type, 'additional_expense');
    assert.strictEqual(updateProposal.requires_clarification, false);
    assert.ok(updateProposal.actionProposal);
    assert.strictEqual(updateProposal.actionProposal.action, 'PROPOSE_TRANSACTION_UPDATE');
    assert.strictEqual(updateProposal.actionProposal.status, 'PROPOSED_PENDING_CONFIRMATION');
    assert.strictEqual(updateProposal.actionProposal.target_transaction_id, testTx1Id);
    assert.strictEqual(updateProposal.actionProposal.original_record.amount, 450);
    assert.strictEqual(updateProposal.actionProposal.proposed_changes.amount, 600);
    assert.strictEqual(updateProposal.actionProposal.proposed_changes.name, 'Client Team Lunch & Desserts');
    assert.strictEqual(updateProposal.actionProposal.requires_confirmation, true);

    // Verify database row was NOT modified
    const dbCheckUpdate = await pool.query(`SELECT amount, name FROM segregation WHERE id = $1;`, [testTx1Id]);
    assert.strictEqual(parseFloat(dbCheckUpdate.rows[0].amount), 450, 'Original record amount must remain unchanged');
    assert.strictEqual(dbCheckUpdate.rows[0].name, 'INTENT_TEST_LUNCH', 'Original name must remain unchanged');
    console.log('  ✔ UPDATE_TRANSACTION generated proposal with ZERO database modifications.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 7: DELETE_TRANSACTION Intent Recognition (Proposal Only)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 7] Verifying DELETE_TRANSACTION intent recognition...');
    const deleteProposal = await validateAndProposeIntent(testUserId, {
      intent: 'DELETE_TRANSACTION',
      target_transaction_id: testTx2Id,
    });

    assert.strictEqual(deleteProposal.intent, 'DELETE_TRANSACTION');
    assert.strictEqual(deleteProposal.record_type, 'additional_expense');
    assert.strictEqual(deleteProposal.requires_clarification, false);
    assert.ok(deleteProposal.actionProposal);
    assert.strictEqual(deleteProposal.actionProposal.action, 'PROPOSE_TRANSACTION_DELETE');
    assert.strictEqual(deleteProposal.actionProposal.status, 'PROPOSED_PENDING_CONFIRMATION');
    assert.strictEqual(deleteProposal.actionProposal.target_transaction_id, testTx2Id);
    assert.strictEqual(deleteProposal.actionProposal.amount, 350);
    assert.strictEqual(deleteProposal.actionProposal.requires_confirmation, true);

    // Verify database row was NOT deleted
    const dbCheckDelete = await pool.query(`SELECT id FROM segregation WHERE id = $1;`, [testTx2Id]);
    assert.strictEqual(dbCheckDelete.rows.length, 1, 'Target record must NOT be deleted from database');
    console.log('  ✔ DELETE_TRANSACTION generated proposal with ZERO database deletions.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 8: Missing Amount Handling
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 8] Verifying handling of missing amount in creation requests...');
    const missingAmountCase1 = await validateAndProposeIntent(testUserId, {
      intent: 'CREATE_EXPENSE',
      name: 'Coffee at Blue Tokai',
    });
    assert.strictEqual(missingAmountCase1.requires_clarification, true);
    assert.ok(missingAmountCase1.missing_fields.includes('amount'));
    assert.strictEqual(missingAmountCase1.actionProposal, null);

    const missingAmountCase2 = await validateAndProposeIntent(testUserId, {
      intent: 'CREATE_EXPENSE',
      amount: 0,
      name: 'Coffee',
    });
    assert.strictEqual(missingAmountCase2.requires_clarification, true);
    assert.ok(missingAmountCase2.missing_fields.includes('amount'));

    const missingAmountCase3 = await validateAndProposeIntent(testUserId, {
      intent: 'CREATE_EXPENSE',
      amount: -150,
      name: 'Coffee',
    });
    assert.strictEqual(missingAmountCase3.requires_clarification, true);
    assert.ok(missingAmountCase3.missing_fields.includes('amount'));
    console.log('  ✔ Missing or invalid amounts correctly trigger clarification prompts.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 9: Missing Description/Name Handling
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 9] Verifying handling of missing description/name in creation requests...');
    const missingNameCase1 = await validateAndProposeIntent(testUserId, {
      intent: 'CREATE_EXPENSE',
      amount: 500,
    });
    assert.strictEqual(missingNameCase1.requires_clarification, true);
    assert.ok(missingNameCase1.missing_fields.includes('name'));
    assert.strictEqual(missingNameCase1.actionProposal, null);
    assert.ok(missingNameCase1.clarification_prompt.toLowerCase().includes('what'));

    const missingNameCase2 = await validateAndProposeIntent(testUserId, {
      intent: 'CREATE_INCOME',
      amount: 50000,
      name: '   ',
    });
    assert.strictEqual(missingNameCase2.requires_clarification, true);
    assert.ok(missingNameCase2.missing_fields.includes('name'));
    console.log('  ✔ Missing name/description correctly triggers clarification prompt.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 10: Ambiguous Deletion Handling
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 10] Verifying ambiguous deletion request handling...');
    const ambiguousNoTarget = await validateAndProposeIntent(testUserId, {
      intent: 'DELETE_TRANSACTION',
    });
    assert.strictEqual(ambiguousNoTarget.requires_clarification, true);
    assert.ok(ambiguousNoTarget.missing_fields.includes('target_transaction_id'));
    assert.strictEqual(ambiguousNoTarget.actionProposal, null);

    const nonExistentId = await validateAndProposeIntent(testUserId, {
      intent: 'DELETE_TRANSACTION',
      target_transaction_id: 99999999,
    });
    assert.strictEqual(nonExistentId.requires_clarification, true);
    assert.strictEqual(nonExistentId.actionProposal, null);
    console.log('  ✔ Ambiguous and non-existent deletion targets safely handled with clarification prompts.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 11: UNKNOWN Intent Handling
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 11] Verifying UNKNOWN intent handling...');
    const unknownIntent1 = await validateAndProposeIntent(testUserId, {
      intent: 'UNKNOWN',
    });
    assert.strictEqual(unknownIntent1.intent, 'UNKNOWN');
    assert.strictEqual(unknownIntent1.requires_clarification, true);
    assert.strictEqual(unknownIntent1.actionProposal, null);

    const unknownIntent2 = await validateAndProposeIntent(testUserId, {
      intent: 'BOOK_FLIGHT_TICKETS_TO_DELHI',
    });
    assert.strictEqual(unknownIntent2.intent, 'UNKNOWN');
    assert.strictEqual(unknownIntent2.requires_clarification, true);
    assert.strictEqual(unknownIntent2.actionProposal, null);
    console.log('  ✔ Unsupported or out-of-scope intents correctly normalized to UNKNOWN with guidance.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 12: Invalid Record Type Rejection
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 12] Verifying strict validation of record types...');
    assert.ok(Array.isArray(VALID_RECORD_TYPES));
    assert.deepStrictEqual(VALID_RECORD_TYPES, [
      'additional_income',
      'additional_expense',
      'fixed_income',
      'fixed_expense',
      'bill',
    ]);

    const searchWithBadType = await searchUserTransactions(testUserId, {
      type: "invalid_type'; DROP TABLE segregation;--",
    });
    assert.ok(Array.isArray(searchWithBadType), 'SQL injection or invalid type safely handled without error');
    console.log('  ✔ Invalid record types strictly rejected; SQL parameters strictly bound.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 13: Malformed Structured LLM Output Handling
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 13] Verifying malformed input handling & error boundaries...');
    const nullResult = await validateAndProposeIntent(testUserId, null);
    assert.strictEqual(nullResult.intent, 'UNKNOWN');
    assert.strictEqual(nullResult.requires_clarification, true);

    const stringResult = await validateAndProposeIntent(testUserId, 'just a string');
    assert.strictEqual(stringResult.intent, 'UNKNOWN');

    let rejectedAuth = false;
    try {
      await validateAndProposeIntent(null, { intent: 'CREATE_EXPENSE' });
    } catch (authErr) {
      rejectedAuth = true;
      assert.ok(authErr.message.includes('Authentication required') || authErr.message.includes('Valid'));
    }
    assert.strictEqual(rejectedAuth, true, 'Unauthenticated intent proposal must throw');
    console.log('  ✔ Malformed and invalid input types handled gracefully without unhandled exceptions.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 14: Existing Read-Only Tools Regression Tests
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 14] Verifying existing 10 read-only financial tools for non-regression...');
    const originalTools = [
      'getFinancialOverview',
      'getIncomeSummary',
      'getExpenseSummary',
      'getSavingsSummary',
      'getDailySpending',
      'getSpendingByCategory',
      'getTopSpendingCategories',
      'getMonthlyComparison',
      'getYearlyComparison',
      'getFinancialInsights',
    ];

    for (const toolName of originalTools) {
      const toolRes = await executeFinancialTool(testUserId, toolName, { period: '30d' });
      assert.ok(toolRes !== undefined && toolRes !== null, `${toolName} must return valid object`);
    }

    const toolNames = FINANCIAL_TOOL_DEFINITIONS.map((t) => t.function.name);
    assert.ok(toolNames.length >= 12, `Must have at least 12 tool definitions (found ${toolNames.length})`);
    const allExpectedOriginal = [...originalTools, 'proposeTransactionIntent', 'searchTransactions'];
    for (const expectedName of allExpectedOriginal) {
      assert.ok(toolNames.includes(expectedName), `Tool ${expectedName} must be present in FINANCIAL_TOOL_DEFINITIONS`);
    }

    // Security assertion: personal anomaly / spending variance must never be exposed to LLM function calling
    const anomalyToolNames = toolNames.filter((n) => /anomaly|variance|outlier/i.test(n));
    assert.strictEqual(
      anomalyToolNames.length,
      0,
      `Security violation: Anomaly/variance tools must NOT be registered in FINANCIAL_TOOL_DEFINITIONS to preserve LLM privacy: ${anomalyToolNames.join(', ')}`
    );
    console.log('  ✔ All 10 existing read-only tools and tool definitions preserved without regressions.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // [STEP 2.2 TARGETED TESTS A - J]
    // -------------------------------------------------------------------------

    // -------------------------------------------------------------------------
    // TEST A: Delete using amount only with a single unrelated record (M-1 resolution)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST A] Verifying amount-only delete does NOT select an unrelated single record (M-1 fix)...');
    // Setup isolated user with exactly 1 unrelated transaction of ₹80,000 (Salary)
    const singleHash = await createRandomArgon2Hash();
    const singleUserRes = await pool.query(
      `INSERT INTO users (full_name, name, email, password_hash)
       VALUES ('Single Tx User', 'Single Tx User', $1, $2)
       RETURNING id;`,
      [`single_unrelated_${Date.now()}@stsfintech.com`, singleHash]
    );
    const singleUserId = singleUserRes.rows[0].id;

    await pool.query(
      `INSERT INTO segregation (user_id, type, name, description, amount, date, time, schedule, category, associated_wallet)
       VALUES ($1, 'fixed_income', 'EXECUTIVE_SALARY', 'Monthly Executive Pay', 80000.00, CURRENT_DATE, '09:00', 'Monthly (1st)', 'Payroll & Salaries', 'Primary Wallet');`,
      [singleUserId]
    );

    // User asks: "Delete ₹500" - no ₹500 record exists, only ₹80,000 exists
    const deleteAmountOnlyNoMatch = await validateAndProposeIntent(singleUserId, {
      intent: 'DELETE_TRANSACTION',
      amount: 500.0,
    });

    assert.strictEqual(deleteAmountOnlyNoMatch.requires_clarification, true, 'Must require clarification');
    assert.strictEqual(deleteAmountOnlyNoMatch.actionProposal, null, 'Must NOT propose deleting the ₹80,000 record!');
    assert.ok(deleteAmountOnlyNoMatch.clarification_prompt.includes('500'), 'Prompt must indicate ₹500 was not found');

    // Clean up single user
    await pool.query(`DELETE FROM segregation WHERE user_id = $1;`, [singleUserId]);
    await pool.query(`DELETE FROM users WHERE id = $1;`, [singleUserId]);
    console.log('  ✔ M-1 FIXED: Unrelated single record is NEVER selected when amount does not match.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST B: Delete using amount only when multiple records exist
    // -------------------------------------------------------------------------
    console.log('▶ [TEST B] Verifying amount-only delete prompts for disambiguation when multiple records match...');
    // User A has two ₹500 records (INTENT_TEST_GROCERY_A and INTENT_TEST_GROCERY_B)
    const deleteAmountMulti = await validateAndProposeIntent(testUserId, {
      intent: 'DELETE_TRANSACTION',
      amount: 500.0,
    });

    assert.strictEqual(deleteAmountMulti.requires_clarification, true);
    assert.strictEqual(deleteAmountMulti.multiple_matches, true);
    assert.strictEqual(deleteAmountMulti.actionProposal, null);
    assert.strictEqual(deleteAmountMulti.candidates.length, 2);
    assert.ok(deleteAmountMulti.clarification_prompt.includes('specify which one'));
    console.log('  ✔ Multiple matching amount records correctly trigger disambiguation prompt.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST C: Exact amount match
    // -------------------------------------------------------------------------
    console.log('▶ [TEST C] Verifying exact amount match generates proposal for unique record...');
    // User A has exactly one ₹350 record (INTENT_TEST_COFFEE)
    const deleteAmountExact = await validateAndProposeIntent(testUserId, {
      intent: 'DELETE_TRANSACTION',
      amount: 350.0,
    });

    assert.strictEqual(deleteAmountExact.requires_clarification, false);
    assert.ok(deleteAmountExact.actionProposal);
    assert.strictEqual(deleteAmountExact.actionProposal.action, 'PROPOSE_TRANSACTION_DELETE');
    assert.strictEqual(deleteAmountExact.actionProposal.target_transaction_id, testTx2Id);
    assert.strictEqual(deleteAmountExact.actionProposal.amount, 350);
    assert.strictEqual(deleteAmountExact.actionProposal.requires_confirmation, true);

    // Verify row was NOT deleted from DB
    const checkTx2 = await pool.query(`SELECT id FROM segregation WHERE id = $1;`, [testTx2Id]);
    assert.strictEqual(checkTx2.rows.length, 1, 'Exact amount proposal must NOT delete database record');
    console.log('  ✔ Exact amount match safely proposes target without deleting.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST D: No matching amount
    // -------------------------------------------------------------------------
    console.log('▶ [TEST D] Verifying no matching amount prompts clarification...');
    const deleteAmountNone = await validateAndProposeIntent(testUserId, {
      intent: 'DELETE_TRANSACTION',
      amount: 9999.99,
    });

    assert.strictEqual(deleteAmountNone.requires_clarification, true);
    assert.strictEqual(deleteAmountNone.actionProposal, null);
    assert.ok(deleteAmountNone.clarification_prompt.includes('9999.99'));
    console.log('  ✔ Non-existent amount safely handled with clarification prompt.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST E: Amount combined with a keyword
    // -------------------------------------------------------------------------
    console.log('▶ [TEST E] Verifying amount combined with keyword disambiguates records...');
    // Search with amount 500 AND keyword 'Pharmacy' -> matches only GROCERY_B
    const deleteCombined = await validateAndProposeIntent(testUserId, {
      intent: 'DELETE_TRANSACTION',
      amount: 500.0,
      search_query: 'Pharmacy',
    });

    assert.strictEqual(deleteCombined.requires_clarification, false);
    assert.ok(deleteCombined.actionProposal);
    assert.strictEqual(deleteCombined.actionProposal.name, 'INTENT_TEST_GROCERY_B');
    assert.strictEqual(deleteCombined.actionProposal.amount, 500);
    console.log('  ✔ Combined amount and keyword query resolves unique candidate cleanly.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST F: Update using amount only (target_amount)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST F] Verifying UPDATE_TRANSACTION using target_amount...');
    const updateAmountExact = await validateAndProposeIntent(testUserId, {
      intent: 'UPDATE_TRANSACTION',
      target_amount: 350.0,
      amount: 400.0, // new amount
    });

    assert.strictEqual(updateAmountExact.requires_clarification, false);
    assert.ok(updateAmountExact.actionProposal);
    assert.strictEqual(updateAmountExact.actionProposal.action, 'PROPOSE_TRANSACTION_UPDATE');
    assert.strictEqual(updateAmountExact.actionProposal.target_transaction_id, testTx2Id);
    assert.strictEqual(updateAmountExact.actionProposal.proposed_changes.amount, 400);

    // Update with non-matching target amount
    const updateAmountNotFound = await validateAndProposeIntent(testUserId, {
      intent: 'UPDATE_TRANSACTION',
      target_amount: 8888.88,
      amount: 9000.0,
    });
    assert.strictEqual(updateAmountNotFound.requires_clarification, true);
    assert.strictEqual(updateAmountNotFound.actionProposal, null);
    console.log('  ✔ Update via target_amount behaves safely and accurately.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST G: Invalid calendar dates (L-2 resolution)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST G] Verifying invalid calendar dates are strictly rejected (L-2 fix)...');
    const invalidDates = [
      '2026-02-30', // Feb 30 does not exist
      '2026-13-01', // Month 13 does not exist
      '2026-00-10', // Month 00 does not exist
      '2026-04-31', // April has only 30 days
      '2026-02-29', // 2026 is NOT a leap year
      'invalid-date',
      '2026/05/10', // wrong delimiter
    ];

    for (const badDate of invalidDates) {
      // Test direct validation helper
      const valRes = validateCalendarDate(badDate);
      assert.strictEqual(valRes.valid, false, `Date "${badDate}" must be invalid`);

      // Test normalizeDate returns null
      assert.strictEqual(normalizeDate(badDate), null, `normalizeDate("${badDate}") must return null`);

      // Test proposal rejects invalid date with clarification
      const createBadDate = await validateAndProposeIntent(testUserId, {
        intent: 'CREATE_EXPENSE',
        amount: 250,
        name: 'Bad Date Test',
        date: badDate,
      });
      assert.strictEqual(createBadDate.requires_clarification, true, `Must require clarification for "${badDate}"`);
      assert.ok(createBadDate.missing_fields.includes('date'));
      assert.strictEqual(createBadDate.actionProposal, null, `actionProposal must be null for "${badDate}"`);
    }
    console.log('  ✔ L-2 FIXED: Invalid calendar dates (Feb 30, Month 13, Month 00, non-leap Feb 29) strictly rejected.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST H: Valid leap-year date and relative dates
    // -------------------------------------------------------------------------
    console.log('▶ [TEST H] Verifying valid leap-year date (2024-02-29) and relative dates...');
    const leapDateVal = validateCalendarDate('2024-02-29');
    assert.strictEqual(leapDateVal.valid, true, '2024-02-29 must be valid (leap year)');
    assert.strictEqual(leapDateVal.date, '2024-02-29');

    // Create proposal with leap year date
    const leapProposal = await validateAndProposeIntent(testUserId, {
      intent: 'CREATE_EXPENSE',
      amount: 1200,
      name: 'Leap Day Celebration',
      date: '2024-02-29',
    });
    assert.strictEqual(leapProposal.requires_clarification, false);
    assert.strictEqual(leapProposal.actionProposal.date, '2024-02-29');

    // Test relative descriptors: today, yesterday, innikku, aaj
    for (const rel of ['today', 'yesterday', 'innikku', 'aaj']) {
      const relVal = validateCalendarDate(rel);
      assert.strictEqual(relVal.valid, true, `Relative date "${rel}" must be valid`);
      assert.ok(typeof relVal.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(relVal.date));
    }
    console.log('  ✔ Leap year date (2024-02-29) and relative dates accepted cleanly.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST I: Existing keyword search behavior preserved
    // -------------------------------------------------------------------------
    console.log('▶ [TEST I] Verifying existing keyword search behavior is completely preserved...');
    const kwSearch = await searchUserTransactions(testUserId, {
      query: 'LUNCH',
      limit: 5,
    });
    assert.ok(Array.isArray(kwSearch));
    assert.strictEqual(kwSearch.length, 1);
    assert.strictEqual(kwSearch[0].name, 'INTENT_TEST_LUNCH');
    assert.strictEqual(kwSearch[0].amount, 450);
    console.log('  ✔ Keyword search across name/description/category verified intact.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST J: User isolation (User A cannot access User B records)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST J] Verifying strict cross-user data isolation for amount and ID searches...');
    // User B has a ₹450 record (INTENT_TEST_USER_B_EXPENSE).
    // User A searches for ₹450 -> must only return User A's Tx1 (INTENT_TEST_LUNCH), NEVER User B's record!
    const userASearch450 = await searchUserTransactions(testUserId, {
      amount: 450.0,
      limit: 10,
    });
    assert.strictEqual(userASearch450.length, 1, 'User A should only see 1 ₹450 record');
    assert.strictEqual(userASearch450[0].id, testTx1Id);
    assert.strictEqual(userASearch450[0].name, 'INTENT_TEST_LUNCH');

    // User A attempts to target User B's transaction ID for deletion
    const crossDelete = await validateAndProposeIntent(testUserId, {
      intent: 'DELETE_TRANSACTION',
      target_transaction_id: userBTxId,
    });
    assert.strictEqual(crossDelete.requires_clarification, true);
    assert.strictEqual(crossDelete.actionProposal, null);
    assert.ok(crossDelete.clarification_prompt.includes('not found in your ledger records'));
    console.log('  ✔ User isolation strictly enforced; User A cannot access User B records.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 15: Database Mutation Prevention Assertion (Final Post-Suite Check)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 15] Verifying ZERO database mutations occurred during all 25 tests...');
    const countsAfter = await getFinancialTableCounts();
    console.log('  Active financial table row counts after tests:', countsAfter);

    for (const [table, baselineCount] of Object.entries(fixtureBaselineCounts)) {
      const afterCount = countsAfter[table];
      assert.strictEqual(
        afterCount,
        baselineCount,
        `ZERO MUTATION VIOLATION: Table '${table}' count changed from ${baselineCount} to ${afterCount}!`
      );
    }
    console.log('  ✔ ZERO MUTATION CONFIRMED: Financial table row counts identical before and after all tests.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // Cleanup Test Users & Fixtures
    // -------------------------------------------------------------------------
    console.log('🧹 Cleaning up test user records...');
    await pool.query(`DELETE FROM segregation WHERE user_id IN ($1, $2);`, [testUserId, testUserBId]);
    await pool.query(`DELETE FROM ai_chat_messages WHERE user_id IN ($1, $2);`, [testUserId, testUserBId]);
    await pool.query(`DELETE FROM ai_conversations WHERE user_id IN ($1, $2);`, [testUserId, testUserBId]);
    await pool.query(`DELETE FROM users WHERE id IN ($1, $2);`, [testUserId, testUserBId]);
    console.log('  ✔ Cleanup complete.');

  } catch (err) {
    console.error('❌ Test suite failed with error:', err);
    throw err;
  } finally {
    await pool.end();
  }

  console.log('\n========================================================================');
  console.log(`🎉 ALL ${passedTests}/${totalTests} TESTS (15 Core + 10 Step 2.2) PASSED SUCCESSFULLY!`);
  console.log('========================================================================');
}

runTestSuite().catch((err) => {
  console.error('Fatal execution error:', err);
  process.exit(1);
});
