/**
 * STS FINTECH PRIVATE LIMITED
 * Secure Backend Action Execution Service (AI Transaction Assistant - Step 3 & Step 3.2)
 *
 * Implements high-security server-controlled financial transaction execution for:
 * - CREATE_EXPENSE        -> additional_expense
 * - CREATE_FIXED_EXPENSE  -> fixed_expense
 * - CREATE_INCOME         -> additional_income
 * - CREATE_FIXED_INCOME   -> fixed_income
 * - UPDATE_TRANSACTION    -> atomic update on segregation & finance_records
 * - DELETE_TRANSACTION    -> atomic deletion from segregation & finance_records
 *
 * SECURITY INVARIANTS:
 * 1. ZERO UNCONFIRMED MUTATIONS: The AI assistant never executes mutations independently.
 * 2. SINGLE-USE LIFECYCLE: Pending actions have an explicit lifecycle (pending -> executed | cancelled | expired).
 * 3. ATOMIC TRANSACTIONS: Uses PostgreSQL transactions (BEGIN/COMMIT/ROLLBACK) with FOR UPDATE row-locking.
 * 4. DUAL-WRITE CONSISTENCY: Preserves exact synchronization between segregation and finance_records.
 * 5. REPLAY & DOUBLE-CLICK PROTECTION: Idempotent or atomic single-use state transitions prevent re-execution.
 * 6. USER ISOLATION: User ID is derived strictly from server-side session (req.user.id).
 * 7. CLIENT-TAMPER PROOF: Action payload executed is retrieved strictly from the server database, NOT client body.
 * 8. STALE RECORD VERIFICATION: Validates original transaction snapshot against live ledger before update or deletion.
 */

const crypto = require('crypto');
const pool = require('../db');
const {
  VALID_RECORD_TYPES,
  validateCalendarDate,
  validateTime,
} = require('./transactionIntent.service');

// Pending action time-to-live: 15 minutes
const PENDING_ACTION_TTL_MS = 15 * 60 * 1000;

// UUID validation regex
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Strict action type allowlists (M-2)
const ALLOWED_CREATE_ACTIONS = [
  'CREATE_EXPENSE',
  'CREATE_FIXED_EXPENSE',
  'CREATE_INCOME',
  'CREATE_FIXED_INCOME',
];

const VALID_SCHEDULES = [
  'One-time',
  'Monthly (1st)',
  'Monthly (15th)',
  'Monthly (Last Day)',
  'Weekly',
  'Bi-weekly',
  'Quarterly',
  'Yearly',
];

/**
 * Validates UUID format
 */
function assertValidUuid(id, fieldName = 'Action ID') {
  if (!id || typeof id !== 'string' || !UUID_REGEX.test(id.trim())) {
    const err = new Error(`Invalid ${fieldName} format. Expected UUID.`);
    err.status = 400;
    err.code = 'INVALID_UUID';
    throw err;
  }
}

/**
 * Safely normalizes calendar date to YYYY-MM-DD string without timezone shifting
 */
