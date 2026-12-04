/**
 * STS FINTECH PRIVATE LIMITED
 * AI Transaction Assistant - Step 3: Secure Backend Action Execution Verification Suite
 *
 * Verifies all security invariants, execution mechanics, and lifecycles:
 * 1.  CREATE_EXPENSE: Valid proposal preparation and atomic confirmation (single-ledger write to segregation; finance_records untouched)
 * 2.  CREATE_FIXED_EXPENSE: Fixed expense creation with default schedule
 * 3.  CREATE_INCOME: Additional income creation
 * 4.  CREATE_FIXED_INCOME: Fixed income creation
 * 5.  UPDATE_TRANSACTION: Modifies attributes in segregation atomically without touching finance_records
 * 6.  DELETE_TRANSACTION: Removes records from segregation atomically without touching finance_records
 * 7.  Validation guards: Rejects non-positive amount, empty name, invalid calendar date, invalid time, invalid record type
 * 8.  Replay protection: Rejects double confirmation / duplicate execution (HTTP 409 ALREADY_EXECUTED)
 * 9.  Cancellation lifecycle: Cancel transitions to 'cancelled', blocks confirmation, blocks cancelling executed action
 * 10. Expiration lifecycle: Actions past TTL are marked 'expired' and blocked from confirmation (HTTP 410 ACTION_EXPIRED)
 * 11. Cross-user data isolation: User B cannot view, confirm, or cancel User A's pending action (HTTP 404)
 * 12. Concurrency / Double-click protection: Parallel confirmation requests safely resolve: exactly 1 succeeds, other fails 409
 * 13. Stale proposal detection: Target modified after proposal generation rejected with 409 STALE_PROPOSAL
 * 14. Atomic rollback: Database transaction failure cleanly rolls back with zero partial writes
 * 15. Conversational Chatbot Integration: processChatMessage automatically prepares pendingAction for confirmation
 * 16. Test Fixture Cleanup: All created test records, pending actions, and test users safely cleaned up
 */

const assert = require('assert');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const pool = require('../db');
const { assertTestDatabase, createRandomArgon2Hash } = require('./testDbGuard');
const {
  preparePendingAction,
  confirmPendingAction,
  cancelPendingAction,
  getPendingAction,
} = require('../services/actionExecution.service');
const {
  validateAndProposeIntent,
} = require('../services/transactionIntent.service');
const {
  processChatMessage,
} = require('../services/aiChatbot.service');

