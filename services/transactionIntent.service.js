/**
 * STS FINTECH PRIVATE LIMITED
 * Structured Transaction Intent Detection Service (AI Transaction Assistant - Step 2.2)
 *
 * Implements intent classification, parameter extraction, and structured proposal generation
 * for conversational transaction management.
 *
 * Supported Intents:
 * - CREATE_EXPENSE        -> record_type: 'additional_expense'
 * - CREATE_FIXED_EXPENSE  -> record_type: 'fixed_expense'
 * - CREATE_INCOME         -> record_type: 'additional_income'
 * - CREATE_FIXED_INCOME   -> record_type: 'fixed_income'
 * - SEARCH_TRANSACTIONS   -> read-only query
 * - UPDATE_TRANSACTION    -> proposal only (requires target identification)
 * - DELETE_TRANSACTION    -> proposal only (requires target identification)
 * - GET_FINANCIAL_SUMMARY -> routes to existing financial tools
 * - UNKNOWN               -> requests clarification
 *
 * STRICT SAFETY BOUNDARY:
 * - This service NEVER performs database INSERT, UPDATE, or DELETE operations.
 * - All mutations are PROPOSALS ONLY, requiring future interactive confirmation.
 * - User identity is strictly derived from the authenticated session (req.user.id).
 * - LLM-provided user IDs or transaction IDs are never trusted as authoritative.
 */

const pool = require('../db');
const {
  getIstTodayString,
  getIstCurrentTimeString,
  formatCalendarDate,
  addCalendarDays,
  getDaysInCalendarMonth,
} = require('../utils/istDate');

// Canonical Intent Identifiers
const SUPPORTED_INTENTS = [
  'CREATE_EXPENSE',
  'CREATE_FIXED_EXPENSE',
  'CREATE_INCOME',
  'CREATE_FIXED_INCOME',
  'SEARCH_TRANSACTIONS',
  'UPDATE_TRANSACTION',
  'DELETE_TRANSACTION',
  'GET_FINANCIAL_SUMMARY',
  'UNKNOWN',
];

// Mapping from Intent to Database Record Type in `segregation` table
const INTENT_TO_RECORD_TYPE = {
  CREATE_EXPENSE: 'additional_expense',
  CREATE_FIXED_EXPENSE: 'fixed_expense',
  CREATE_INCOME: 'additional_income',
  CREATE_FIXED_INCOME: 'fixed_income',
};

// Allowed Record Types in `segregation`
const VALID_RECORD_TYPES = [
  'additional_income',
  'additional_expense',
  'fixed_income',
  'fixed_expense',
  'bill',
];

const NEUTRAL_RECORD_TYPES = [
  'self_transfer',
  'refund',
  'investment',
  'cc_bill_payment',
];

const SEARCHABLE_RECORD_TYPES = [...VALID_RECORD_TYPES, ...NEUTRAL_RECORD_TYPES];

// Standard Categories in the Application
const STANDARD_CATEGORIES = [
  'Food & Dining',
  'Groceries',
  'Shopping',
  'Transportation',
  'Utilities & Bills',
  'Entertainment',
  'Housing & Rent',
  'Healthcare',
  'Subscriptions',
  'Financial Services',
  'Operations & Travel',
  'Consulting',
  'Retainer',
  'Software Subscription',
  'Investment & Yield',
  'Infrastructure & Cloud',
  'Payroll & Salaries',
  'General',
];

/**
 * Standard OpenAI Function Calling Tool Definition for Structured Intent Proposals
 */