function formatCalendarDate(d) {
  if (!d) return null;
  if (typeof d === 'string') return d.split('T')[0];
  if (d instanceof Date) {
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  return null;
}

/**
 * Validates financial amount according to schema precision and business boundaries. (L-1)
 * Rejects NaN, +/-Infinity, <= 0, and amounts exceeding NUMERIC(12, 2) maximum.
 *
 * @param {*} rawAmount
 * @param {string} [fieldName='Amount']
 * @returns {number} Normalized rounded monetary amount
 */
function validateFinancialAmount(rawAmount, fieldName = 'Amount') {
  if (rawAmount === null || rawAmount === undefined || rawAmount === '') {
    const err = new Error(`Validation failed: ${fieldName} is required.`);
    err.status = 400;
    err.code = 'INVALID_AMOUNT';
    throw err;
  }

  const numericAmount = typeof rawAmount === 'number' ? rawAmount : parseFloat(rawAmount);

  if (isNaN(numericAmount) || !Number.isFinite(numericAmount) || numericAmount <= 0) {
    const err = new Error(`Validation failed: ${fieldName} must be a positive finite number greater than 0.`);
    err.status = 400;
    err.code = 'INVALID_AMOUNT';
    throw err;
  }

  // Schema precision contract: NUMERIC(12, 2) maximum supported ledger limit
  if (numericAmount > 9999999999.99) {
    const err = new Error(`Validation failed: ${fieldName} exceeds the maximum supported ledger limit.`);
    err.status = 400;
    err.code = 'INVALID_AMOUNT';
    throw err;
  }

  return Math.round(numericAmount * 100) / 100;
}

/**
 * Creates and persists a server-validated pending action proposal
 *
 * @param {object} params
 * @param {number} params.userId - Authenticated user integer ID
 * @param {string} [params.conversationId] - Optional conversation UUID (ownership verified)
 * @param {object} params.actionProposal - Normalized proposal object from intent service
 * @param {object} [params.originalRecord] - Existing record for update/delete freshness checks
 * @returns {Promise<object>} Created pending action record
 */
async function preparePendingAction({ userId, conversationId = null, actionProposal, originalRecord = null }) {
  if (!userId || typeof userId !== 'number') {
    const err = new Error('Authentication required: Valid integer user ID is mandatory.');
    err.status = 401;
    err.code = 'UNAUTHENTICATED';
    throw err;
  }

  if (!actionProposal || typeof actionProposal !== 'object') {
    const err = new Error('Invalid proposal: actionProposal must be an object.');
    err.status = 400;
    err.code = 'INVALID_PROPOSAL';
    throw err;
  }

  // M-1: Verify conversation ownership if conversationId is supplied
  if (conversationId) {
    assertValidUuid(conversationId, 'Conversation ID');
    const convCheck = await pool.query(
      `SELECT id FROM ai_conversations WHERE id = $1 AND user_id = $2;`,
      [conversationId, userId]
    );
    if (convCheck.rows.length === 0) {
      const err = new Error('Conversation not found or access denied.');
      err.status = 404;
      err.code = 'CONVERSATION_NOT_FOUND';
      throw err;
    }
  }

  const rawAction = (actionProposal.action || actionProposal.intent || '').toString().trim().toUpperCase();
  let actionType = null;
  let recordType = actionProposal.record_type || null;
  let targetId = actionProposal.target_transaction_id ? parseInt(actionProposal.target_transaction_id, 10) : null;
  let payload = {};

  // M-2: Strict Action Type Allowlist
  if (rawAction === 'PROPOSE_TRANSACTION_CREATE' || ALLOWED_CREATE_ACTIONS.includes(rawAction)) {
    const intent = (actionProposal.intent || rawAction).toString().trim().toUpperCase();
    if (!ALLOWED_CREATE_ACTIONS.includes(intent)) {
      const err = new Error(`Unsupported create action type '${intent}'.`);
      err.status = 400;
      err.code = 'UNSUPPORTED_ACTION';
      throw err;
    }
    actionType = intent;

    // L-1: Validate creation amount
    const validatedAmount = validateFinancialAmount(actionProposal.amount, 'Creation amount');

    const name = (actionProposal.name || '').trim();
    if (!name) {
      const err = new Error('Validation failed: Transaction name is required and cannot be empty.');
      err.status = 400;
      err.code = 'INVALID_NAME';
      throw err;
    }

    const dateVal = validateCalendarDate(actionProposal.date);
    if (!dateVal.valid) {
      const err = new Error(`Validation failed: ${dateVal.reason}`);
      err.status = 400;
      err.code = 'INVALID_DATE';
      throw err;
    }

    const timeVal = validateTime(actionProposal.time);
    if (!timeVal.valid) {
      const err = new Error(`Validation failed: ${timeVal.reason}`);
      err.status = 400;
      err.code = 'INVALID_TIME';
      throw err;
    }

    if (!recordType || !VALID_RECORD_TYPES.includes(recordType)) {
      const err = new Error(`Validation failed: Invalid record type '${recordType}'.`);
      err.status = 400;
      err.code = 'INVALID_RECORD_TYPE';
      throw err;
    }

    // L-2: Normalize non-fixed vs fixed schedule
    let schedule = 'One-time';
    if (actionType.includes('FIXED')) {
      const rawSchedule = (actionProposal.schedule || '').trim();
      schedule = VALID_SCHEDULES.includes(rawSchedule) ? rawSchedule : 'Monthly (1st)';
    }

    payload = {
      name,
      description: (actionProposal.description || '').trim(),
      amount: validatedAmount,
      category: (actionProposal.category || 'General').trim(),
      date: dateVal.date,
      time: timeVal.time,
      schedule,
      associated_wallet: (actionProposal.associated_wallet || 'Primary Wallet').trim(),
    };
  } else if (rawAction === 'PROPOSE_TRANSACTION_UPDATE' || rawAction === 'UPDATE_TRANSACTION') {
    actionType = 'UPDATE_TRANSACTION';
    if (!targetId || isNaN(targetId)) {
      const err = new Error('Validation failed: target_transaction_id is required for update.');
      err.status = 400;
      err.code = 'MISSING_TARGET_ID';
      throw err;
    }

    const changes = actionProposal.proposed_changes || {};
    if (changes.amount !== undefined) {
      changes.amount = validateFinancialAmount(changes.amount, 'Updated amount');
    }

    if (changes.date !== undefined) {
      const dateVal = validateCalendarDate(changes.date);
      if (!dateVal.valid) {
        const err = new Error(`Validation failed: ${dateVal.reason}`);
        err.status = 400;
        err.code = 'INVALID_DATE';
        throw err;
      }
      changes.date = dateVal.date;
    }

    if (changes.time !== undefined) {
      const timeVal = validateTime(changes.time);
      if (!timeVal.valid) {
        const err = new Error(`Validation failed: ${timeVal.reason}`);
        err.status = 400;
        err.code = 'INVALID_TIME';
        throw err;
      }
      changes.time = timeVal.time;
    }

    payload = changes;

    // H-2: Capture original snapshot if missing
    if (!originalRecord || typeof originalRecord !== 'object' || !originalRecord.id) {
      const snapRes = await pool.query(
        `SELECT id, type, name, description, date, time, schedule, category, associated_wallet, amount
         FROM segregation
         WHERE id = $1 AND user_id = $2;`,
        [targetId, userId]
      );
      if (snapRes.rows.length === 0) {
        const err = new Error(`Target transaction #${targetId} not found or access denied.`);
        err.status = 404;
        err.code = 'TARGET_NOT_FOUND';
        throw err;
      }
      const s = snapRes.rows[0];
      originalRecord = {
        id: s.id,
        type: s.type,
        name: s.name,
        description: s.description || '',
        date: formatCalendarDate(s.date),
        time: s.time || null,
        schedule: s.schedule || 'One-time',
        category: s.category || 'General',
        associated_wallet: s.associated_wallet || 'Primary Wallet',
        amount: parseFloat(s.amount),
      };
    }
  } else if (rawAction === 'PROPOSE_TRANSACTION_DELETE' || rawAction === 'DELETE_TRANSACTION') {
    actionType = 'DELETE_TRANSACTION';
    if (!targetId || isNaN(targetId)) {
      const err = new Error('Validation failed: target_transaction_id is required for deletion.');
      err.status = 400;
      err.code = 'MISSING_TARGET_ID';
      throw err;
    }

    // H-2: Capture authoritative original snapshot for delete if not supplied
    if (!originalRecord || typeof originalRecord !== 'object' || !originalRecord.id) {
      const snapRes = await pool.query(
        `SELECT id, type, name, description, date, time, schedule, category, associated_wallet, amount
         FROM segregation
         WHERE id = $1 AND user_id = $2;`,
        [targetId, userId]
      );
      if (snapRes.rows.length === 0) {
        const err = new Error(`Target transaction #${targetId} not found or access denied.`);
        err.status = 404;
        err.code = 'TARGET_NOT_FOUND';
        throw err;
      }
      const s = snapRes.rows[0];
      originalRecord = {
        id: s.id,
        type: s.type,
        name: s.name,
        description: s.description || '',
        date: formatCalendarDate(s.date),
        time: s.time || null,
        schedule: s.schedule || 'One-time',
        category: s.category || 'General',
        associated_wallet: s.associated_wallet || 'Primary Wallet',
        amount: parseFloat(s.amount),
      };
    }

    payload = {
      target_transaction_id: targetId,
      name: actionProposal.name || originalRecord?.name || '',
      amount: actionProposal.amount !== undefined && actionProposal.amount !== null ? parseFloat(actionProposal.amount) : originalRecord?.amount,
    };
  } else {
    const err = new Error(`Unsupported action type '${rawAction}'.`);
    err.status = 400;
    err.code = 'UNSUPPORTED_ACTION';
    throw err;
  }

  const actionId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + PENDING_ACTION_TTL_MS);

  const insertQuery = `
    INSERT INTO ai_pending_actions (
      id, user_id, conversation_id, action_type, record_type, target_id, payload, original_record, status, expires_at
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9)
    RETURNING id, user_id, conversation_id, action_type, record_type, target_id, payload, original_record, status, expires_at, created_at;
  `;

  const res = await pool.query(insertQuery, [
    actionId,
    userId,
    conversationId,
    actionType,
    recordType,
    targetId,
    JSON.stringify(payload),
    originalRecord ? JSON.stringify(originalRecord) : null,
    expiresAt,
  ]);

  return res.rows[0];
}