async function runTestSuite() {
  console.log('========================================================================');
  console.log('🛡️  STS FINTECH - STEP 3: SECURE BACKEND ACTION EXECUTION SUITE');
  console.log('========================================================================\n');

  let passedTests = 0;
  const totalTests = 39;

  let testUserAId = null;
  let testUserBId = null;

  try {
    await assertTestDatabase(pool);
    // -------------------------------------------------------------------------
    // Setup Test Users
    // -------------------------------------------------------------------------
    const userARes = await pool.query(
      `SELECT id FROM users WHERE email = 'step3_user_a@stsfintech.com';`
    );
    if (userARes.rows.length > 0) {
      testUserAId = userARes.rows[0].id;
    } else {
      const dummyHashA = await createRandomArgon2Hash();
      const newUser = await pool.query(
        `INSERT INTO users (full_name, name, email, password_hash)
         VALUES ('Step3 User A', 'Step3 User A', 'step3_user_a@stsfintech.com', $1)
         RETURNING id;`,
        [dummyHashA]
      );
      testUserAId = newUser.rows[0].id;
    }

    const userBRes = await pool.query(
      `SELECT id FROM users WHERE email = 'step3_user_b@stsfintech.com';`
    );
    if (userBRes.rows.length > 0) {
      testUserBId = userBRes.rows[0].id;
    } else {
      const dummyHashB = await createRandomArgon2Hash();
      const newUserB = await pool.query(
        `INSERT INTO users (full_name, name, email, password_hash)
         VALUES ('Step3 User B', 'Step3 User B', 'step3_user_b@stsfintech.com', $1)
         RETURNING id;`,
        [dummyHashB]
      );
      testUserBId = newUserB.rows[0].id;
    }

    // Clean prior test artifacts
    await pool.query(`DELETE FROM ai_pending_actions WHERE user_id IN ($1, $2);`, [testUserAId, testUserBId]);
    await pool.query(`DELETE FROM segregation WHERE user_id IN ($1, $2);`, [testUserAId, testUserBId]);
    await pool.query(`DELETE FROM finance_records WHERE user_id IN ($1, $2);`, [testUserAId, testUserBId]);

    console.log(`👤 Initialized test users: User A (ID: ${testUserAId}), User B (ID: ${testUserBId})\n`);

    // -------------------------------------------------------------------------
    // TEST 1: CREATE_EXPENSE Execution with Dual-Write Consistency
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 1] Verifying CREATE_EXPENSE execution & dual-write consistency...');
    const createExpenseProposal = {
      action: 'PROPOSE_TRANSACTION_CREATE',
      intent: 'CREATE_EXPENSE',
      record_type: 'additional_expense',
      name: 'STEP3_TEST_LUNCH',
      description: 'Team lunch at Bistro',
      amount: 750.50,
      category: 'Food & Dining',
      date: '2026-03-15',
      time: '13:30',
      schedule: 'One-time',
      associated_wallet: 'Corporate Wallet',
    };

    const pending1 = await preparePendingAction({
      userId: testUserAId,
      actionProposal: createExpenseProposal,
    });

    assert.ok(pending1.id, 'Pending action must have UUID id');
    assert.strictEqual(pending1.status, 'pending');
    assert.strictEqual(pending1.action_type, 'CREATE_EXPENSE');
    assert.strictEqual(pending1.record_type, 'additional_expense');

    // Confirm execution
    const confirmResult1 = await confirmPendingAction(testUserAId, pending1.id);
    assert.strictEqual(confirmResult1.success, true);
    assert.strictEqual(confirmResult1.status, 'executed');
    assert.ok(confirmResult1.record.id, 'Executed record must have integer ID');
    assert.strictEqual(confirmResult1.record.amount, 750.50);

    const createdRecordId1 = confirmResult1.record.id;

    // Verify segregation ledger record
    const segCheck1 = await pool.query(
      `SELECT * FROM segregation WHERE id = $1 AND user_id = $2;`,
      [createdRecordId1, testUserAId]
    );
    assert.strictEqual(segCheck1.rows.length, 1);
    assert.strictEqual(segCheck1.rows[0].name, 'STEP3_TEST_LUNCH');
    assert.strictEqual(parseFloat(segCheck1.rows[0].amount), 750.50);

    // Verify finance_records stays untouched (single-ledger segregation write)
    const finCheck1 = await pool.query(
      `SELECT * FROM finance_records WHERE user_id = $1 AND name = 'STEP3_TEST_LUNCH';`,
      [testUserAId]
    );
    assert.strictEqual(finCheck1.rows.length, 0, 'finance_records must remain untouched on CREATE_EXPENSE');

    // Verify pending action status transitioned to executed
    const actionCheck1 = await getPendingAction(testUserAId, pending1.id);
    assert.strictEqual(actionCheck1.status, 'executed');
    assert.ok(actionCheck1.executed_at, 'executed_at timestamp must be set');

    console.log('  ✔ CREATE_EXPENSE executed atomically in segregation while leaving finance_records untouched.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 2: CREATE_FIXED_EXPENSE Execution
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 2] Verifying CREATE_FIXED_EXPENSE execution & schedule...');
    const createFixedExpProposal = {
      action: 'PROPOSE_TRANSACTION_CREATE',
      intent: 'CREATE_FIXED_EXPENSE',
      record_type: 'fixed_expense',
      name: 'STEP3_TEST_OFFICE_RENT',
      description: 'Monthly commercial lease',
      amount: 45000.00,
      category: 'Housing & Rent',
      date: '2026-04-01',
      time: '10:00',
      schedule: 'Monthly (1st)',
      associated_wallet: 'HDFC Corporate Account',
    };

    const pending2 = await preparePendingAction({
      userId: testUserAId,
      actionProposal: createFixedExpProposal,
    });
    const confirmResult2 = await confirmPendingAction(testUserAId, pending2.id);

    assert.strictEqual(confirmResult2.success, true);
    assert.strictEqual(confirmResult2.record.type, 'fixed_expense');
    assert.strictEqual(confirmResult2.record.schedule, 'Monthly (1st)');

    const segCheck2 = await pool.query(
      `SELECT * FROM segregation WHERE id = $1;`,
      [confirmResult2.record.id]
    );
    assert.strictEqual(segCheck2.rows[0].type, 'fixed_expense');

    console.log('  ✔ CREATE_FIXED_EXPENSE executed successfully with fixed_expense type and schedule.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 3: CREATE_INCOME Execution
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 3] Verifying CREATE_INCOME execution...');
    const createIncomeProposal = {
      action: 'PROPOSE_TRANSACTION_CREATE',
      intent: 'CREATE_INCOME',
      record_type: 'additional_income',
      name: 'STEP3_TEST_CONSULTING_FEE',
      description: 'Advisory payment from Client X',
      amount: 25000.00,
      category: 'Consulting',
      date: '2026-03-20',
      time: '15:00',
      schedule: 'One-time',
      associated_wallet: 'Primary Wallet',
    };

    const pending3 = await preparePendingAction({
      userId: testUserAId,
      actionProposal: createIncomeProposal,
    });
    const confirmResult3 = await confirmPendingAction(testUserAId, pending3.id);

    assert.strictEqual(confirmResult3.success, true);
    assert.strictEqual(confirmResult3.record.type, 'additional_income');
    assert.strictEqual(confirmResult3.record.amount, 25000.00);

    const segCheck3 = await pool.query(
      `SELECT * FROM segregation WHERE id = $1;`,
      [confirmResult3.record.id]
    );
    assert.strictEqual(segCheck3.rows[0].type, 'additional_income');

    console.log('  ✔ CREATE_INCOME executed successfully with additional_income type.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 4: CREATE_FIXED_INCOME Execution
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 4] Verifying CREATE_FIXED_INCOME execution...');
    const createFixedIncomeProposal = {
      action: 'PROPOSE_TRANSACTION_CREATE',
      intent: 'CREATE_FIXED_INCOME',
      record_type: 'fixed_income',
      name: 'STEP3_TEST_SALARY',
      description: 'Monthly payroll',
      amount: 150000.00,
      category: 'Payroll & Salaries',
      date: '2026-03-31',
      time: '09:00',
      schedule: 'Monthly (Last Day)',
      associated_wallet: 'Primary Salary Account',
    };

    const pending4 = await preparePendingAction({
      userId: testUserAId,
      actionProposal: createFixedIncomeProposal,
    });
    const confirmResult4 = await confirmPendingAction(testUserAId, pending4.id);

    assert.strictEqual(confirmResult4.success, true);
    assert.strictEqual(confirmResult4.record.type, 'fixed_income');
    assert.strictEqual(confirmResult4.record.amount, 150000.00);

    console.log('  ✔ CREATE_FIXED_INCOME executed successfully with fixed_income type.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 5: UPDATE_TRANSACTION Execution & Dual-Write Sync
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 5] Verifying UPDATE_TRANSACTION execution with dual-sync...');
    // Seed a transaction to update
    const seedUpdateRes = await pool.query(
      `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_ORIGINAL_COFFEE', 'Client coffee', '2026-03-10', '11:00', 'One-time', 'Food & Dining', 'Primary Wallet', 250.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const updateTargetId = seedUpdateRes.rows[0].id;

    // Dual-write to finance_records as baseline
    await pool.query(
      `INSERT INTO finance_records (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_ORIGINAL_COFFEE', 'Client coffee', '2026-03-10', '11:00', 'One-time', 'Food & Dining', 'Primary Wallet', 250.00, $1);`,
      [testUserAId]
    );

    const updateProposal = {
      action: 'PROPOSE_TRANSACTION_UPDATE',
      target_transaction_id: updateTargetId,
      original_record: {
        id: updateTargetId,
        name: 'STEP3_ORIGINAL_COFFEE',
        amount: 250.00,
      },
      proposed_changes: {
        amount: 320.00,
        name: 'STEP3_UPDATED_COFFEE_SNACKS',
        category: 'Food & Dining',
      },
    };

    const pendingUpdate = await preparePendingAction({
      userId: testUserAId,
      actionProposal: updateProposal,
      originalRecord: updateProposal.original_record,
    });

    const updateResult = await confirmPendingAction(testUserAId, pendingUpdate.id);
    assert.strictEqual(updateResult.success, true);
    assert.strictEqual(updateResult.record.amount, 320.00);
    assert.strictEqual(updateResult.record.name, 'STEP3_UPDATED_COFFEE_SNACKS');

    // Verify segregation updated
    const segUpdated = await pool.query(`SELECT * FROM segregation WHERE id = $1;`, [updateTargetId]);
    assert.strictEqual(parseFloat(segUpdated.rows[0].amount), 320.00);
    assert.strictEqual(segUpdated.rows[0].name, 'STEP3_UPDATED_COFFEE_SNACKS');

    // Verify legacy finance_records baseline row remains completely untouched
    const finUntouched = await pool.query(
      `SELECT name, amount FROM finance_records WHERE user_id = $1 AND name IN ('STEP3_ORIGINAL_COFFEE', 'STEP3_UPDATED_COFFEE_SNACKS');`,
      [testUserAId]
    );
    assert.strictEqual(finUntouched.rows.length, 1);
    assert.strictEqual(finUntouched.rows[0].name, 'STEP3_ORIGINAL_COFFEE');
    assert.strictEqual(parseFloat(finUntouched.rows[0].amount), 250.00);

    console.log('  ✔ UPDATE_TRANSACTION updated segregation atomically while leaving finance_records untouched.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 6: DELETE_TRANSACTION Execution & Dual-Write Deletion
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 6] Verifying DELETE_TRANSACTION execution with dual-deletion...');
    // Seed a transaction to delete
    const seedDeleteRes = await pool.query(
      `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_TO_DELETE', 'Temporary test', '2026-03-12', '14:00', 'One-time', 'General', 'Primary Wallet', 100.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const deleteTargetId = seedDeleteRes.rows[0].id;

    await pool.query(
      `INSERT INTO finance_records (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_TO_DELETE', 'Temporary test', '2026-03-12', '14:00', 'One-time', 'General', 'Primary Wallet', 100.00, $1);`,
      [testUserAId]
    );

    const deleteProposal = {
      action: 'PROPOSE_TRANSACTION_DELETE',
      target_transaction_id: deleteTargetId,
      name: 'STEP3_TO_DELETE',
      amount: 100.00,
    };

    const pendingDelete = await preparePendingAction({
      userId: testUserAId,
      actionProposal: deleteProposal,
    });

    const deleteResult = await confirmPendingAction(testUserAId, pendingDelete.id);
    assert.strictEqual(deleteResult.success, true);
    assert.strictEqual(deleteResult.deletedId, deleteTargetId);

    // Verify deleted from segregation
    const segDelCheck = await pool.query(`SELECT * FROM segregation WHERE id = $1;`, [deleteTargetId]);
    assert.strictEqual(segDelCheck.rows.length, 0);

    // Verify finance_records legacy row was NOT touched or deleted
    const finDelCheck = await pool.query(`SELECT * FROM finance_records WHERE user_id = $1 AND name = 'STEP3_TO_DELETE';`, [testUserAId]);
    assert.strictEqual(finDelCheck.rows.length, 1, 'finance_records legacy row must NOT be deleted');

    console.log('  ✔ DELETE_TRANSACTION removed record from segregation atomically while leaving finance_records untouched.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 7: Strict Input Validation Guards
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 7] Verifying strict input validation guards in preparePendingAction...');

    // A. Invalid amount (<= 0)
    try {
      await preparePendingAction({
        userId: testUserAId,
        actionProposal: {
          action: 'CREATE_EXPENSE',
          amount: -50,
          name: 'Invalid Amount',
          record_type: 'additional_expense',
        },
      });
      assert.fail('Should have rejected negative amount');
    } catch (err) {
      assert.strictEqual(err.code, 'INVALID_AMOUNT');
    }

    // B. Missing / empty name
    try {
      await preparePendingAction({
        userId: testUserAId,
        actionProposal: {
          action: 'CREATE_EXPENSE',
          amount: 500,
          name: '   ',
          record_type: 'additional_expense',
        },
      });
      assert.fail('Should have rejected empty name');
    } catch (err) {
      assert.strictEqual(err.code, 'INVALID_NAME');
    }

    // C. Invalid calendar date (e.g. 2026-02-30)
    try {
      await preparePendingAction({
        userId: testUserAId,
        actionProposal: {
          action: 'CREATE_EXPENSE',
          amount: 500,
          name: 'Test Date',
          date: '2026-02-30',
          record_type: 'additional_expense',
        },
      });
      assert.fail('Should have rejected invalid calendar date');
    } catch (err) {
      assert.strictEqual(err.code, 'INVALID_DATE');
    }

    // D. Invalid time format (e.g. 25:99)
    try {
      await preparePendingAction({
        userId: testUserAId,
        actionProposal: {
          action: 'CREATE_EXPENSE',
          amount: 500,
          name: 'Test Time',
          time: '25:99',
          record_type: 'additional_expense',
        },
      });
      assert.fail('Should have rejected invalid time');
    } catch (err) {
      assert.strictEqual(err.code, 'INVALID_TIME');
    }

    // E. Invalid record type
    try {
      await preparePendingAction({
        userId: testUserAId,
        actionProposal: {
          action: 'CREATE_EXPENSE',
          amount: 500,
          name: 'Test Record Type',
          record_type: 'unauthorized_type',
        },
      });
      assert.fail('Should have rejected invalid record type');
    } catch (err) {
      assert.strictEqual(err.code, 'INVALID_RECORD_TYPE');
    }

    // F. Missing target ID in UPDATE
    try {
      await preparePendingAction({
        userId: testUserAId,
        actionProposal: {
          action: 'UPDATE_TRANSACTION',
          proposed_changes: { amount: 500 },
        },
      });
      assert.fail('Should have rejected update without target_id');
    } catch (err) {
      assert.strictEqual(err.code, 'MISSING_TARGET_ID');
    }

    console.log('  ✔ All input validation guards strictly enforced with appropriate error codes.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 8: Replay / Double-Execution Protection (409 ALREADY_EXECUTED)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 8] Verifying replay / double-execution protection...');
    // pending1 was already confirmed and executed in TEST 1
    try {
      await confirmPendingAction(testUserAId, pending1.id);
      assert.fail('Should have rejected second confirmation attempt');
    } catch (err) {
      assert.strictEqual(err.status, 409);
      assert.strictEqual(err.code, 'ALREADY_EXECUTED');
    }
    console.log('  ✔ Replay attempt on executed action rejected with HTTP 409 ALREADY_EXECUTED.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 9: Action Cancellation Lifecycle
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 9] Verifying action cancellation lifecycle...');
    const cancelCandidate = await preparePendingAction({
      userId: testUserAId,
      actionProposal: {
        action: 'CREATE_EXPENSE',
        record_type: 'additional_expense',
        name: 'STEP3_TO_CANCEL',
        amount: 888.00,
      },
    });

    const cancelRes = await cancelPendingAction(testUserAId, cancelCandidate.id);
    assert.strictEqual(cancelRes.success, true);
    assert.strictEqual(cancelRes.status, 'cancelled');

    // Attempting to confirm cancelled action must fail
    try {
      await confirmPendingAction(testUserAId, cancelCandidate.id);
      assert.fail('Should have rejected confirmation of cancelled action');
    } catch (err) {
      assert.strictEqual(err.status, 409);
      assert.strictEqual(err.code, 'ACTION_CANCELLED');
    }

    // Attempting to cancel an already executed action must fail
    try {
      await cancelPendingAction(testUserAId, pending1.id);
      assert.fail('Should have rejected cancellation of executed action');
    } catch (err) {
      assert.strictEqual(err.status, 409);
      assert.strictEqual(err.code, 'ALREADY_EXECUTED');
    }

    console.log('  ✔ Cancellation lifecycle enforced: cancelled actions blocked; executed actions cannot be cancelled.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 10: Expiration Lifecycle (HTTP 410 ACTION_EXPIRED)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 10] Verifying expiration lifecycle & rejection...');
    const expireCandidate = await preparePendingAction({
      userId: testUserAId,
      actionProposal: {
        action: 'CREATE_EXPENSE',
        record_type: 'additional_expense',
        name: 'STEP3_TO_EXPIRE',
        amount: 999.00,
      },
    });

    // Manually backdate expiration to 1 hour ago
    await pool.query(
      `UPDATE ai_pending_actions SET expires_at = CURRENT_TIMESTAMP - INTERVAL '1 hour' WHERE id = $1;`,
      [expireCandidate.id]
    );

    // Confirmation must be rejected with 410 ACTION_EXPIRED
    try {
      await confirmPendingAction(testUserAId, expireCandidate.id);
      assert.fail('Should have rejected confirmation of expired action');
    } catch (err) {
      assert.strictEqual(err.status, 410);
      assert.strictEqual(err.code, 'ACTION_EXPIRED');
    }

    // Status should have transitioned to 'expired'
    const expiredRow = await getPendingAction(testUserAId, expireCandidate.id);
    assert.strictEqual(expiredRow.status, 'expired');

    console.log('  ✔ Expired actions safely rejected with HTTP 410 ACTION_EXPIRED and status updated.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 11: Cross-User Data Isolation
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 11] Verifying cross-user data isolation...');
    const userAAction = await preparePendingAction({
      userId: testUserAId,
      actionProposal: {
        action: 'CREATE_EXPENSE',
        record_type: 'additional_expense',
        name: 'USER_A_PRIVATE_EXPENSE',
        amount: 1234.00,
      },
    });

    // User B attempts to read User A's pending action
    try {
      await getPendingAction(testUserBId, userAAction.id);
      assert.fail('User B should not be able to read User A action');
    } catch (err) {
      assert.strictEqual(err.status, 404);
      assert.strictEqual(err.code, 'ACTION_NOT_FOUND');
    }

    // User B attempts to confirm User A's pending action
    try {
      await confirmPendingAction(testUserBId, userAAction.id);
      assert.fail('User B should not be able to confirm User A action');
    } catch (err) {
      assert.strictEqual(err.status, 404);
      assert.strictEqual(err.code, 'ACTION_NOT_FOUND');
    }

    // User B attempts to cancel User A's pending action
    try {
      await cancelPendingAction(testUserBId, userAAction.id);
      assert.fail('User B should not be able to cancel User A action');
    } catch (err) {
      assert.strictEqual(err.status, 404);
      assert.strictEqual(err.code, 'ACTION_NOT_FOUND');
    }

    console.log('  ✔ Cross-user isolation verified: User B receives 404 when attempting to access User A actions.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 12: Concurrency & Double-Click Protection (FOR UPDATE Row-Locking)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 12] Verifying concurrent execution & double-click protection...');
    const raceCandidate = await preparePendingAction({
      userId: testUserAId,
      actionProposal: {
        action: 'CREATE_EXPENSE',
        record_type: 'additional_expense',
        name: 'STEP3_RACE_TEST',
        amount: 333.33,
      },
    });

    // Fire 2 concurrent confirm requests simultaneously
    const results = await Promise.allSettled([
      confirmPendingAction(testUserAId, raceCandidate.id),
      confirmPendingAction(testUserAId, raceCandidate.id),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    assert.strictEqual(fulfilled.length, 1, 'Exactly 1 concurrent request must succeed');
    assert.strictEqual(rejected.length, 1, 'Exactly 1 concurrent request must be rejected');
    assert.strictEqual(rejected[0].reason.code, 'ALREADY_EXECUTED');
    assert.strictEqual(rejected[0].reason.status, 409);

    // Ensure only 1 record was created in segregation
    const raceSeg = await pool.query(
      `SELECT * FROM segregation WHERE user_id = $1 AND name = 'STEP3_RACE_TEST';`,
      [testUserAId]
    );
    assert.strictEqual(raceSeg.rows.length, 1, 'Exactly 1 row must be created in ledger');

    console.log('  ✔ Concurrency race resolved: exactly 1 succeeded, duplicate rejected with 409 ALREADY_EXECUTED.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 13: Stale Proposal Detection (Conflict on Concurrently Modified Record)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 13] Verifying stale proposal detection...');
    // Seed a record
    const staleSeed = await pool.query(
      `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_STALE_TARGET', 'Original', '2026-03-10', '10:00', 'One-time', 'General', 'Wallet', 1000.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const staleId = staleSeed.rows[0].id;

    // Prepare proposal assuming original amount was 1000.00
    const staleProposal = await preparePendingAction({
      userId: testUserAId,
      actionProposal: {
        action: 'UPDATE_TRANSACTION',
        target_transaction_id: staleId,
        proposed_changes: { amount: 1500.00 },
      },
      originalRecord: { id: staleId, amount: 1000.00 },
    });

    // Modify record externally in the background before confirmation
    await pool.query(`UPDATE segregation SET amount = 2000.00 WHERE id = $1;`, [staleId]);

    // Confirmation must detect stale mismatch and reject
    try {
      await confirmPendingAction(testUserAId, staleProposal.id);
      assert.fail('Should have rejected stale proposal confirmation');
    } catch (err) {
      assert.strictEqual(err.status, 409);
      assert.strictEqual(err.code, 'STALE_PROPOSAL');
    }

    console.log('  ✔ Stale proposal detected and rejected with HTTP 409 STALE_PROPOSAL.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 14: Atomic Rollback on Mid-Transaction Failure
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 14] Verifying atomic rollback on mid-transaction failure...');
    // Prepare action with a simulated constraint failure or corrupted data
    const brokenActionId = require('crypto').randomUUID();
    await pool.query(
      `INSERT INTO ai_pending_actions (id, user_id, action_type, record_type, payload, status, expires_at)
       VALUES ($1, $2, 'CREATE_EXPENSE', 'additional_expense', $3, 'pending', CURRENT_TIMESTAMP + INTERVAL '15 minutes');`,
      [brokenActionId, testUserAId, JSON.stringify({ name: 'CORRUPTED', amount: 'not_a_number' })]
    );

    const segCountBefore = (await pool.query(`SELECT COUNT(*)::int AS count FROM segregation;`)).rows[0].count;
    const finCountBefore = (await pool.query(`SELECT COUNT(*)::int AS count FROM finance_records;`)).rows[0].count;

    try {
      await confirmPendingAction(testUserAId, brokenActionId);
      assert.fail('Should have thrown error on corrupted action');
    } catch (err) {
      assert.ok(err.message.toLowerCase().includes('validation') || err.code === 'VALIDATION_ERROR');
    }

    const segCountAfter = (await pool.query(`SELECT COUNT(*)::int AS count FROM segregation;`)).rows[0].count;
    const finCountAfter = (await pool.query(`SELECT COUNT(*)::int AS count FROM finance_records;`)).rows[0].count;

    assert.strictEqual(segCountBefore, segCountAfter, 'Segregation count must remain unchanged after rollback');
    assert.strictEqual(finCountBefore, finCountAfter, 'Finance_records count must remain unchanged after rollback');

    console.log('  ✔ Atomic rollback confirmed: zero partial writes in segregation or finance_records.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 15: Conversational Chatbot Integration with Auto-Pending Action
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 15] Verifying conversational chatbot integration & auto-pending action...');
    // Mock adapter simulating tool call for "Add ₹850 dinner expense"
    const mockChatAdapter = async () => {
      const proposal = {
        action: 'PROPOSE_TRANSACTION_CREATE',
        status: 'PROPOSED_PENDING_CONFIRMATION',
        intent: 'CREATE_EXPENSE',
        record_type: 'additional_expense',
        name: 'Dinner with client',
        description: 'Dinner with client',
        amount: 850.00,
        category: 'Food & Dining',
        date: '2026-03-18',
        time: '20:00',
        schedule: 'One-time',
        associated_wallet: 'Primary Wallet',
        requires_confirmation: true,
      };

      return {
        success: true,
        answer: 'I have prepared a proposal to record your ₹850 dinner expense. Please review and confirm.',
        actionProposal: proposal,
        provider: 'mock-test',
        model: 'test-model',
      };
    };

    const chatResponse = await processChatMessage({
      userId: testUserAId,
      userName: 'Step3 User A',
      message: 'Add 850 dinner expense with client',
      language: 'en-IN',
      mockAdapter: mockChatAdapter,
    });

    assert.strictEqual(chatResponse.success, true);
    assert.ok(chatResponse.actionProposal, 'Response must include actionProposal');
    assert.ok(chatResponse.pendingAction, 'Response must include automatically prepared pendingAction');
    assert.ok(chatResponse.pendingAction.id, 'pendingAction must have UUID');
    assert.strictEqual(chatResponse.pendingAction.status, 'pending');
    assert.strictEqual(chatResponse.pendingAction.action_type, 'CREATE_EXPENSE');

    // Confirm that the user can execute this action via confirmPendingAction
    const chatExecRes = await confirmPendingAction(testUserAId, chatResponse.pendingAction.id);
    assert.strictEqual(chatExecRes.success, true);
    assert.strictEqual(chatExecRes.status, 'executed');
    assert.strictEqual(chatExecRes.record.name, 'Dinner with client');
    assert.strictEqual(chatExecRes.record.amount, 850.00);

    console.log('  ✔ Chatbot automatically creates secure pendingAction and enables explicit user confirmation.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 16: Express HTTP Endpoints Integration (/api/ai/actions/*)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 16] Verifying Express HTTP endpoints integration (/api/ai/actions/*)...');
    const express = require('express');
    const http = require('http');
    const testApp = express();
    testApp.use(express.json());
    testApp.use((req, res, next) => {
      req.session = { userId: testUserAId };
      next();
    });
    testApp.use('/api/ai', require('../routes/ai.routes'));
    const testServer = http.createServer(testApp);
    await new Promise((resolve) => testServer.listen(0, resolve));
    const port = testServer.address().port;
    const baseUrl = `http://127.0.0.1:${port}/api/ai`;

    try {
      // 1. POST /api/ai/actions/prepare
      const prepRes = await fetch(`${baseUrl}/actions/prepare`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actionProposal: {
            action: 'CREATE_EXPENSE',
            record_type: 'additional_expense',
            name: 'HTTP_API_TEST_EXPENSE',
            amount: 499.00,
            category: 'General',
          },
        }),
      });
      assert.strictEqual(prepRes.status, 201);
      const prepData = await prepRes.json();
      assert.strictEqual(prepData.success, true);
      const httpActionId = prepData.data.id;
      assert.ok(httpActionId);

      // 2. GET /api/ai/actions/:id
      const getRes = await fetch(`${baseUrl}/actions/${httpActionId}`);
      assert.strictEqual(getRes.status, 200);
      const getData = await getRes.json();
      assert.strictEqual(getData.success, true);
      assert.strictEqual(getData.data.id, httpActionId);
      assert.strictEqual(getData.data.status, 'pending');

      // 3. POST /api/ai/actions/confirm
      const confRes = await fetch(`${baseUrl}/actions/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ actionId: httpActionId }),
      });
      assert.strictEqual(confRes.status, 200);
      const confData = await confRes.json();
      assert.strictEqual(confData.success, true);
      assert.strictEqual(confData.status, 'executed');

      // 4. Replay POST /api/ai/actions/confirm -> 409 ALREADY_EXECUTED
      const replayRes = await fetch(`${baseUrl}/actions/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ actionId: httpActionId }),
      });
      assert.strictEqual(replayRes.status, 409);
      const replayData = await replayRes.json();
      assert.strictEqual(replayData.error, 'ALREADY_EXECUTED');

      // 5. POST /api/ai/actions/cancel
      const prepCancelRes = await fetch(`${baseUrl}/actions/prepare`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actionProposal: {
            action: 'CREATE_EXPENSE',
            record_type: 'additional_expense',
            name: 'HTTP_CANCEL_EXPENSE',
            amount: 199.00,
          },
        }),
      });
      const prepCancelData = await prepCancelRes.json();
      const cancelActionId = prepCancelData.data.id;

      const cancelRes = await fetch(`${baseUrl}/actions/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ actionId: cancelActionId }),
      });
      assert.strictEqual(cancelRes.status, 200);
      const cancelData = await cancelRes.json();
      assert.strictEqual(cancelData.status, 'cancelled');

    } finally {
      await new Promise((resolve) => testServer.close(resolve));
    }

    console.log('  ✔ All Express HTTP endpoints (/actions/prepare, /actions/:id, /actions/confirm, /actions/cancel) verified over HTTP.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 17 (H-1): Expired action cancellation rejects with HTTP 410 ACTION_EXPIRED
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 17] Verifying expired action cancellation rejection (H-1)...');
    const expiredAction = await preparePendingAction({
      userId: testUserAId,
      actionProposal: {
        action: 'CREATE_EXPENSE',
        record_type: 'additional_expense',
        name: 'STEP3_2_EXPIRED_CANCEL',
        amount: 550.00,
      },
    });

    // Manually backdate expires_at
    await pool.query(
      `UPDATE ai_pending_actions SET expires_at = CURRENT_TIMESTAMP - INTERVAL '10 minutes' WHERE id = $1;`,
      [expiredAction.id]
    );

    try {
      await cancelPendingAction(testUserAId, expiredAction.id);
      assert.fail('Should have rejected cancellation of expired action');
    } catch (err) {
      assert.strictEqual(err.status, 410);
      assert.strictEqual(err.code, 'ACTION_EXPIRED');
    }

    const checkExp = await pool.query(`SELECT status FROM ai_pending_actions WHERE id = $1;`, [expiredAction.id]);
    assert.strictEqual(checkExp.rows[0].status, 'expired', 'Status must transition to expired, not cancelled');
    console.log('  ✔ H-1 FIXED: Expired action cannot be cancelled; returns HTTP 410 ACTION_EXPIRED.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 18 (H-1): Cancellation of an active pending action succeeds
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 18] Verifying cancellation of active pending action...');
    const activeToCancel = await preparePendingAction({
      userId: testUserAId,
      actionProposal: {
        action: 'CREATE_EXPENSE',
        record_type: 'additional_expense',
        name: 'STEP3_2_ACTIVE_CANCEL',
        amount: 250.00,
      },
    });
    const cancelResult18 = await cancelPendingAction(testUserAId, activeToCancel.id);
    assert.strictEqual(cancelResult18.success, true);
    assert.strictEqual(cancelResult18.status, 'cancelled');
    console.log('  ✔ Active pending action safely cancelled.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 19 (H-1): Confirm versus cancel concurrency race
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 19] Verifying confirm versus cancel concurrency race...');
    const raceConfirmCancel = await preparePendingAction({
      userId: testUserAId,
      actionProposal: {
        action: 'CREATE_EXPENSE',
        record_type: 'additional_expense',
        name: 'STEP3_2_RACE_CONFIRM_CANCEL',
        amount: 320.00,
      },
    });

    const raceResults = await Promise.allSettled([
      confirmPendingAction(testUserAId, raceConfirmCancel.id),
      cancelPendingAction(testUserAId, raceConfirmCancel.id),
    ]);

    const fulfilledRace = raceResults.filter((r) => r.status === 'fulfilled');
    const rejectedRace = raceResults.filter((r) => r.status === 'rejected');

    assert.strictEqual(fulfilledRace.length, 1, 'Exactly one concurrent operation must succeed');
    assert.strictEqual(rejectedRace.length, 1, 'Exactly one concurrent operation must fail');
    assert.ok(
      rejectedRace[0].reason.code === 'ALREADY_EXECUTED' || rejectedRace[0].reason.code === 'ACTION_CANCELLED',
      'Failing operation must report conflict'
    );
    console.log('  ✔ Confirm vs cancel concurrency resolved safely without partial state.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 20 (H-2): Delete rejected after original amount changes
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 20] Verifying DELETE rejected after original amount changes (H-2)...');
    const seedDelTx1 = await pool.query(
      `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_2_DEL_AMT_CHANGE', 'Test', '2026-03-10', '12:00', 'One-time', 'General', 'Wallet', 500.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delTarget1 = seedDelTx1.rows[0].id;

    const seedDelFin1 = await pool.query(
      `INSERT INTO finance_records (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_2_DEL_AMT_CHANGE', 'Test', '2026-03-10', '12:00', 'One-time', 'General', 'Wallet', 500.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delFinTarget1 = seedDelFin1.rows[0].id;

    const delProp1 = await preparePendingAction({
      userId: testUserAId,
      actionProposal: {
        action: 'DELETE_TRANSACTION',
        target_transaction_id: delTarget1,
      },
    });

    // Mutate amount in background
    await pool.query(`UPDATE segregation SET amount = 999.00 WHERE id = $1;`, [delTarget1]);

    try {
      await confirmPendingAction(testUserAId, delProp1.id);
      assert.fail('Should have rejected deletion of record whose amount changed');
    } catch (err) {
      assert.strictEqual(err.status, 409);
      assert.strictEqual(err.code, 'STALE_PROPOSAL');
    }

    // Verify record was NOT deleted in segregation
    const checkStillExists1 = await pool.query(`SELECT id FROM segregation WHERE id = $1;`, [delTarget1]);
    assert.strictEqual(checkStillExists1.rows.length, 1, 'Target record must NOT be deleted in segregation');

    // Verify mirrored record was NOT deleted or modified in finance_records
    const checkFinStillExists1 = await pool.query(`SELECT id, amount, name FROM finance_records WHERE id = $1;`, [delFinTarget1]);
    assert.strictEqual(checkFinStillExists1.rows.length, 1, 'Mirrored record must NOT be deleted in finance_records');
    assert.strictEqual(parseFloat(checkFinStillExists1.rows[0].amount), 500.00, 'Mirrored amount in finance_records must remain unchanged');

    // Verify pending action did not become executed
    const checkPendingStatus1 = await getPendingAction(testUserAId, delProp1.id);
    assert.strictEqual(checkPendingStatus1.status, 'pending', 'Pending action must remain pending');

    console.log('  ✔ H-2 FIXED: DELETE rejected with HTTP 409 STALE_PROPOSAL when amount modified; dual-write protected.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 21 (H-2): Delete rejected after original name changes (amount unchanged)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 21] Verifying DELETE rejected after original name changes (H-2)...');
    const seedDelTx2 = await pool.query(
      `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_2_ORIGINAL_NAME', 'Test', '2026-03-10', '12:00', 'One-time', 'General', 'Wallet', 750.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delTarget2 = seedDelTx2.rows[0].id;

    const seedDelFin2 = await pool.query(
      `INSERT INTO finance_records (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_2_ORIGINAL_NAME', 'Test', '2026-03-10', '12:00', 'One-time', 'General', 'Wallet', 750.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delFinTarget2 = seedDelFin2.rows[0].id;

    const delProp2 = await preparePendingAction({
      userId: testUserAId,
      actionProposal: {
        action: 'DELETE_TRANSACTION',
        target_transaction_id: delTarget2,
      },
    });

    // Mutate name in background (amount stays 750.00)
    await pool.query(`UPDATE segregation SET name = 'STEP3_2_RENAMED_TX' WHERE id = $1;`, [delTarget2]);

    try {
      await confirmPendingAction(testUserAId, delProp2.id);
      assert.fail('Should have rejected deletion of record whose name changed');
    } catch (err) {
      assert.strictEqual(err.status, 409);
      assert.strictEqual(err.code, 'STALE_PROPOSAL');
    }

    const checkStillExists2 = await pool.query(`SELECT id FROM segregation WHERE id = $1;`, [delTarget2]);
    assert.strictEqual(checkStillExists2.rows.length, 1, 'Target record must NOT be deleted in segregation');

    const checkFinStillExists2 = await pool.query(`SELECT id, amount, name FROM finance_records WHERE id = $1;`, [delFinTarget2]);
    assert.strictEqual(checkFinStillExists2.rows.length, 1, 'Mirrored record must NOT be deleted in finance_records');
    assert.strictEqual(checkFinStillExists2.rows[0].name, 'STEP3_2_ORIGINAL_NAME', 'Mirrored name in finance_records must remain unchanged');

    const checkPendingStatus2 = await getPendingAction(testUserAId, delProp2.id);
    assert.strictEqual(checkPendingStatus2.status, 'pending', 'Pending action must remain pending');

    console.log('  ✔ H-2 FIXED: DELETE rejected with HTTP 409 STALE_PROPOSAL when name modified; dual-write protected.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 22 (H-2): Delete with missing original snapshot safely rejected
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 22] Verifying DELETE with missing original snapshot safely rejected...');
    const delBrokenId = require('crypto').randomUUID();
    await pool.query(
      `INSERT INTO ai_pending_actions (id, user_id, action_type, target_id, payload, original_record, status, expires_at)
       VALUES ($1, $2, 'DELETE_TRANSACTION', $3, $4, null, 'pending', CURRENT_TIMESTAMP + INTERVAL '15 minutes');`,
      [delBrokenId, testUserAId, delTarget2, JSON.stringify({ target_transaction_id: delTarget2 })]
    );

    try {
      await confirmPendingAction(testUserAId, delBrokenId);
      assert.fail('Should have rejected deletion without original snapshot');
    } catch (err) {
      assert.strictEqual(err.status, 409);
      assert.strictEqual(err.code, 'STALE_PROPOSAL');
    }

    const checkPendingStatus22 = await getPendingAction(testUserAId, delBrokenId);
    assert.strictEqual(checkPendingStatus22.status, 'pending', 'Pending action must remain pending');

    console.log('  ✔ Missing original snapshot rejected safely with HTTP 409 STALE_PROPOSAL.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 23 (M-1): Conversation ID belonging to another user rejected
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 23] Verifying foreign conversation ID rejection (M-1)...');
    const userBConv = await pool.query(
      `INSERT INTO ai_conversations (user_id, title, language)
       VALUES ($1, 'User B Private Thread', 'en-IN')
       RETURNING id;`,
      [testUserBId]
    );
    const userBConvId = userBConv.rows[0].id;

    // User A attempts to prepare action referencing User B's conversation
    try {
      await preparePendingAction({
        userId: testUserAId,
        conversationId: userBConvId,
        actionProposal: {
          action: 'CREATE_EXPENSE',
          record_type: 'additional_expense',
          name: 'SNEAKY_ACTION',
          amount: 100.00,
        },
      });
      assert.fail('Should have rejected foreign conversation ID');
    } catch (err) {
      assert.strictEqual(err.status, 404);
      assert.strictEqual(err.code, 'CONVERSATION_NOT_FOUND');
    }
    console.log('  ✔ M-1 FIXED: Foreign conversation ID strictly rejected with HTTP 404 CONVERSATION_NOT_FOUND.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 24 (M-2): Invalid CREATE_UNKNOWN_CUSTOM action rejected
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 24] Verifying open-ended action type rejection (M-2)...');
    try {
      await preparePendingAction({
        userId: testUserAId,
        actionProposal: {
          action: 'CREATE_UNKNOWN_CUSTOM',
          record_type: 'additional_expense',
          name: 'HACK',
          amount: 50.00,
        },
      });
      assert.fail('Should have rejected open-ended action type');
    } catch (err) {
      assert.strictEqual(err.status, 400);
      assert.strictEqual(err.code, 'UNSUPPORTED_ACTION');
    }
    console.log('  ✔ M-2 FIXED: Non-allowlisted action strictly rejected with HTTP 400 UNSUPPORTED_ACTION.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 25 (L-1): Infinity and non-finite amount rejection
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 25] Verifying Infinity and non-finite amount rejection (L-1)...');
    try {
      await preparePendingAction({
        userId: testUserAId,
        actionProposal: {
          action: 'CREATE_EXPENSE',
          record_type: 'additional_expense',
          name: 'INFINITY_TEST',
          amount: Infinity,
        },
      });
      assert.fail('Should have rejected Infinity amount');
    } catch (err) {
      assert.strictEqual(err.status, 400);
      assert.strictEqual(err.code, 'INVALID_AMOUNT');
    }

    try {
      await preparePendingAction({
        userId: testUserAId,
        actionProposal: {
          action: 'CREATE_EXPENSE',
          record_type: 'additional_expense',
          name: 'STRING_INFINITY_TEST',
          amount: 'Infinity',
        },
      });
      assert.fail('Should have rejected string Infinity amount');
    } catch (err) {
      assert.strictEqual(err.status, 400);
      assert.strictEqual(err.code, 'INVALID_AMOUNT');
    }
    console.log('  ✔ L-1 FIXED: Non-finite / Infinity amounts strictly rejected with HTTP 400 INVALID_AMOUNT.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 26 (L-1): Negative and zero amount rejection
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 26] Verifying negative and zero amount rejection (L-1)...');
    try {
      await preparePendingAction({
        userId: testUserAId,
        actionProposal: {
          action: 'CREATE_EXPENSE',
          record_type: 'additional_expense',
          name: 'ZERO_AMOUNT',
          amount: 0,
        },
      });
      assert.fail('Should have rejected zero amount');
    } catch (err) {
      assert.strictEqual(err.status, 400);
      assert.strictEqual(err.code, 'INVALID_AMOUNT');
    }

    try {
      await preparePendingAction({
        userId: testUserAId,
        actionProposal: {
          action: 'CREATE_EXPENSE',
          record_type: 'additional_expense',
          name: 'NEGATIVE_AMOUNT',
          amount: -50.00,
        },
      });
      assert.fail('Should have rejected negative amount');
    } catch (err) {
      assert.strictEqual(err.status, 400);
      assert.strictEqual(err.code, 'INVALID_AMOUNT');
    }
    console.log('  ✔ L-1 FIXED: Zero and negative amounts strictly rejected with HTTP 400 INVALID_AMOUNT.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 27 (L-2): Non-fixed expense schedule normalization
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 27] Verifying non-fixed schedule normalization (L-2)...');
    const normScheduleAction = await preparePendingAction({
      userId: testUserAId,
      actionProposal: {
        action: 'CREATE_EXPENSE',
        record_type: 'additional_expense',
        name: 'STEP3_2_NORM_SCHEDULE',
        amount: 150.00,
        schedule: 'Monthly (1st)', // Attempting to pass fixed schedule to non-fixed action
      },
    });

    const parsedNormPayload = typeof normScheduleAction.payload === 'string'
      ? JSON.parse(normScheduleAction.payload)
      : normScheduleAction.payload;
    assert.strictEqual(parsedNormPayload.schedule, 'One-time', 'Non-fixed action must normalize schedule to One-time');
    console.log('  ✔ L-2 FIXED: Non-fixed expense strictly normalized to One-time schedule.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 28 (L-3): Invalid transaction date/time validation during confirmation
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 28] Verifying confirmation re-validation error status codes (L-3)...');
    const badDateActionId = require('crypto').randomUUID();
    await pool.query(
      `INSERT INTO ai_pending_actions (id, user_id, action_type, record_type, payload, status, expires_at)
       VALUES ($1, $2, 'CREATE_EXPENSE', 'additional_expense', $3, 'pending', CURRENT_TIMESTAMP + INTERVAL '15 minutes');`,
      [badDateActionId, testUserAId, JSON.stringify({ name: 'BAD_DATE', amount: 100, date: '2026-02-30', time: '12:00' })]
    );

    try {
      await confirmPendingAction(testUserAId, badDateActionId);
      assert.fail('Should have rejected bad date during confirmation');
    } catch (err) {
      assert.strictEqual(err.status, 400);
      assert.strictEqual(err.code, 'VALIDATION_ERROR');
    }
    console.log('  ✔ L-3 FIXED: Confirmation validation failure returns HTTP 400 VALIDATION_ERROR.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 29 (L-3): Correct HTTP validation status codes over Express route
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 29] Verifying HTTP route validation status codes (L-3)...');
    const expressApp2 = express();
    expressApp2.use(express.json());
    expressApp2.use((req, res, next) => {
      req.session = { userId: testUserAId };
      next();
    });
    expressApp2.use('/api/ai', require('../routes/ai.routes'));
    const testServer2 = http.createServer(expressApp2);
    await new Promise((resolve) => testServer2.listen(0, resolve));
    const port2 = testServer2.address().port;
    const baseUrl2 = `http://127.0.0.1:${port2}/api/ai`;

    try {
      // Test invalid amount over HTTP
      const badAmtRes = await fetch(`${baseUrl2}/actions/prepare`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actionProposal: {
            action: 'CREATE_EXPENSE',
            record_type: 'additional_expense',
            name: 'BAD_HTTP_AMT',
            amount: -100,
          },
        }),
      });
      assert.strictEqual(badAmtRes.status, 400);
      const badAmtData = await badAmtRes.json();
      assert.strictEqual(badAmtData.error, 'INVALID_AMOUNT');
    } finally {
      await new Promise((resolve) => testServer2.close(resolve));
    }
    console.log('  ✔ L-3 FIXED: HTTP endpoints correctly emit HTTP 400 validation responses.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 30 (Step 3.2.2): Delete rejected after original date changes
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 30] Verifying DELETE rejected after original date changes (Step 3.2.2)...');
    const seedDelTx30 = await pool.query(
      `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_2_DEL_DATE_CHANGE', 'Test', '2026-03-10', '12:00', 'One-time', 'General', 'Wallet', 600.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delTarget30 = seedDelTx30.rows[0].id;

    const seedDelFin30 = await pool.query(
      `INSERT INTO finance_records (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_2_DEL_DATE_CHANGE', 'Test', '2026-03-10', '12:00', 'One-time', 'General', 'Wallet', 600.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delFinTarget30 = seedDelFin30.rows[0].id;

    const delProp30 = await preparePendingAction({
      userId: testUserAId,
      actionProposal: {
        action: 'DELETE_TRANSACTION',
        target_transaction_id: delTarget30,
      },
    });

    // Mutate date in background
    await pool.query(`UPDATE segregation SET date = '2026-03-22' WHERE id = $1;`, [delTarget30]);

    try {
      await confirmPendingAction(testUserAId, delProp30.id);
      assert.fail('Should have rejected deletion of record whose date changed');
    } catch (err) {
      assert.strictEqual(err.status, 409);
      assert.strictEqual(err.code, 'STALE_PROPOSAL');
    }

    const checkStillExists30 = await pool.query(`SELECT id FROM segregation WHERE id = $1;`, [delTarget30]);
    assert.strictEqual(checkStillExists30.rows.length, 1, 'Target record must NOT be deleted in segregation');

    const checkFinStillExists30 = await pool.query(`SELECT id, date, name FROM finance_records WHERE id = $1;`, [delFinTarget30]);
    assert.strictEqual(checkFinStillExists30.rows.length, 1, 'Mirrored record must NOT be deleted in finance_records');
    assert.strictEqual(checkFinStillExists30.rows[0].name, 'STEP3_2_DEL_DATE_CHANGE');

    const checkPendingStatus30 = await getPendingAction(testUserAId, delProp30.id);
    assert.strictEqual(checkPendingStatus30.status, 'pending', 'Pending action must remain pending');
    console.log('  ✔ Step 3.2.2: DELETE rejected with HTTP 409 STALE_PROPOSAL when date modified; dual-write protected.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 31 (Step 3.2.2): Delete rejected after original time changes
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 31] Verifying DELETE rejected after original time changes (Step 3.2.2)...');
    const seedDelTx31 = await pool.query(
      `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_2_DEL_TIME_CHANGE', 'Test', '2026-03-10', '12:00', 'One-time', 'General', 'Wallet', 650.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delTarget31 = seedDelTx31.rows[0].id;

    const seedDelFin31 = await pool.query(
      `INSERT INTO finance_records (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_2_DEL_TIME_CHANGE', 'Test', '2026-03-10', '12:00', 'One-time', 'General', 'Wallet', 650.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delFinTarget31 = seedDelFin31.rows[0].id;

    const delProp31 = await preparePendingAction({
      userId: testUserAId,
      actionProposal: {
        action: 'DELETE_TRANSACTION',
        target_transaction_id: delTarget31,
      },
    });

    // Mutate time in background
    await pool.query(`UPDATE segregation SET time = '16:30' WHERE id = $1;`, [delTarget31]);

    try {
      await confirmPendingAction(testUserAId, delProp31.id);
      assert.fail('Should have rejected deletion of record whose time changed');
    } catch (err) {
      assert.strictEqual(err.status, 409);
      assert.strictEqual(err.code, 'STALE_PROPOSAL');
    }

    const checkStillExists31 = await pool.query(`SELECT id FROM segregation WHERE id = $1;`, [delTarget31]);
    assert.strictEqual(checkStillExists31.rows.length, 1, 'Target record must NOT be deleted in segregation');

    const checkFinStillExists31 = await pool.query(`SELECT id, time, name FROM finance_records WHERE id = $1;`, [delFinTarget31]);
    assert.strictEqual(checkFinStillExists31.rows.length, 1, 'Mirrored record must NOT be deleted in finance_records');
    assert.strictEqual(checkFinStillExists31.rows[0].name, 'STEP3_2_DEL_TIME_CHANGE');

    const checkPendingStatus31 = await getPendingAction(testUserAId, delProp31.id);
    assert.strictEqual(checkPendingStatus31.status, 'pending', 'Pending action must remain pending');
    console.log('  ✔ Step 3.2.2: DELETE rejected with HTTP 409 STALE_PROPOSAL when time modified; dual-write protected.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 32 (Step 3.2.2): Delete rejected after original category changes
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 32] Verifying DELETE rejected after original category changes (Step 3.2.2)...');
    const seedDelTx32 = await pool.query(
      `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_2_DEL_CAT_CHANGE', 'Test', '2026-03-10', '12:00', 'One-time', 'General', 'Wallet', 700.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delTarget32 = seedDelTx32.rows[0].id;

    const seedDelFin32 = await pool.query(
      `INSERT INTO finance_records (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_2_DEL_CAT_CHANGE', 'Test', '2026-03-10', '12:00', 'One-time', 'General', 'Wallet', 700.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delFinTarget32 = seedDelFin32.rows[0].id;

    const delProp32 = await preparePendingAction({
      userId: testUserAId,
      actionProposal: {
        action: 'DELETE_TRANSACTION',
        target_transaction_id: delTarget32,
      },
    });

    // Mutate category in background
    await pool.query(`UPDATE segregation SET category = 'Utilities' WHERE id = $1;`, [delTarget32]);

    try {
      await confirmPendingAction(testUserAId, delProp32.id);
      assert.fail('Should have rejected deletion of record whose category changed');
    } catch (err) {
      assert.strictEqual(err.status, 409);
      assert.strictEqual(err.code, 'STALE_PROPOSAL');
    }

    const checkStillExists32 = await pool.query(`SELECT id FROM segregation WHERE id = $1;`, [delTarget32]);
    assert.strictEqual(checkStillExists32.rows.length, 1, 'Target record must NOT be deleted in segregation');

    const checkFinStillExists32 = await pool.query(`SELECT id, category, name FROM finance_records WHERE id = $1;`, [delFinTarget32]);
    assert.strictEqual(checkFinStillExists32.rows.length, 1, 'Mirrored record must NOT be deleted in finance_records');
    assert.strictEqual(checkFinStillExists32.rows[0].category, 'General');

    const checkPendingStatus32 = await getPendingAction(testUserAId, delProp32.id);
    assert.strictEqual(checkPendingStatus32.status, 'pending', 'Pending action must remain pending');
    console.log('  ✔ Step 3.2.2: DELETE rejected with HTTP 409 STALE_PROPOSAL when category modified; dual-write protected.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 33 (Step 3.2.2): Delete rejected after original schedule changes
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 33] Verifying DELETE rejected after original schedule changes (Step 3.2.2)...');
    const seedDelTx33 = await pool.query(
      `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('fixed_expense', 'STEP3_2_DEL_SCHED_CHANGE', 'Test', '2026-03-10', '12:00', 'One-time', 'General', 'Wallet', 800.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delTarget33 = seedDelTx33.rows[0].id;

    const seedDelFin33 = await pool.query(
      `INSERT INTO finance_records (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('fixed_expense', 'STEP3_2_DEL_SCHED_CHANGE', 'Test', '2026-03-10', '12:00', 'One-time', 'General', 'Wallet', 800.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delFinTarget33 = seedDelFin33.rows[0].id;

    const delProp33 = await preparePendingAction({
      userId: testUserAId,
      actionProposal: {
        action: 'DELETE_TRANSACTION',
        target_transaction_id: delTarget33,
      },
    });

    // Mutate schedule in background
    await pool.query(`UPDATE segregation SET schedule = 'Monthly (1st)' WHERE id = $1;`, [delTarget33]);

    try {
      await confirmPendingAction(testUserAId, delProp33.id);
      assert.fail('Should have rejected deletion of record whose schedule changed');
    } catch (err) {
      assert.strictEqual(err.status, 409);
      assert.strictEqual(err.code, 'STALE_PROPOSAL');
    }

    const checkStillExists33 = await pool.query(`SELECT id FROM segregation WHERE id = $1;`, [delTarget33]);
    assert.strictEqual(checkStillExists33.rows.length, 1, 'Target record must NOT be deleted in segregation');

    const checkFinStillExists33 = await pool.query(`SELECT id, schedule, name FROM finance_records WHERE id = $1;`, [delFinTarget33]);
    assert.strictEqual(checkFinStillExists33.rows.length, 1, 'Mirrored record must NOT be deleted in finance_records');
    assert.strictEqual(checkFinStillExists33.rows[0].schedule, 'One-time');

    const checkPendingStatus33 = await getPendingAction(testUserAId, delProp33.id);
    assert.strictEqual(checkPendingStatus33.status, 'pending', 'Pending action must remain pending');
    console.log('  ✔ Step 3.2.2: DELETE rejected with HTTP 409 STALE_PROPOSAL when schedule modified; dual-write protected.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 34 (Step 3.2.2): Delete rejected after original associated_wallet changes
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 34] Verifying DELETE rejected after original associated_wallet changes (Step 3.2.2)...');
    const seedDelTx34 = await pool.query(
      `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_2_DEL_WALLET_CHANGE', 'Test', '2026-03-10', '12:00', 'One-time', 'General', 'Primary Wallet', 850.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delTarget34 = seedDelTx34.rows[0].id;

    const seedDelFin34 = await pool.query(
      `INSERT INTO finance_records (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_2_DEL_WALLET_CHANGE', 'Test', '2026-03-10', '12:00', 'One-time', 'General', 'Primary Wallet', 850.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delFinTarget34 = seedDelFin34.rows[0].id;

    const delProp34 = await preparePendingAction({
      userId: testUserAId,
      actionProposal: {
        action: 'DELETE_TRANSACTION',
        target_transaction_id: delTarget34,
      },
    });

    // Mutate associated_wallet in background
    await pool.query(`UPDATE segregation SET associated_wallet = 'Savings Wallet' WHERE id = $1;`, [delTarget34]);

    try {
      await confirmPendingAction(testUserAId, delProp34.id);
      assert.fail('Should have rejected deletion of record whose associated_wallet changed');
    } catch (err) {
      assert.strictEqual(err.status, 409);
      assert.strictEqual(err.code, 'STALE_PROPOSAL');
    }

    const checkStillExists34 = await pool.query(`SELECT id FROM segregation WHERE id = $1;`, [delTarget34]);
    assert.strictEqual(checkStillExists34.rows.length, 1, 'Target record must NOT be deleted in segregation');

    const checkFinStillExists34 = await pool.query(`SELECT id, associated_wallet, name FROM finance_records WHERE id = $1;`, [delFinTarget34]);
    assert.strictEqual(checkFinStillExists34.rows.length, 1, 'Mirrored record must NOT be deleted in finance_records');
    assert.strictEqual(checkFinStillExists34.rows[0].associated_wallet, 'Primary Wallet');

    const checkPendingStatus34 = await getPendingAction(testUserAId, delProp34.id);
    assert.strictEqual(checkPendingStatus34.status, 'pending', 'Pending action must remain pending');
    console.log('  ✔ Step 3.2.2: DELETE rejected with HTTP 409 STALE_PROPOSAL when associated_wallet modified; dual-write protected.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 35 (Step 3.2.2): Delete rejected after original description changes
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 35] Verifying DELETE rejected after original description changes (Step 3.2.2)...');
    const seedDelTx35 = await pool.query(
      `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_2_DEL_DESC_CHANGE', 'Original test expense', '2026-03-10', '12:00', 'One-time', 'General', 'Primary Wallet', 900.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delTarget35 = seedDelTx35.rows[0].id;

    const seedDelFin35 = await pool.query(
      `INSERT INTO finance_records (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_2_DEL_DESC_CHANGE', 'Original test expense', '2026-03-10', '12:00', 'One-time', 'General', 'Wallet', 900.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delFinTarget35 = seedDelFin35.rows[0].id;

    const delProp35 = await preparePendingAction({
      userId: testUserAId,
      actionProposal: {
        action: 'DELETE_TRANSACTION',
        target_transaction_id: delTarget35,
      },
    });

    // Mutate description in background
    await pool.query(`UPDATE segregation SET description = 'Modified description changing transaction meaning' WHERE id = $1;`, [delTarget35]);

    try {
      await confirmPendingAction(testUserAId, delProp35.id);
      assert.fail('Should have rejected deletion of record whose description changed');
    } catch (err) {
      assert.strictEqual(err.status, 409);
      assert.strictEqual(err.code, 'STALE_PROPOSAL');
    }

    const checkStillExists35 = await pool.query(`SELECT id FROM segregation WHERE id = $1;`, [delTarget35]);
    assert.strictEqual(checkStillExists35.rows.length, 1, 'Target record must NOT be deleted in segregation');

    const checkFinStillExists35 = await pool.query(`SELECT id, description, name FROM finance_records WHERE id = $1;`, [delFinTarget35]);
    assert.strictEqual(checkFinStillExists35.rows.length, 1, 'Mirrored record must NOT be deleted in finance_records');
    assert.strictEqual(checkFinStillExists35.rows[0].description, 'Original test expense');

    const checkPendingStatus35 = await getPendingAction(testUserAId, delProp35.id);
    assert.strictEqual(checkPendingStatus35.status, 'pending', 'Pending action must remain pending');
    console.log('  ✔ Step 3.2.2: DELETE rejected with HTTP 409 STALE_PROPOSAL when description modified; dual-write protected.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 36 (Step 3.2.3): Original schedule is null; current schedule becomes Monthly (1st)
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 36] Verifying DELETE rejected when original null schedule becomes Monthly (1st) (Step 3.2.3)...');
    const seedDelTx36 = await pool.query(
      `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_2_3_NULL_TO_MONTHLY', 'Test', '2026-03-10', '12:00', NULL, 'General', 'Wallet', 550.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delTarget36 = seedDelTx36.rows[0].id;

    const seedDelFin36 = await pool.query(
      `INSERT INTO finance_records (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_2_3_NULL_TO_MONTHLY', 'Test', '2026-03-10', '12:00', NULL, 'General', 'Wallet', 550.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delFinTarget36 = seedDelFin36.rows[0].id;

    const delProp36 = await preparePendingAction({
      userId: testUserAId,
      actionProposal: {
        action: 'DELETE_TRANSACTION',
        target_transaction_id: delTarget36,
      },
      originalRecord: {
        id: delTarget36,
        type: 'additional_expense',
        name: 'STEP3_2_3_NULL_TO_MONTHLY',
        description: 'Test',
        date: '2026-03-10',
        time: '12:00',
        schedule: null,
        category: 'General',
        associated_wallet: 'Wallet',
        amount: 550.00,
      },
    });

    // Mutate schedule in background to Monthly (1st)
    await pool.query(`UPDATE segregation SET schedule = 'Monthly (1st)' WHERE id = $1;`, [delTarget36]);

    try {
      await confirmPendingAction(testUserAId, delProp36.id);
      assert.fail('Should have rejected deletion of record whose schedule changed from null to Monthly (1st)');
    } catch (err) {
      assert.strictEqual(err.status, 409);
      assert.strictEqual(err.code, 'STALE_PROPOSAL');
      assert.ok(err.message.toLowerCase().includes('schedule'), `Expected schedule conflict error message, got: ${err.message}`);
    }

    const checkStillExists36 = await pool.query(`SELECT id FROM segregation WHERE id = $1;`, [delTarget36]);
    assert.strictEqual(checkStillExists36.rows.length, 1, 'Target record must NOT be deleted in segregation');

    const checkFinStillExists36 = await pool.query(`SELECT id, schedule, name FROM finance_records WHERE id = $1;`, [delFinTarget36]);
    assert.strictEqual(checkFinStillExists36.rows.length, 1, 'Mirrored record must NOT be deleted in finance_records');
    assert.strictEqual(checkFinStillExists36.rows[0].schedule, null);

    const checkPendingStatus36 = await getPendingAction(testUserAId, delProp36.id);
    assert.strictEqual(checkPendingStatus36.status, 'pending', 'Pending action must remain pending');
    console.log('  ✔ Step 3.2.3: DELETE rejected with HTTP 409 STALE_PROPOSAL when null schedule modified to Monthly (1st).\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 37 (Step 3.2.3): Original schedule is null; current schedule follows default contract ('One-time')
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 37] Verifying consistent normalization when schedule follows default contract (Step 3.2.3)...');
    const seedDelTx37 = await pool.query(
      `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_2_3_NULL_NORM', 'Test', '2026-03-10', '12:00', NULL, 'General', 'Wallet', 560.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delTarget37 = seedDelTx37.rows[0].id;

    const seedDelFin37 = await pool.query(
      `INSERT INTO finance_records (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_2_3_NULL_NORM', 'Test', '2026-03-10', '12:00', NULL, 'General', 'Wallet', 560.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delFinTarget37 = seedDelFin37.rows[0].id;

    const delProp37 = await preparePendingAction({
      userId: testUserAId,
      actionProposal: {
        action: 'DELETE_TRANSACTION',
        target_transaction_id: delTarget37,
      },
      originalRecord: {
        id: delTarget37,
        type: 'additional_expense',
        name: 'STEP3_2_3_NULL_NORM',
        description: 'Test',
        date: '2026-03-10',
        time: '12:00',
        schedule: null,
        category: 'General',
        associated_wallet: 'Wallet',
        amount: 560.00,
      },
    });

    // In segregation, set schedule to 'One-time' (the contract default for null/empty)
    await pool.query(`UPDATE segregation SET schedule = 'One-time' WHERE id = $1;`, [delTarget37]);

    // Both null and 'One-time' normalize to 'One-time' -> must succeed without conflict
    const confirmResult37 = await confirmPendingAction(testUserAId, delProp37.id);
    assert.strictEqual(confirmResult37.success, true);
    assert.strictEqual(confirmResult37.deletedId, delTarget37);

    // Verify deleted from segregation
    const checkDeleted37 = await pool.query(`SELECT id FROM segregation WHERE id = $1;`, [delTarget37]);
    assert.strictEqual(checkDeleted37.rows.length, 0, 'Target record must be deleted in segregation');

    // Verify finance_records untouched (no dual-delete)
    const checkFinUntouched37 = await pool.query(`SELECT id FROM finance_records WHERE id = $1;`, [delFinTarget37]);
    assert.strictEqual(checkFinUntouched37.rows.length, 1, 'Legacy finance_records row must remain untouched');

    const checkPendingStatus37 = await getPendingAction(testUserAId, delProp37.id);
    assert.strictEqual(checkPendingStatus37.status, 'executed', 'Pending action must be marked executed');
    console.log('  ✔ Step 3.2.3: Consistent normalization verified; null schedule and One-time schedule match without false conflict.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 38 (Step 3.2.3): Original schedule is Monthly (1st); current schedule changes to Yearly
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 38] Verifying DELETE rejected when Monthly (1st) changes to Yearly (Step 3.2.3)...');
    const seedDelTx38 = await pool.query(
      `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('fixed_expense', 'STEP3_2_3_MONTHLY_TO_YEARLY', 'Test', '2026-03-10', '12:00', 'Monthly (1st)', 'General', 'Wallet', 12000.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delTarget38 = seedDelTx38.rows[0].id;

    const seedDelFin38 = await pool.query(
      `INSERT INTO finance_records (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('fixed_expense', 'STEP3_2_3_MONTHLY_TO_YEARLY', 'Test', '2026-03-10', '12:00', 'Monthly (1st)', 'General', 'Wallet', 12000.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delFinTarget38 = seedDelFin38.rows[0].id;

    const delProp38 = await preparePendingAction({
      userId: testUserAId,
      actionProposal: {
        action: 'DELETE_TRANSACTION',
        target_transaction_id: delTarget38,
      },
    });

    // Mutate schedule in background to Yearly
    await pool.query(`UPDATE segregation SET schedule = 'Yearly' WHERE id = $1;`, [delTarget38]);

    try {
      await confirmPendingAction(testUserAId, delProp38.id);
      assert.fail('Should have rejected deletion of record whose schedule changed from Monthly (1st) to Yearly');
    } catch (err) {
      assert.strictEqual(err.status, 409);
      assert.strictEqual(err.code, 'STALE_PROPOSAL');
      assert.ok(err.message.toLowerCase().includes('schedule'), `Expected schedule conflict error message, got: ${err.message}`);
    }

    const checkStillExists38 = await pool.query(`SELECT id FROM segregation WHERE id = $1;`, [delTarget38]);
    assert.strictEqual(checkStillExists38.rows.length, 1, 'Target record must NOT be deleted in segregation');

    const checkFinStillExists38 = await pool.query(`SELECT id, schedule, name FROM finance_records WHERE id = $1;`, [delFinTarget38]);
    assert.strictEqual(checkFinStillExists38.rows.length, 1, 'Mirrored record must NOT be deleted in finance_records');
    assert.strictEqual(checkFinStillExists38.rows[0].schedule, 'Monthly (1st)');

    const checkPendingStatus38 = await getPendingAction(testUserAId, delProp38.id);
    assert.strictEqual(checkPendingStatus38.status, 'pending', 'Pending action must remain pending');
    console.log('  ✔ Step 3.2.3: DELETE rejected with HTTP 409 STALE_PROPOSAL when schedule changed from Monthly (1st) to Yearly.\n');
    passedTests++;

    // -------------------------------------------------------------------------
    // TEST 39 (Step 3.2.3): Incomplete original snapshot missing schedule property entirely rejected for DELETE
    // -------------------------------------------------------------------------
    console.log('▶ [TEST 39] Verifying DELETE rejected when snapshot is missing schedule property entirely (Step 3.2.3)...');
    const seedDelTx39 = await pool.query(
      `INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
       VALUES ('additional_expense', 'STEP3_2_3_MISSING_PROP', 'Test', '2026-03-10', '12:00', 'One-time', 'General', 'Wallet', 300.00, $1)
       RETURNING id;`,
      [testUserAId]
    );
    const delTarget39 = seedDelTx39.rows[0].id;

    const delProp39Id = require('crypto').randomUUID();
    // Insert pending action where original_record does NOT contain the schedule key
    await pool.query(
      `INSERT INTO ai_pending_actions (id, user_id, action_type, target_id, payload, original_record, status, expires_at)
       VALUES ($1, $2, 'DELETE_TRANSACTION', $3, $4, $5, 'pending', CURRENT_TIMESTAMP + INTERVAL '15 minutes');`,
      [
        delProp39Id,
        testUserAId,
        delTarget39,
        JSON.stringify({ target_transaction_id: delTarget39 }),
        JSON.stringify({
          id: delTarget39,
          type: 'additional_expense',
          name: 'STEP3_2_3_MISSING_PROP',
          amount: 300.00,
          // schedule property is deliberately omitted
        }),
      ]
    );

    try {
      await confirmPendingAction(testUserAId, delProp39Id);
      assert.fail('Should have rejected deletion when snapshot misses schedule property entirely');
    } catch (err) {
      assert.strictEqual(err.status, 409);
      assert.strictEqual(err.code, 'STALE_PROPOSAL');
    }

    const checkStillExists39 = await pool.query(`SELECT id FROM segregation WHERE id = $1;`, [delTarget39]);
    assert.strictEqual(checkStillExists39.rows.length, 1, 'Target record must NOT be deleted in segregation');

    const checkPendingStatus39 = await getPendingAction(testUserAId, delProp39Id);
    assert.strictEqual(checkPendingStatus39.status, 'pending', 'Pending action must remain pending');
    console.log('  ✔ Step 3.2.3: DELETE rejected with HTTP 409 STALE_PROPOSAL when snapshot missing schedule property entirely.\n');
    passedTests++;

  } finally {
    // -------------------------------------------------------------------------
    // TEARDOWN: Clean up all test fixtures
    // -------------------------------------------------------------------------
    console.log('🧹 Cleaning up test users and associated records...');
    if (testUserAId || testUserBId) {
      await pool.query(`DELETE FROM ai_pending_actions WHERE user_id IN ($1, $2);`, [testUserAId, testUserBId]);
      await pool.query(`DELETE FROM segregation WHERE user_id IN ($1, $2);`, [testUserAId, testUserBId]);
      await pool.query(`DELETE FROM finance_records WHERE user_id IN ($1, $2);`, [testUserAId, testUserBId]);
      await pool.query(`DELETE FROM ai_chat_messages WHERE user_id IN ($1, $2);`, [testUserAId, testUserBId]);
      await pool.query(`DELETE FROM ai_conversations WHERE user_id IN ($1, $2);`, [testUserAId, testUserBId]);
      await pool.query(`DELETE FROM users WHERE id IN ($1, $2);`, [testUserAId, testUserBId]);
    }
    console.log('  ✔ Teardown complete.\n');
  }

  console.log('========================================================================');
  console.log(`🎉 ALL ${passedTests}/${totalTests} STEP 3 SECURE ACTION EXECUTION TESTS PASSED!`);
  console.log('========================================================================\n');
}

runTestSuite()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('❌ Test suite execution failed:', err);
    process.exit(1);
  });