const TRANSACTION_INTENT_TOOL_DEFINITION = {
  type: 'function',
  function: {
    name: 'proposeTransactionIntent',
    description:
      'Propose a structured financial transaction management action when the user wants to add, create, update, delete, or search personal income or expense records. This tool parses the intent, validates required fields, identifies missing details, and outputs a proposal. It NEVER executes database mutations.',
    parameters: {
      type: 'object',
      required: ['intent'],
      properties: {
        intent: {
          type: 'string',
          enum: SUPPORTED_INTENTS,
          description: 'The recognized financial transaction intent.',
        },
        amount: {
          type: 'number',
          description: 'Monetary amount in Indian Rupees (INR). Must be greater than 0 for creation.',
        },
        target_amount: {
          type: 'number',
          description: 'Original or current transaction amount to identify the target record for update or delete.',
        },
        name: {
          type: 'string',
          description: 'Title or entry name for the transaction (e.g., "Lunch with client", "Flat Rent", "Salary").',
        },
        description: {
          type: 'string',
          description: 'Detailed description or notes about the transaction.',
        },
        category: {
          type: 'string',
          description: 'Expense or income category (e.g., Food & Dining, Utilities & Bills, Housing & Rent, Consulting).',
        },
        date: {
          type: 'string',
          description: 'Transaction date in YYYY-MM-DD format, or relative descriptor ("today", "yesterday").',
        },
        time: {
          type: 'string',
          description: 'Transaction time in HH:mm format (optional).',
        },
        schedule: {
          type: 'string',
          description: 'Frequency schedule: "One-time" for additional transactions; "Monthly (1st)", "Monthly (15th)", "Quarterly", etc. for fixed transactions.',
        },
        associated_wallet: {
          type: 'string',
          description: 'Associated bank account or wallet name (e.g., "Primary Wallet", "HDFC Corporate Account").',
        },
        search_query: {
          type: 'string',
          description: 'Keyword search terms to identify transactions (for search, update, or delete).',
        },
        target_transaction_id: {
          type: 'integer',
          description: 'Candidate integer ID of the transaction to update or delete (treated as untrusted candidate).',
        },
        clarification_needed: {
          type: 'boolean',
          description: 'Set to true if essential details (like amount or description) are missing from user prompt.',
        },
        clarification_question: {
          type: 'string',
          description: 'Specific question to ask the user to clarify missing details.',
        },
      },
    },
  },
};

/**
 * Validates and normalizes calendar dates (YYYY-MM-DD) or relative date descriptors.
 * Ensures true calendar validity (e.g. rejects 2026-02-30, validates 2024-02-29 leap year).
 *
 * @param {string} rawDate
 * @returns {{ valid: boolean, date: string|null, reason?: string, isDefault?: boolean }}
 */
function validateCalendarDate(rawDate, options = {}) {
  const refNow = options.now || new Date();
  const todayStr = getIstTodayString(refNow);

  if (rawDate === null || rawDate === undefined || (typeof rawDate === 'string' && rawDate.trim() === '')) {
    return { valid: true, date: todayStr, isDefault: true };
  }

  if (typeof rawDate !== 'string') {
    return { valid: false, date: null, reason: 'Date must be a string' };
  }

  const trimmed = rawDate.trim().toLowerCase();

  if (trimmed === 'today' || trimmed === 'innikku' || trimmed === 'aaj') {
    return { valid: true, date: todayStr };
  }
  if (trimmed === 'yesterday' || trimmed === 'nethu' || trimmed === 'kal') {
    return { valid: true, date: addCalendarDays(todayStr, -1) };
  }

  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    return { valid: false, date: null, reason: `Invalid format "${rawDate}". Expected YYYY-MM-DD.` };
  }

  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  const day = parseInt(match[3], 10);

  if (month < 1 || month > 12) {
    return { valid: false, date: null, reason: `Invalid month "${match[2]}". Month must be between 01 and 12.` };
  }

  const daysInMonth = getDaysInCalendarMonth(year, month);
  if (day < 1 || day > daysInMonth) {
    return {
      valid: false,
      date: null,
      reason: `Invalid day "${match[3]}" for month ${match[2]} in year ${year} (max days: ${daysInMonth}).`,
    };
  }

  const formatted = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { valid: true, date: formatted };
}

/**
 * Validates and normalizes time strings (HH:mm).
 * Ensures hours 00-23 and minutes 00-59.
 *
 * @param {string} rawTime
 * @returns {{ valid: boolean, time: string|null, reason?: string, isDefault?: boolean }}
 */