/**
 * Retrieves a pending action by ID scoped to the authenticated user
 *
 * @param {number} userId - Authenticated user integer ID
 * @param {string} actionId - Pending action UUID
 * @returns {Promise<object>}
 */
async function getPendingAction(userId, actionId) {
  assertValidUuid(actionId);

  const query = `
    SELECT id, user_id, conversation_id, action_type, record_type, target_id, payload, original_record, status, expires_at, created_at, executed_at, cancelled_at
    FROM ai_pending_actions
    WHERE id = $1 AND user_id = $2;
  `;
  const res = await pool.query(query, [actionId, userId]);

  if (res.rows.length === 0) {
    const err = new Error('Pending action not found or access denied.');
    err.status = 404;
    err.code = 'ACTION_NOT_FOUND';
    throw err;
  }

  const row = res.rows[0];

  // Auto-expire if time has elapsed
  if (row.status === 'pending' && new Date(row.expires_at) <= new Date()) {
    await pool.query(
      `UPDATE ai_pending_actions SET status = 'expired' WHERE id = $1;`,
      [actionId]
    );
    row.status = 'expired';
  }

  return row;
}

/**
 * Cancels a pending action proposal (H-1)
 *
 * Safely cancels pending actions only if not expired.
 *
 * @param {number} userId - Authenticated user integer ID
 * @param {string} actionId - Pending action UUID
 * @returns {Promise<object>}
 */
async function cancelPendingAction(userId, actionId) {
  assertValidUuid(actionId);

  // H-1: Atomically update only if pending AND expires_at has not elapsed
  const updateQuery = `
    UPDATE ai_pending_actions
    SET status = 'cancelled', cancelled_at = CURRENT_TIMESTAMP
    WHERE id = $1 AND user_id = $2 AND status = 'pending' AND expires_at > CURRENT_TIMESTAMP
    RETURNING id, status, cancelled_at;
  `;
  const res = await pool.query(updateQuery, [actionId, userId]);

  if (res.rows.length > 0) {
    return {
      success: true,
      message: 'Action proposal cancelled successfully.',
      actionId,
      status: 'cancelled',
      cancelledAt: res.rows[0].cancelled_at,
    };
  }

  // Inspect reason why row was not updated
  const existing = await pool.query(
    `SELECT id, status, expires_at FROM ai_pending_actions WHERE id = $1 AND user_id = $2;`,
    [actionId, userId]
  );

  if (existing.rows.length === 0) {
    const err = new Error('Pending action not found or access denied.');
    err.status = 404;
    err.code = 'ACTION_NOT_FOUND';
    throw err;
  }

  const row = existing.rows[0];

  // H-1: Check expiration first; do not transition expired action to cancelled
  if (new Date(row.expires_at) <= new Date() || row.status === 'expired') {
    if (row.status === 'pending') {
      await pool.query(
        `UPDATE ai_pending_actions SET status = 'expired' WHERE id = $1 AND user_id = $2;`,
        [actionId, userId]
      );
    }
    const err = new Error('Cannot cancel: Action proposal has already expired.');
    err.status = 410;
    err.code = 'ACTION_EXPIRED';
    throw err;
  }

  if (row.status === 'executed') {
    const err = new Error('Cannot cancel: Action has already been executed.');
    err.status = 409;
    err.code = 'ALREADY_EXECUTED';
    throw err;
  }

  if (row.status === 'cancelled') {
    return {
      success: true,
      message: 'Action proposal was already cancelled.',
      actionId,
      status: 'cancelled',
    };
  }

  const err = new Error('Failed to cancel action.');
  err.status = 400;
  err.code = 'CANCEL_FAILED';
  throw err;
}

/**
 * Validates target record against original snapshot to prevent stale executions (H-2)
 *
 * @param {object} current - Live record from database
 * @param {object} orig - Original snapshot captured at proposal time
 * @param {string} actionName - 'deletion' or 'update'
 */