function validateTime(rawTime, options = {}) {
  if (rawTime === null || rawTime === undefined || (typeof rawTime === 'string' && rawTime.trim() === '')) {
    const defaultTime = getIstCurrentTimeString(options.now);
    return { valid: true, time: defaultTime, isDefault: true };
  }

  if (typeof rawTime !== 'string') {
    return { valid: false, time: null, reason: 'Time must be a string' };
  }

  const trimmed = rawTime.trim();
  const match = trimmed.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) {
    return { valid: false, time: null, reason: `Invalid format "${rawTime}". Expected HH:mm.` };
  }

  const hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);

  if (hours < 0 || hours > 23) {
    return { valid: false, time: null, reason: `Invalid hour "${match[1]}". Hours must be between 00 and 23.` };
  }

  if (minutes < 0 || minutes > 59) {
    return { valid: false, time: null, reason: `Invalid minute "${match[2]}". Minutes must be between 00 and 59.` };
  }

  const formatted = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
  return { valid: true, time: formatted };
}

/**
 * Normalizes relative dates ("today", "yesterday") or validates YYYY-MM-DD.
 * Returns valid YYYY-MM-DD string, or null if the date is explicitly provided but invalid.
 * If rawDate is omitted or empty, returns today's date in YYYY-MM-DD.
 */
function normalizeDate(rawDate) {
  const res = validateCalendarDate(rawDate);
  return res.valid ? res.date : null;
}

/**
 * Searches user transactions in `segregation` table (STRICTLY READ-ONLY)
 *
 * @param {number} userId - Authenticated user integer ID
 * @param {object} params
 * @param {string} [params.query] - Keyword to search in name, description, category
 * @param {number|string} [params.amount] - Exact monetary amount filter
 * @param {string} [params.type] - Record type filter
 * @param {string} [params.startDate] - YYYY-MM-DD
 * @param {string} [params.endDate] - YYYY-MM-DD
 * @param {number} [params.limit=5] - Maximum records to return (capped at 10)
 * @returns {Promise<Array<object>>}
 */
async function searchUserTransactions(userId, { query = '', amount = null, type = null, startDate = null, endDate = null, limit = 5 } = {}) {
  if (!userId || typeof userId !== 'number') {
    throw new Error('Authentication required: Valid user ID is mandatory.');
  }

  const cappedLimit = Math.min(10, Math.max(1, parseInt(limit, 10) || 5));
  const conditions = ['user_id = $1'];
  const params = [userId];
  let paramIdx = 2;

  if (type && SEARCHABLE_RECORD_TYPES.includes(type)) {
    conditions.push(`type = $${paramIdx}`);
    params.push(type);
    paramIdx++;
  }

  if (amount !== null && amount !== undefined && amount !== '') {
    const numAmt = parseFloat(amount);
    if (!isNaN(numAmt) && numAmt > 0) {
      conditions.push(`ROUND(amount::numeric, 2) = ROUND($${paramIdx}::numeric, 2)`);
      params.push(Math.round(numAmt * 100) / 100);
      paramIdx++;
    }
  }

  if (query && typeof query === 'string' && query.trim().length > 0) {
    conditions.push(`(name ILIKE $${paramIdx} OR description ILIKE $${paramIdx} OR category ILIKE $${paramIdx})`);
    params.push(`%${query.trim()}%`);
    paramIdx++;
  }

  if (startDate) {
    conditions.push(`date >= $${paramIdx}`);
    params.push(startDate);
    paramIdx++;
  }

  if (endDate) {
    conditions.push(`date <= $${paramIdx}`);
    params.push(endDate);
    paramIdx++;
  }

  const sql = `
    SELECT id, type, flow_type, flow_nature, excluded_from_totals, name, description, date, time, schedule, category, associated_wallet, amount, created_at
    FROM segregation
    WHERE ${conditions.join(' AND ')}
    ORDER BY date DESC, created_at DESC
    LIMIT ${cappedLimit};
  `;

  const res = await pool.query(sql, params);
  return (res.rows || []).map((r) => ({
    ...r,
    amount: parseFloat(r.amount) || 0,
    date: formatCalendarDate(r.date),
    excluded_from_totals: Boolean(r.excluded_from_totals) || NEUTRAL_RECORD_TYPES.includes(r.flow_type || r.type),
  }));
}