function assertRecordNotStale(current, orig, actionName = 'deletion') {
  if (!orig || typeof orig !== 'object' || Object.keys(orig).length === 0) {
    const err = new Error(`Conflict: Missing original transaction snapshot for ${actionName} verification.`);
    err.status = 409;
    err.code = 'STALE_PROPOSAL';
    throw err;
  }

  // 1. Verify ID
  if (orig.id !== undefined && orig.id !== null && parseInt(orig.id, 10) !== current.id) {
    const err = new Error(`Conflict: Target transaction ID mismatch for ${actionName}.`);
    err.status = 409;
    err.code = 'STALE_PROPOSAL';
    throw err;
  }

  // 2. Verify Amount
  if (orig.amount !== undefined && orig.amount !== null) {
    const origAmt = parseFloat(orig.amount);
    const currAmt = parseFloat(current.amount);
    if (isNaN(origAmt) || Math.abs(currAmt - origAmt) > 0.001) {
      const err = new Error(`Conflict: Transaction amount was modified since the ${actionName} proposal was prepared.`);
      err.status = 409;
      err.code = 'STALE_PROPOSAL';
      throw err;
    }
  }

  // 3. Verify Name
  if (orig.name !== undefined && orig.name !== null && current.name !== orig.name) {
    const err = new Error(`Conflict: Transaction name was modified since the ${actionName} proposal was prepared.`);
    err.status = 409;
    err.code = 'STALE_PROPOSAL';
    throw err;
  }

  // 4. Verify Record Type
  if (orig.type !== undefined && orig.type !== null && current.type !== orig.type) {
    const err = new Error(`Conflict: Transaction type was modified since the ${actionName} proposal was prepared.`);
    err.status = 409;
    err.code = 'STALE_PROPOSAL';
    throw err;
  }

  // 5. Verify Date
  if (orig.date !== undefined && orig.date !== null) {
    const currDate = formatCalendarDate(current.date);
    const origDate = formatCalendarDate(orig.date);
    if (currDate !== origDate) {
      const err = new Error(`Conflict: Transaction date was modified since the ${actionName} proposal was prepared.`);
      err.status = 409;
      err.code = 'STALE_PROPOSAL';
      throw err;
    }
  }

  // 6. Verify Category
  if (orig.category !== undefined && orig.category !== null && current.category !== orig.category) {
    const err = new Error(`Conflict: Transaction category was modified since the ${actionName} proposal was prepared.`);
    err.status = 409;
    err.code = 'STALE_PROPOSAL';
    throw err;
  }

  // 7. Verify Time
  if (orig.time !== undefined && orig.time !== null) {
    const origTime = (orig.time || '').trim();
    const currTime = (current.time || '').trim();
    const normOrigTime = origTime.length >= 5 ? origTime.slice(0, 5) : origTime;
    const normCurrTime = currTime.length >= 5 ? currTime.slice(0, 5) : currTime;
    if (normCurrTime !== normOrigTime) {
      const err = new Error(`Conflict: Transaction time was modified since the ${actionName} proposal was prepared.`);
      err.status = 409;
      err.code = 'STALE_PROPOSAL';
      throw err;
    }
  }

  // 8. Verify Wallet
  if (orig.associated_wallet !== undefined && orig.associated_wallet !== null && current.associated_wallet !== orig.associated_wallet) {
    const err = new Error(`Conflict: Transaction wallet was modified since the ${actionName} proposal was prepared.`);
    err.status = 409;
    err.code = 'STALE_PROPOSAL';
    throw err;
  }

  // 9. Verify Schedule (Step 3.2.2 & Step 3.2.3)
  if (orig.schedule === undefined) {
    if (actionName === 'deletion') {
      const err = new Error(`Conflict: Incomplete original transaction snapshot (missing schedule) for ${actionName} verification.`);
      err.status = 409;
      err.code = 'STALE_PROPOSAL';
      throw err;
    }
  } else {
    const origSchedule = (orig.schedule || 'One-time').trim();
    const currSchedule = (current.schedule || 'One-time').trim();
    if (currSchedule !== origSchedule) {
      const err = new Error(`Conflict: Transaction schedule was modified since the ${actionName} proposal was prepared.`);
      err.status = 409;
      err.code = 'STALE_PROPOSAL';
      throw err;
    }
  }

  // 10. Verify Description (Step 3.2.2 & Step 3.2.3)
  if (orig.description !== undefined) {
    const origDesc = (orig.description || '').trim();
    const currDesc = (current.description || '').trim();
    if (currDesc !== origDesc) {
      const err = new Error(`Conflict: Transaction description was modified since the ${actionName} proposal was prepared.`);
      err.status = 409;
      err.code = 'STALE_PROPOSAL';
      throw err;
    }
  }
}

/**
 * Atomically confirms and executes a verified pending financial action
 *
 * Strict single-use execution with FOR UPDATE locking and rollback on failure.
 *
 * @param {number} userId - Authenticated user integer ID
 * @param {string} actionId - Pending action UUID
 * @returns {Promise<object>} Execution confirmation result
 */
async function confirmPendingAction(userId, actionId) {
  if (!userId || typeof userId !== 'number') {
    const err = new Error('Authentication required: Valid user ID is mandatory.');
    err.status = 401;
    err.code = 'UNAUTHENTICATED';
    throw err;
  }

  assertValidUuid(actionId);

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // 1. Lock the pending action row to prevent concurrent execution or double-confirmation
    const lockQuery = `
      SELECT *
      FROM ai_pending_actions
      WHERE id = $1 AND user_id = $2
      FOR UPDATE;
    `;
    const actionRes = await client.query(lockQuery, [actionId, userId]);

    if (actionRes.rows.length === 0) {
      const err = new Error('Pending action not found or access denied.');
      err.status = 404;
      err.code = 'ACTION_NOT_FOUND';
      throw err;
    }

    const action = actionRes.rows[0];

    // 2. Enforce strict single-use status checks
    if (action.status === 'executed') {
      const err = new Error('This action proposal has already been executed. Duplicate execution rejected.');
      err.status = 409;
      err.code = 'ALREADY_EXECUTED';
      throw err;
    }

    if (action.status === 'cancelled') {
      const err = new Error('This action proposal was cancelled and cannot be executed.');
      err.status = 409;
      err.code = 'ACTION_CANCELLED';
      throw err;
    }

    if (new Date(action.expires_at) <= new Date() || action.status === 'expired') {
      await client.query(`UPDATE ai_pending_actions SET status = 'expired' WHERE id = $1;`, [actionId]);
      await client.query('COMMIT');
      const err = new Error('This action proposal has expired. Please request a new proposal.');
      err.status = 410;
      err.code = 'ACTION_EXPIRED';
      throw err;
    }

    if (action.status !== 'pending') {
      const err = new Error(`Action cannot be executed in status '${action.status}'.`);
      err.status = 409;
      err.code = 'INVALID_ACTION_STATUS';
      throw err;
    }

    const actionType = action.action_type;
    const payload = typeof action.payload === 'string' ? JSON.parse(action.payload) : (action.payload || {});
    let executionResult = null;

    // 3. Execute according to action type
    if (
      actionType === 'CREATE_EXPENSE' ||
      actionType === 'CREATE_FIXED_EXPENSE' ||
      actionType === 'CREATE_INCOME' ||
      actionType === 'CREATE_FIXED_INCOME'
    ) {
      // Re-validate payload fields with L-3 HTTP 400 status codes
      let numericAmount;
      try {
        numericAmount = validateFinancialAmount(payload.amount, 'Amount');
      } catch (valErr) {
        valErr.status = 400;
        valErr.code = 'VALIDATION_ERROR';
        throw valErr;
      }

      const name = (payload.name || '').trim();
      if (!name) {
        const err = new Error('Database validation error: Transaction name is required.');
        err.status = 400;
        err.code = 'VALIDATION_ERROR';
        throw err;
      }

      const dateVal = validateCalendarDate(payload.date);
      if (!dateVal.valid) {
        const err = new Error(`Database validation error: ${dateVal.reason}`);
        err.status = 400;
        err.code = 'VALIDATION_ERROR';
        throw err;
      }

      const timeVal = validateTime(payload.time);
      if (!timeVal.valid) {
        const err = new Error(`Database validation error: ${timeVal.reason}`);
        err.status = 400;
        err.code = 'VALIDATION_ERROR';
        throw err;
      }

      const recordType = action.record_type;
      if (!VALID_RECORD_TYPES.includes(recordType)) {
        const err = new Error(`Database validation error: Invalid record type '${recordType}'.`);
        err.status = 400;
        err.code = 'VALIDATION_ERROR';
        throw err;
      }

      const schedule = payload.schedule || (actionType.includes('FIXED') ? 'Monthly (1st)' : 'One-time');
      const category = (payload.category || 'General').trim();
      const associatedWallet = (payload.associated_wallet || 'Primary Wallet').trim();
      const description = (payload.description || '').trim();

      const insertParams = [
        recordType,
        name,
        description,
        dateVal.date,
        timeVal.time,
        schedule,
        category,
        associatedWallet,
        numericAmount,
        userId,
      ];

      // Primary write to segregation
      const insertSegQuery = `
        INSERT INTO segregation (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        RETURNING id, type, name, description, date, time, schedule, category, associated_wallet, amount, user_id, created_at;
      `;
      const segRes = await client.query(insertSegQuery, insertParams);

      // Dual-write to finance_records for consistency
      const insertFinQuery = `
        INSERT INTO finance_records (type, name, description, date, time, schedule, category, associated_wallet, amount, user_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10);
      `;
      await client.query(insertFinQuery, insertParams);

      executionResult = {
        action: actionType,
        record: {
          ...segRes.rows[0],
          amount: parseFloat(segRes.rows[0].amount),
          date: formatCalendarDate(segRes.rows[0].date),
        },
        message: `Successfully recorded ${recordType.replace('_', ' ')} "${name}" of ₹${numericAmount.toFixed(2)}.`,
      };
    } else if (actionType === 'UPDATE_TRANSACTION') {
      const targetId = action.target_id;
      if (!targetId) {
        const err = new Error('Update error: Target transaction ID is missing.');
        err.status = 400;
        err.code = 'MISSING_TARGET_ID';
        throw err;
      }

      // Recheck target record with lock
      const checkCurrent = await client.query(
        `SELECT id, type, name, description, date, time, schedule, category, associated_wallet, amount
         FROM segregation
         WHERE id = $1 AND user_id = $2
         FOR UPDATE;`,
        [targetId, userId]
      );

      if (checkCurrent.rows.length === 0) {
        const err = new Error('Target transaction to update was not found or was already deleted.');
        err.status = 404;
        err.code = 'TARGET_NOT_FOUND';
        throw err;
      }

      const current = checkCurrent.rows[0];

      // H-2: Stale proposal verification for UPDATE
      const orig = typeof action.original_record === 'string'
        ? JSON.parse(action.original_record)
        : (action.original_record || null);

      assertRecordNotStale(current, orig, 'update');

      // Merge proposed changes with current record
      const finalName = payload.name !== undefined && payload.name.trim().length > 0 ? payload.name.trim() : current.name;
      const finalAmount = payload.amount !== undefined ? validateFinancialAmount(payload.amount, 'Updated amount') : parseFloat(current.amount);
      const finalDescription = payload.description !== undefined ? payload.description.trim() : (current.description || '');
      const finalDate = payload.date !== undefined ? validateCalendarDate(payload.date).date : (current.date ? current.date.toISOString().split('T')[0] : new Date().toISOString().split('T')[0]);
      const finalTime = payload.time !== undefined ? validateTime(payload.time).time : (current.time || '12:00');
      const finalSchedule = payload.schedule !== undefined ? payload.schedule : (current.schedule || 'One-time');
      const finalCategory = payload.category !== undefined ? payload.category.trim() : (current.category || 'General');
      const finalWallet = payload.associated_wallet !== undefined ? payload.associated_wallet.trim() : (current.associated_wallet || 'Primary Wallet');

      const updateParams = [
        finalName,
        finalDescription,
        finalDate,
        finalTime,
        finalSchedule,
        finalCategory,
        finalWallet,
        finalAmount,
        targetId,
        userId,
      ];

      // Primary update on segregation
      const updateSegQuery = `
        UPDATE segregation
        SET name = $1, description = $2, date = $3, time = $4, schedule = $5, category = $6, associated_wallet = $7, amount = $8
        WHERE id = $9 AND user_id = $10
        RETURNING id, type, name, description, date, time, schedule, category, associated_wallet, amount, user_id, created_at;
      `;
      const updateRes = await client.query(updateSegQuery, updateParams);

      // Dual-sync update to finance_records (by id, or matching previous record attributes if id differed)
      const updateFinQuery = `
        UPDATE finance_records
        SET name = $1, description = $2, date = $3, time = $4, schedule = $5, category = $6, associated_wallet = $7, amount = $8
        WHERE id = $9 AND user_id = $10;
      `;
      const finRes = await client.query(updateFinQuery, updateParams);
      if (finRes.rowCount === 0 && current) {
        const fallbackFinQuery = `
          UPDATE finance_records
          SET name = $1, description = $2, date = $3, time = $4, schedule = $5, category = $6, associated_wallet = $7, amount = $8
          WHERE user_id = $9 AND name = $10 AND ROUND(amount::numeric, 2) = ROUND($11::numeric, 2)
          AND id IN (
            SELECT id FROM finance_records
            WHERE user_id = $9 AND name = $10 AND ROUND(amount::numeric, 2) = ROUND($11::numeric, 2)
            ORDER BY id DESC
            LIMIT 1
          );
        `;
        await client.query(fallbackFinQuery, [
          finalName,
          finalDescription,
          finalDate,
          finalTime,
          finalSchedule,
          finalCategory,
          finalWallet,
          finalAmount,
          userId,
          current.name,
          current.amount,
        ]);
      }

      executionResult = {
        action: actionType,
        record: {
          ...updateRes.rows[0],
          amount: parseFloat(updateRes.rows[0].amount),
          date: formatCalendarDate(updateRes.rows[0].date),
        },
        message: `Successfully updated transaction #${targetId} ("${finalName}", ₹${finalAmount.toFixed(2)}).`,
      };
    } else if (actionType === 'DELETE_TRANSACTION') {
      const targetId = action.target_id;
      if (!targetId) {
        const err = new Error('Delete error: Target transaction ID is missing.');
        err.status = 400;
        err.code = 'MISSING_TARGET_ID';
        throw err;
      }

      // Recheck target record with lock
      const checkCurrent = await client.query(
        `SELECT id, type, name, description, date, time, schedule, category, associated_wallet, amount
         FROM segregation
         WHERE id = $1 AND user_id = $2
         FOR UPDATE;`,
        [targetId, userId]
      );

      if (checkCurrent.rows.length === 0) {
        const err = new Error('Target transaction to delete was not found or was already deleted.');
        err.status = 404;
        err.code = 'TARGET_NOT_FOUND';
        throw err;
      }

      const current = checkCurrent.rows[0];

      // H-2: Stale record verification for DELETE
      const orig = typeof action.original_record === 'string'
        ? JSON.parse(action.original_record)
        : (action.original_record || null);

      assertRecordNotStale(current, orig, 'deletion');

      // Delete from segregation
      await client.query(`DELETE FROM segregation WHERE id = $1 AND user_id = $2;`, [targetId, userId]);

      // Delete from finance_records (by id or matching attributes)
      const delFin = await client.query(`DELETE FROM finance_records WHERE id = $1 AND user_id = $2;`, [targetId, userId]);
      if (delFin.rowCount === 0 && current) {
        await client.query(
          `DELETE FROM finance_records
           WHERE user_id = $1 AND name = $2 AND ROUND(amount::numeric, 2) = ROUND($3::numeric, 2)
           AND id IN (
             SELECT id FROM finance_records
             WHERE user_id = $1 AND name = $2 AND ROUND(amount::numeric, 2) = ROUND($3::numeric, 2)
             ORDER BY id DESC
             LIMIT 1
           );`,
          [userId, current.name, current.amount]
        );
      }

      executionResult = {
        action: actionType,
        deletedId: targetId,
        message: `Successfully deleted transaction #${targetId} ("${current.name}", ₹${parseFloat(current.amount).toFixed(2)}).`,
      };
    } else {
      const err = new Error(`Unsupported action execution type '${actionType}'.`);
      err.status = 400;
      err.code = 'UNSUPPORTED_ACTION';
      throw err;
    }

    // 4. Mark pending action status as executed
    await client.query(
      `UPDATE ai_pending_actions
       SET status = 'executed', executed_at = CURRENT_TIMESTAMP
       WHERE id = $1;`,
      [actionId]
    );

    await client.query('COMMIT');

    return {
      success: true,
      actionId,
      status: 'executed',
      ...executionResult,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  PENDING_ACTION_TTL_MS,
  validateFinancialAmount,
  preparePendingAction,
  getPendingAction,
  cancelPendingAction,
  confirmPendingAction,
};