/**
 * Validates and formats a structured intent proposal
 *
 * @param {number} userId - Authenticated user integer ID
 * @param {object} rawArgs - Tool arguments passed by LLM
 * @returns {Promise<object>} Structured intent proposal response
 */
async function validateAndProposeIntent(userId, rawArgs = {}) {
  if (!userId || typeof userId !== 'number') {
    throw new Error('Authentication required: Valid integer user ID is mandatory.');
  }

  // Handle malformed or non-object arguments
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  const rawIntent = (args.intent || 'UNKNOWN').toString().trim().toUpperCase();
  const intent = SUPPORTED_INTENTS.includes(rawIntent) ? rawIntent : 'UNKNOWN';

  // 1. Handle UNKNOWN Intent
  if (intent === 'UNKNOWN') {
    return {
      intent: 'UNKNOWN',
      record_type: null,
      requires_clarification: true,
      missing_fields: ['intent'],
      clarification_prompt:
        'I specialize in personal financial management. You can ask me to record an expense, add an income, track fixed bills, search transactions, or summarize your spending.',
      actionProposal: null,
      message: 'Unknown transaction intent. Clarification required.',
    };
  }

  // 2. Handle GET_FINANCIAL_SUMMARY Intent
  if (intent === 'GET_FINANCIAL_SUMMARY') {
    return {
      intent: 'GET_FINANCIAL_SUMMARY',
      record_type: null,
      requires_clarification: false,
      missing_fields: [],
      clarification_prompt: null,
      actionProposal: {
        action: 'GET_FINANCIAL_SUMMARY',
        period: args.period || 'currentMonth',
        currency: 'INR',
      },
      message: 'Routing to financial summary tool.',
    };
  }

  // 3. Handle SEARCH_TRANSACTIONS Intent
  if (intent === 'SEARCH_TRANSACTIONS') {
    const q = (args.search_query || args.name || args.description || '').trim();
    const typeFilter = args.record_type && VALID_RECORD_TYPES.includes(args.record_type) ? args.record_type : null;
    const searchAmt = args.amount !== undefined && args.amount !== null ? parseFloat(args.amount) : null;
    const validSearchAmt = searchAmt !== null && !isNaN(searchAmt) && Number.isFinite(searchAmt) && searchAmt > 0 && searchAmt <= 9999999999.99 ? searchAmt : null;

    if (args.startDate) {
      const startVal = validateCalendarDate(args.startDate);
      if (!startVal.valid) {
        return {
          intent: 'SEARCH_TRANSACTIONS',
          record_type: typeFilter,
          requires_clarification: true,
          missing_fields: ['startDate'],
          clarification_prompt: `The start date "${args.startDate}" is not a valid calendar date (${startVal.reason}).`,
          actionProposal: null,
          message: `Invalid startDate "${args.startDate}". Clarification required.`,
        };
      }
    }
    if (args.endDate) {
      const endVal = validateCalendarDate(args.endDate);
      if (!endVal.valid) {
        return {
          intent: 'SEARCH_TRANSACTIONS',
          record_type: typeFilter,
          requires_clarification: true,
          missing_fields: ['endDate'],
          clarification_prompt: `The end date "${args.endDate}" is not a valid calendar date (${endVal.reason}).`,
          actionProposal: null,
          message: `Invalid endDate "${args.endDate}". Clarification required.`,
        };
      }
    }

    const candidates = await searchUserTransactions(userId, {
      query: q,
      amount: validSearchAmt,
      type: typeFilter,
      startDate: args.startDate,
      endDate: args.endDate,
      limit: 5,
    });

    return {
      intent: 'SEARCH_TRANSACTIONS',
      record_type: typeFilter,
      requires_clarification: false,
      missing_fields: [],
      clarification_prompt: null,
      search_query: q,
      matches_found: candidates.length,
      candidates,
      actionProposal: {
        action: 'SEARCH_TRANSACTIONS',
        query: q,
        amount: validSearchAmt,
        results_count: candidates.length,
      },
      message: `Found ${candidates.length} matching transaction(s) in your verified records.`,
    };
  }

  // 4. Handle CREATE INTENTS (Expense, Fixed Expense, Income, Fixed Income)
  const isCreateIntent = [
    'CREATE_EXPENSE',
    'CREATE_FIXED_EXPENSE',
    'CREATE_INCOME',
    'CREATE_FIXED_INCOME',
  ].includes(intent);

  if (isCreateIntent) {
    const recordType = INTENT_TO_RECORD_TYPE[intent];
    const isFixed = intent.includes('FIXED');

    // Parse amount
    const rawAmt = args.amount;
    const numericAmount = rawAmt !== undefined && rawAmt !== null ? parseFloat(rawAmt) : null;
    const isAmountValid = numericAmount !== null && !isNaN(numericAmount) && Number.isFinite(numericAmount) && numericAmount > 0 && numericAmount <= 9999999999.99;

    // Parse name and description
    const rawName = (args.name || args.description || '').trim();
    const rawDesc = (args.description || args.name || '').trim();

    // Determine missing required fields
    const missingFields = [];
    if (!isAmountValid) {
      missingFields.push('amount');
    }
    if (!rawName) {
      missingFields.push('name');
    }

    if (missingFields.length > 0) {
      let prompt = '';
      if (missingFields.includes('amount') && missingFields.includes('name')) {
        prompt = `Please specify the amount and what this ${intent.toLowerCase().replace('_', ' ')} is for.`;
      } else if (missingFields.includes('amount')) {
        prompt = `How much did you spend or receive for ${rawName}? Please specify the amount in ₹.`;
      } else {
        prompt = `What is this ₹${numericAmount} ${intent.toLowerCase().replace('_', ' ')} for (e.g., Lunch, Groceries, Rent, Consulting)?`;
      }

      return {
        intent,
        record_type: recordType,
        requires_clarification: true,
        missing_fields: missingFields,
        clarification_prompt: prompt,
        actionProposal: null,
        message: `Missing required transaction details: ${missingFields.join(', ')}.`,
      };
    }

    // Validate calendar date if provided (defaults to Asia/Kolkata today)
    let dateStr = getIstTodayString();
    if (args.date !== undefined && args.date !== null && String(args.date).trim() !== '') {
      const dateVal = validateCalendarDate(args.date);
      if (!dateVal.valid) {
        return {
          intent,
          record_type: recordType,
          requires_clarification: true,
          missing_fields: ['date'],
          clarification_prompt: `The date "${args.date}" is not a valid calendar date (${dateVal.reason}). Please provide a valid date in YYYY-MM-DD format (or "today", "yesterday").`,
          actionProposal: null,
          message: `Invalid calendar date "${args.date}". Clarification required.`,
        };
      }
      dateStr = dateVal.date;
    }

    // Validate time if provided (defaults to Asia/Kolkata HH:mm)
    let timeStr = getIstCurrentTimeString();
    if (args.time !== undefined && args.time !== null && String(args.time).trim() !== '') {
      const timeVal = validateTime(args.time);
      if (!timeVal.valid) {
        return {
          intent,
          record_type: recordType,
          requires_clarification: true,
          missing_fields: ['time'],
          clarification_prompt: `The time "${args.time}" is not a valid time (${timeVal.reason}). Please provide a valid time in HH:mm format.`,
          actionProposal: null,
          message: `Invalid time "${args.time}". Clarification required.`,
        };
      }
      timeStr = timeVal.time;
    }

    // Default schedule
    let schedule = args.schedule || (isFixed ? 'Monthly (1st)' : 'One-time');
    if (!isFixed && schedule !== 'One-time') {
      schedule = 'One-time';
    }

    // Default category & wallet
    const category = (args.category || 'General').trim();
    const associatedWallet = (args.associated_wallet || 'Primary Wallet').trim();

    const proposal = {
      action: 'PROPOSE_TRANSACTION_CREATE',
      status: 'PROPOSED_PENDING_CONFIRMATION',
      intent,
      record_type: recordType,
      name: rawName,
      description: rawDesc,
      amount: Math.round(numericAmount * 100) / 100,
      category,
      date: dateStr,
      time: timeStr,
      schedule,
      associated_wallet: associatedWallet,
      requires_confirmation: true,
    };

    return {
      intent,
      record_type: recordType,
      requires_clarification: false,
      missing_fields: [],
      clarification_prompt: null,
      actionProposal: proposal,
      message: `Transaction proposal prepared: ${proposal.intent} of ₹${proposal.amount} for "${proposal.name}". Awaiting confirmation.`,
    };
  }

  // 5. Handle DELETE_TRANSACTION Intent
  if (intent === 'DELETE_TRANSACTION') {
    const rawTargetId = args.target_transaction_id;
    const candId = rawTargetId ? parseInt(rawTargetId, 10) : null;
    const queryTerm = (args.search_query || args.name || args.description || '').trim();

    // Parse amount if provided
    const rawAmt = args.amount !== undefined && args.amount !== null ? args.amount : args.target_amount;
    const numericAmount = rawAmt !== undefined && rawAmt !== null ? parseFloat(rawAmt) : null;
    const hasValidAmount = numericAmount !== null && !isNaN(numericAmount) && Number.isFinite(numericAmount) && numericAmount > 0 && numericAmount <= 9999999999.99;
    const exactAmount = hasValidAmount ? Math.round(numericAmount * 100) / 100 : null;

    // If candidate ID provided, verify ownership in read-only query
    if (candId && !isNaN(candId)) {
      const checkRes = await pool.query(
        `SELECT id, type, name, description, amount, date, category, associated_wallet
         FROM segregation
         WHERE id = $1 AND user_id = $2;`,
        [candId, userId]
      );

      if (checkRes.rows.length === 0) {
        return {
          intent: 'DELETE_TRANSACTION',
          record_type: null,
          requires_clarification: true,
          missing_fields: ['target_transaction_id'],
          clarification_prompt: `Transaction ID #${candId} was not found in your ledger records. Which transaction would you like to delete?`,
          actionProposal: null,
          message: `Transaction #${candId} not found or unowned.`,
        };
      }

      const match = checkRes.rows[0];
      return {
        intent: 'DELETE_TRANSACTION',
        record_type: match.type,
        requires_clarification: false,
        missing_fields: [],
        clarification_prompt: null,
        target_record: {
          id: match.id,
          name: match.name,
          amount: parseFloat(match.amount),
          date: formatCalendarDate(match.date),
          category: match.category,
        },
        actionProposal: {
          action: 'PROPOSE_TRANSACTION_DELETE',
          status: 'PROPOSED_PENDING_CONFIRMATION',
          target_transaction_id: match.id,
          name: match.name,
          amount: parseFloat(match.amount),
          date: formatCalendarDate(match.date),
          requires_confirmation: true,
        },
        message: `Deletion proposal prepared for transaction #${match.id} ("${match.name}", ₹${match.amount}). Awaiting confirmation.`,
      };
    }

    // If query terms OR amount provided, perform safe filtered search
    if (queryTerm || exactAmount !== null) {
      const candidates = await searchUserTransactions(userId, {
        query: queryTerm,
        amount: exactAmount,
        limit: 5,
      });

      if (candidates.length === 1) {
        const match = candidates[0];
        return {
          intent: 'DELETE_TRANSACTION',
          record_type: match.type,
          requires_clarification: false,
          missing_fields: [],
          clarification_prompt: null,
          target_record: match,
          actionProposal: {
            action: 'PROPOSE_TRANSACTION_DELETE',
            status: 'PROPOSED_PENDING_CONFIRMATION',
            target_transaction_id: match.id,
            name: match.name,
            amount: match.amount,
            date: match.date,
            requires_confirmation: true,
          },
          message: `Identified matching transaction #${match.id} ("${match.name}", ₹${match.amount}). Awaiting confirmation to delete.`,
        };
      }

      const desc = queryTerm && exactAmount !== null
        ? `"${queryTerm}" of ₹${exactAmount}`
        : (queryTerm ? `"${queryTerm}"` : `₹${exactAmount}`);

      if (candidates.length > 1) {
        return {
          intent: 'DELETE_TRANSACTION',
          record_type: null,
          requires_clarification: true,
          multiple_matches: true,
          candidates,
          missing_fields: ['target_transaction_id'],
          clarification_prompt: `I found ${candidates.length} transactions matching ${desc}. Please specify which one you want to delete by noting its ID or time.`,
          actionProposal: null,
          message: `Multiple candidate transactions found for deletion. User selection required.`,
        };
      }

      // 0 candidates found
      return {
        intent: 'DELETE_TRANSACTION',
        record_type: null,
        requires_clarification: true,
        missing_fields: ['target_transaction_id'],
        clarification_prompt: `I could not find any transaction matching ${desc} in your ledger records. Which transaction would you like to delete?`,
        actionProposal: null,
        message: `No matching transaction found for deletion (${desc}). Clarification required.`,
      };
    }

    // Ambiguous deletion request with no query terms or amount
    return {
      intent: 'DELETE_TRANSACTION',
      record_type: null,
      requires_clarification: true,
      missing_fields: ['target_transaction_id'],
      clarification_prompt:
        'Which transaction would you like to delete? Please specify the name, amount, or date (e.g., "Delete yesterday\'s ₹500 lunch expense").',
      actionProposal: null,
      message: 'Ambiguous deletion request. Clarification required.',
    };
  }

  // 6. Handle UPDATE_TRANSACTION Intent
  if (intent === 'UPDATE_TRANSACTION') {
    const rawTargetId = args.target_transaction_id;
    const candId = rawTargetId ? parseInt(rawTargetId, 10) : null;
    const queryTerm = (args.search_query || args.name || args.description || '').trim();
    const newAmount = args.amount !== undefined && args.amount !== null ? parseFloat(args.amount) : null;

    // Target amount to search/identify candidate
    const rawTargetAmt = args.target_amount;
    const numericTargetAmt = rawTargetAmt !== undefined && rawTargetAmt !== null ? parseFloat(rawTargetAmt) : null;
    const hasTargetAmt = numericTargetAmt !== null && !isNaN(numericTargetAmt) && Number.isFinite(numericTargetAmt) && numericTargetAmt > 0 && numericTargetAmt <= 9999999999.99;
    const exactTargetAmt = hasTargetAmt ? Math.round(numericTargetAmt * 100) / 100 : null;

    let matchedRecord = null;

    if (candId && !isNaN(candId)) {
      const checkRes = await pool.query(
        `SELECT id, type, name, description, amount, date, category, associated_wallet
         FROM segregation
         WHERE id = $1 AND user_id = $2;`,
        [candId, userId]
      );
      if (checkRes.rows.length > 0) {
        matchedRecord = checkRes.rows[0];
      }
    } else if (queryTerm || exactTargetAmt !== null) {
      const candidates = await searchUserTransactions(userId, {
        query: queryTerm,
        amount: exactTargetAmt,
        limit: 3,
      });
      if (candidates.length === 1) {
        matchedRecord = candidates[0];
      } else if (candidates.length > 1) {
        const desc = queryTerm && exactTargetAmt !== null
          ? `"${queryTerm}" of ₹${exactTargetAmt}`
          : (queryTerm ? `"${queryTerm}"` : `₹${exactTargetAmt}`);

        return {
          intent: 'UPDATE_TRANSACTION',
          record_type: null,
          requires_clarification: true,
          multiple_matches: true,
          candidates,
          missing_fields: ['target_transaction_id'],
          clarification_prompt: `I found ${candidates.length} transactions matching ${desc}. Which one would you like to update?`,
          actionProposal: null,
          message: 'Multiple candidate transactions found for update. User selection required.',
        };
      }
    }

    if (!matchedRecord) {
      const desc = queryTerm && exactTargetAmt !== null
        ? `matching "${queryTerm}" of ₹${exactTargetAmt}`
        : (queryTerm ? `matching "${queryTerm}"` : (exactTargetAmt !== null ? `of ₹${exactTargetAmt}` : ''));

      return {
        intent: 'UPDATE_TRANSACTION',
        record_type: null,
        requires_clarification: true,
        missing_fields: ['target_transaction_id'],
        clarification_prompt: desc
          ? `I could not find any transaction ${desc} in your ledger records. Which transaction would you like to update?`
          : 'Which transaction would you like to update? Please provide the name, date, or ID of the record you wish to modify.',
        actionProposal: null,
        message: 'Target transaction could not be identified for update. Clarification required.',
      };
    }

    // Build update proposal
    const updatedProps = {};
    if (newAmount !== null && !isNaN(newAmount) && Number.isFinite(newAmount) && newAmount > 0 && newAmount <= 9999999999.99) {
      updatedProps.amount = Math.round(newAmount * 100) / 100;
    }
    if (args.name && args.name.trim().length > 0) {
      updatedProps.name = args.name.trim();
    }
    if (args.category && args.category.trim().length > 0) {
      updatedProps.category = args.category.trim();
    }
    if (args.date !== undefined && args.date !== null && String(args.date).trim() !== '') {
      const dateVal = validateCalendarDate(args.date);
      if (!dateVal.valid) {
        return {
          intent: 'UPDATE_TRANSACTION',
          record_type: matchedRecord.type,
          requires_clarification: true,
          missing_fields: ['date'],
          clarification_prompt: `The date "${args.date}" is not a valid calendar date (${dateVal.reason}). Please provide a valid date in YYYY-MM-DD format.`,
          actionProposal: null,
          message: `Invalid calendar date "${args.date}". Clarification required.`,
        };
      }
      updatedProps.date = dateVal.date;
    }
    if (args.time !== undefined && args.time !== null && String(args.time).trim() !== '') {
      const timeVal = validateTime(args.time);
      if (!timeVal.valid) {
        return {
          intent: 'UPDATE_TRANSACTION',
          record_type: matchedRecord.type,
          requires_clarification: true,
          missing_fields: ['time'],
          clarification_prompt: `The time "${args.time}" is not a valid time (${timeVal.reason}). Please provide a valid time in HH:mm format.`,
          actionProposal: null,
          message: `Invalid time "${args.time}". Clarification required.`,
        };
      }
      updatedProps.time = timeVal.time;
    }

    const proposal = {
      action: 'PROPOSE_TRANSACTION_UPDATE',
      status: 'PROPOSED_PENDING_CONFIRMATION',
      target_transaction_id: matchedRecord.id,
      original_record: {
        id: matchedRecord.id,
        name: matchedRecord.name,
        amount: parseFloat(matchedRecord.amount),
        category: matchedRecord.category,
      },
      proposed_changes: updatedProps,
      requires_confirmation: true,
    };

    return {
      intent: 'UPDATE_TRANSACTION',
      record_type: matchedRecord.type,
      requires_clarification: false,
      missing_fields: [],
      clarification_prompt: null,
      actionProposal: proposal,
      message: `Update proposal prepared for transaction #${matchedRecord.id}. Awaiting confirmation.`,
    };
  }

  // Fallback
  return {
    intent: 'UNKNOWN',
    record_type: null,
    requires_clarification: true,
    missing_fields: ['intent'],
    clarification_prompt: 'How can I assist with your personal financial ledger?',
    actionProposal: null,
  };
}

module.exports = {
  SUPPORTED_INTENTS,
  INTENT_TO_RECORD_TYPE,
  VALID_RECORD_TYPES,
  STANDARD_CATEGORIES,
  TRANSACTION_INTENT_TOOL_DEFINITION,
  validateCalendarDate,
  validateTime,
  normalizeDate,
  searchUserTransactions,
  validateAndProposeIntent,
};
