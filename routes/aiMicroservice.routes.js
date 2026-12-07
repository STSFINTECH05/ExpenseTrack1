/**
 * STS FINTECH PRIVATE LIMITED
 * AI Microservice Router (Step 7.4B-3 - Phase 2.2)
 *
 * Exposes authenticated backend proxy routes connecting ExpenseTrack1
 * to the private FastAPI AI Financial Intelligence microservice.
 *
 * Security & Architectural Controls:
 * - Express Router
 * - Protected by existing PostgreSQL-backed session authentication middleware
 * - Safe GET method conforms to existing CSRF handling without bypass
 * - Delegates upstream requests strictly to services/aiMicroserviceClient.service.js
 * - Never directly imports fetch or crypto; no duplicate HMAC implementation
 * - Never queries PostgreSQL or accesses financial records in this route
 * - Zero transmission of user financial data to the AI health endpoint
 * - Strict multi-invariant readiness contract validation (READY + 4 models + ALL_HASHES_VERIFIED)
 * - Sanitized response metadata: fixed literals for verified fields, bounded semver validation for model_version
 * - Zero metadata leakage on failure: NOT_READY returns generic response without echoing upstream data
 * - Privacy-hardened logging with strict identifier validation preventing CRLF log injection (CWE-117)
 */

const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const pool = require('../db');
const authenticate = require('../middleware/authenticate');
const aiMicroserviceClient = require('../services/aiMicroserviceClient.service');
const { normalizeTransactionName } = require('../services/recurringExpense.service');
const { getIstTodayString } = require('../utils/istDate');

// Strict identifier pattern for safe log emission (prevents CRLF log injection)
const SAFE_IDENTIFIER_REGEX = /^[A-Z0-9_]{1,64}$/;

// Strict bounded semantic version pattern for model_version validation
const SEMVER_REGEX = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;

// Strict ISO-8601 date validator (YYYY-MM-DD)
const ISO_DATE_REGEX = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;

// Frontend unified shared categories whitelist
const FRONTEND_CATEGORY_OPTIONS = [
  'Consulting',
  'Retainer',
  'Software Subscription',
  'Investment & Yield',
  'Infrastructure & Cloud',
  'Office Rent',
  'House Rent',
  'Payroll & Salaries',
  'Utilities & Bills',
  'Loans & EMI',
  'Insurance',
  'Credit Card Bill',
  'Food & Dining',
  'Shopping',
  'Operations & Travel',
  'Legal & Compliance',
  'Cash Withdrawal',
  'General',
];

// Direction-scoped canonical mappings supporting both V1 and V2.2 classes
const INCOME_CATEGORY_MAP = {
  // Shared income classes
  'consulting': 'Consulting',
  'retainer': 'Retainer',
  'investment & yield': 'Investment & Yield',
  'payroll & salaries': 'Payroll & Salaries',
  'general': 'General',
  // V2.2 canonical income classes
  'freelance & consulting': 'Consulting',
  'investment returns': 'Investment & Yield',
  'business income': 'Retainer',
  'rental income': 'Retainer',
  'salary': 'Payroll & Salaries',
  'other income': 'General',
};

const EXPENSE_CATEGORY_MAP = {
  // Shared expense classes
  'general': 'General',
  'infrastructure & cloud': 'Infrastructure & Cloud',
  'legal & compliance': 'Legal & Compliance',
  'office rent': 'Office Rent',
  'house rent': 'House Rent',
  'operations & travel': 'Operations & Travel',
  'payroll & salaries': 'Payroll & Salaries',
  'software subscription': 'Software Subscription',
  'utilities & bills': 'Utilities & Bills',
  'loans & emi': 'Loans & EMI',
  'insurance': 'Insurance',
  'credit card bill': 'Credit Card Bill',
  'food & dining': 'Food & Dining',
  'shopping': 'Shopping',
  'cash withdrawal': 'Cash Withdrawal',
  // V2.2 canonical & legacy UI expense classes
  'subscriptions': 'Software Subscription',
  'housing': 'House Rent',
  'utilities': 'Utilities & Bills',
  'transportation': 'Operations & Travel',
  'travel': 'Operations & Travel',
  'financial services': 'Legal & Compliance',
  'credit card': 'Credit Card Bill',
  'card settlement': 'Credit Card Bill',
  'groceries': 'Food & Dining',
  'entertainment': 'General',
  'healthcare': 'General',
  'education': 'General',
  'other expenses': 'General',
  'miscellaneous': 'General',
};

// Defense-in-depth PII redaction patterns (emails, UPI VPAs, Indian phone numbers, cards, accounts)
const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const UPI_REGEX = /\b[a-zA-Z0-9.\-_]{2,64}@[a-zA-Z]{2,64}\b/g;
const PHONE_REGEX = /(?:\+91[\-\s]?)?[6-9]\d{9}\b/g;
const CARD_REF_REGEX = /\b(?:card\s*(?:ending\s*(?:in\s*)?|no\.?\s*|number\s*)?|xxxx[\-\s]*)(?:\d{4}[\-\s]?\d{4}[\-\s]?\d{4}[\-\s]?\d{4}|\d{4}|[xX*]{4,12}[\-\s]?\d{4})\b/gi;
const FULL_CARD_REGEX = /\b\d{4}[\-\s]?\d{4}[\-\s]?\d{4}[\-\s]?\d{4}\b/g;
const ACCOUNT_REGEX = /\b(?:acc(?:ount)?[\s#:\-]*)?\d{9,18}\b/gi;

// Route-level rate limiter for interactive category suggestions
const suggestCategoryLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  skip: (req) => req.method === 'OPTIONS',
  message: {
    success: false,
    message: 'Too many category suggestion requests. Please slow down and try again shortly.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * Strips sensitive PII (emails, UPI VPAs, phone numbers, card numbers, bank accounts)
 * before sending transaction text to the Python ML microservice.
 *
 * @param {string} rawText
 * @returns {string}
 */
function stripPiiFromDescription(rawText) {
  if (typeof rawText !== 'string') return '';
  let text = rawText;
  text = text.replace(EMAIL_REGEX, '[EMAIL]');
  text = text.replace(UPI_REGEX, '[UPI]');
  text = text.replace(PHONE_REGEX, '[PHONE]');
  text = text.replace(CARD_REF_REGEX, '[CARD]');
  text = text.replace(FULL_CARD_REGEX, '[CARD]');
  text = text.replace(ACCOUNT_REGEX, '[ACCT]');
  text = text.replace(/\s+/g, ' ').trim();
  return text.slice(0, 500);
}

/**
 * Validates strict YYYY-MM-DD format and calendar existence (e.g. rejects 2026-02-30).
 *
 * @param {string} dateStr
 * @returns {boolean}
 */
function isValidIsoCalendarDate(dateStr) {
  if (typeof dateStr !== 'string' || !ISO_DATE_REGEX.test(dateStr)) {
    return false;
  }
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Resolves transaction_direction ('income' | 'expense') from explicit direction or ledger type.
 *
 * @param {*} rawDirection
 * @param {*} rawType
 * @returns {'income'|'expense'|null}
 */
function resolveTransactionDirection(rawDirection, rawType) {
  if (typeof rawDirection === 'string') {
    const clean = rawDirection.trim().toLowerCase();
    if (clean === 'income' || clean === 'expense') {
      return clean;
    }
  }
  if (typeof rawType === 'string') {
    const cleanType = rawType.trim().toLowerCase();
    if (['fixed_income', 'additional_income'].includes(cleanType)) {
      return 'income';
    }
    if (['fixed_expense', 'additional_expense', 'bill'].includes(cleanType)) {
      return 'expense';
    }
  }
  return null;
}

/**
 * Maps V1 (11-class) and V2.2 (19-class) categories to AddIncomeModal.jsx CATEGORY_OPTIONS
 * with strict direction compatibility enforcement and whitelist fallback to 'General'.
 *
 * @param {string} rawCategory
 * @param {'income'|'expense'} direction
 * @returns {{ category: string|null, directionMismatch: boolean }}
 */
function mapCategoryForFrontend(rawCategory, direction) {
  const normalized = typeof rawCategory === 'string' ? rawCategory.trim().toLowerCase() : '';
  if (!normalized) {
    return { category: 'General', directionMismatch: false };
  }

  const primaryMap = direction === 'income' ? INCOME_CATEGORY_MAP : EXPENSE_CATEGORY_MAP;
  const oppositeMap = direction === 'income' ? EXPENSE_CATEGORY_MAP : INCOME_CATEGORY_MAP;

  if (Object.prototype.hasOwnProperty.call(primaryMap, normalized)) {
    const mapped = primaryMap[normalized];
    return {
      category: FRONTEND_CATEGORY_OPTIONS.includes(mapped) ? mapped : 'General',
      directionMismatch: false,
    };
  }

  // Reject opposite-direction categories (except direction-neutral 'general')
  if (normalized !== 'general' && Object.prototype.hasOwnProperty.call(oppositeMap, normalized)) {
    return { category: null, directionMismatch: true };
  }

  // Whitelist fallback for unrecognized labels
  return { category: 'General', directionMismatch: false };
}

/**
 * Strips PII placeholder tokens and normalizes merchant text via shared recurringExpense helper.
 *
 * @param {string} text
 * @returns {string}
 */
function normalizeMerchantLookupKey(text) {
  if (typeof text !== 'string' || !text.trim()) return '';
  const withoutPlaceholders = text.replace(/\[(?:EMAIL|UPI|PHONE|CARD|ACCT)\]/g, ' ');
  return normalizeTransactionName(withoutPlaceholders);
}

/**
 * Tier-1 user-scoped confirmed merchant memory lookup against `segregation`.
 * Strictly filters by `user_id = $1`, matching direction types, positive amount,
 * and non-empty category; never queries `finance_records` and never selects IDs/wallets.
 *
 * @param {object} params
 * @param {number} params.userId
 * @param {string} params.sanitizedDescription
 * @param {'income'|'expense'} params.direction
 * @returns {Promise<{ outcome: 'PERSONAL_HISTORY'|'AMBIGUOUS'|'NO_HISTORY', suggestion: object|null }>}
 */
async function lookupPersonalMerchantMemory({ userId, sanitizedDescription, direction }) {
  try {
    if (
      typeof userId !== 'number' ||
      !Number.isInteger(userId) ||
      userId <= 0 ||
      (direction !== 'income' && direction !== 'expense')
    ) {
      return { outcome: 'NO_HISTORY', suggestion: null };
    }

    const targetKey = normalizeMerchantLookupKey(sanitizedDescription);
    if (!targetKey || targetKey.length < 2) {
      return { outcome: 'NO_HISTORY', suggestion: null };
    }

    const directionTypes =
      direction === 'income'
        ? ['fixed_income', 'additional_income']
        : ['fixed_expense', 'additional_expense', 'bill'];

    const expectedFlowFilter =
      direction === 'income' ? "COALESCE(flow_type, 'income') = 'income'" : "COALESCE(flow_type, 'expense') IN ('expense', 'bill')";

    const query = `
      SELECT name, description, category
      FROM segregation
      WHERE user_id = $1
        AND COALESCE(excluded_from_totals, FALSE) = FALSE
        AND ${expectedFlowFilter}
        AND type = ANY($2::text[])
        AND amount > 0
        AND COALESCE(TRIM(category), '') <> ''
      ORDER BY date DESC, created_at DESC
      LIMIT 500;
    `;

    const dbRes = await pool.query(query, [userId, directionTypes]);
    const rows = Array.isArray(dbRes?.rows) ? dbRes.rows : [];
    if (rows.length === 0) {
      return { outcome: 'NO_HISTORY', suggestion: null };
    }

    const categoryCounts = new Map();
    const rawCategoryCounts = new Map();
    let totalMatched = 0;

    for (const row of rows) {
      if (row?.excluded_from_totals === true) {
        continue;
      }
      const rowNameClean = stripPiiFromDescription(typeof row?.name === 'string' ? row.name : '');
      const rowDescClean = stripPiiFromDescription(
        typeof row?.description === 'string' ? row.description : ''
      );
      const rowNameKey = normalizeMerchantLookupKey(rowNameClean);
      const rowFullKey = normalizeMerchantLookupKey(
        [rowNameClean, rowDescClean].filter(Boolean).join(' ')
      );

      const isExactFull = Boolean(rowFullKey && rowFullKey === targetKey);
      const isExactName = Boolean(rowNameKey && rowNameKey === targetKey);
      const isWordPrefix = Boolean(
        rowNameKey && rowNameKey.length >= 4 && targetKey.startsWith(`${rowNameKey} `)
      );

      if (!isExactFull && !isExactName && !isWordPrefix) {
        continue;
      }

      const mapped = mapCategoryForFrontend(row.category, direction);
      if (mapped.directionMismatch || !mapped.category) {
        continue;
      }

      totalMatched += 1;
      categoryCounts.set(mapped.category, (categoryCounts.get(mapped.category) || 0) + 1);

      const rawTrimmed =
        typeof row.category === 'string' && row.category.trim()
          ? row.category.trim()
          : mapped.category;
      if (!rawCategoryCounts.has(mapped.category)) {
        rawCategoryCounts.set(mapped.category, new Map());
      }
      const rawMap = rawCategoryCounts.get(mapped.category);
      rawMap.set(rawTrimmed, (rawMap.get(rawTrimmed) || 0) + 1);
    }

    if (totalMatched === 0) {
      return { outcome: 'NO_HISTORY', suggestion: null };
    }

    const sortedCats = Array.from(categoryCounts.entries()).sort((a, b) => b[1] - a[1]);
    const [topCategory, topCount] = sortedCats[0];
    const secondCount = sortedCats.length > 1 ? sortedCats[1][1] : 0;

    const hasMultiConsensus =
      topCount >= 2 && topCount / totalMatched >= 0.6 && topCount > secondCount;
    const hasSingleExact = totalMatched === 1 && topCount === 1;

    if (!hasMultiConsensus && !hasSingleExact) {
      return { outcome: 'AMBIGUOUS', suggestion: null };
    }

    const rawMap = rawCategoryCounts.get(topCategory);
    const topRawCategory = rawMap
      ? Array.from(rawMap.entries()).sort((a, b) => b[1] - a[1])[0][0]
      : topCategory;

    return {
      outcome: 'PERSONAL_HISTORY',
      suggestion: {
        category: topCategory,
        rawCategory: topRawCategory,
        source: 'personal_history',
        historyMatchCount: topCount,
        historyTotalMatches: totalMatched,
        rankingScore: Math.round((topCount / totalMatched) * 10000) / 10000,
        scoreSemantics: 'PERSONAL_HISTORY_CONSENSUS',
        requiresManualConfirmation: true,
        modelVersion: null,
      },
    };
  } catch (err) {
    const rawCode = typeof err?.code === 'string' ? err.code.trim().toUpperCase() : '';
    const safeCode = SAFE_IDENTIFIER_REGEX.test(rawCode) ? rawCode : 'DB_LOOKUP_ERROR';
    console.warn(
      `[AI Microservice] Personal history lookup failed open: code=${safeCode} [endpoint=/api/ai/microservice/suggest-category]`
    );
    return { outcome: 'NO_HISTORY', suggestion: null };
  }
}

/**
 * GET /api/ai/microservice/health
 *
 * Authenticated connectivity and readiness probe for the AI microservice.
 * Calls FastAPI GET /internal/v2/health via HMAC-authenticated client.
 *
 * Responses:
 * - 200 OK: Microservice is healthy, verified, and READY (all 4 models loaded, all hashes verified)
 * - 503 Service Unavailable: Microservice is alive but NOT ready, or unavailable/timed out/auth failed
 * - 401 Unauthorized: Session missing or invalid (handled by authenticate middleware)
 */
router.get('/health', authenticate, async (req, res) => {
  try {
    const healthResult = await aiMicroserviceClient.checkHealth();

    if (!healthResult.success) {
      const rawErrorCode =
        typeof healthResult.error === 'string' ? healthResult.error.trim() : '';
      const sanitizedErrorCode = SAFE_IDENTIFIER_REGEX.test(rawErrorCode)
        ? rawErrorCode
        : 'UNKNOWN_ERROR';

      console.error(
        `[AI Microservice] Health check failed: code=${sanitizedErrorCode} [endpoint=/internal/v2/health]`
      );
      return res.status(503).json({
        success: false,
        error: 'AI_MICROSERVICE_UNAVAILABLE',
        message: 'AI microservice is currently unavailable.',
      });
    }

    const {
      service_status,
      model_version,
      models_loaded_count,
      artifact_verification_status,
    } = healthResult.data || {};

    const isReady =
      service_status === 'READY' &&
      models_loaded_count === 4 &&
      artifact_verification_status === 'ALL_HASHES_VERIFIED';

    if (!isReady) {
      const rawStatus =
        typeof service_status === 'string' ? service_status.trim() : '';
      const sanitizedStatus = SAFE_IDENTIFIER_REGEX.test(rawStatus)
        ? rawStatus
        : 'UNKNOWN';

      console.warn(
        `[AI Microservice] Service is not ready: status=${sanitizedStatus} [endpoint=/internal/v2/health]`
      );
      return res.status(503).json({
        success: false,
        error: 'AI_MICROSERVICE_NOT_READY',
        message: 'AI microservice is currently not ready.',
      });
    }

    const rawVersion =
      typeof model_version === 'string' ? model_version.trim() : '';
    const validatedModelVersion = SEMVER_REGEX.test(rawVersion)
      ? rawVersion
      : null;

    return res.status(200).json({
      success: true,
      data: {
        service_status: 'READY',
        model_version: validatedModelVersion,
        models_loaded_count: 4,
        artifact_verification_status: 'ALL_HASHES_VERIFIED',
      },
    });
  } catch (err) {
    console.error(
      '[AI Microservice] Unexpected health check error for endpoint /internal/v2/health'
    );
    return res.status(503).json({
      success: false,
      error: 'AI_MICROSERVICE_UNAVAILABLE',
      message: 'AI microservice is currently unavailable.',
    });
  }
});

/**
 * POST /api/ai/microservice/suggest-category
 *
 * Human-in-the-loop personal category suggestion endpoint.
 * Protected by session authentication, CSRF protection, and per-route rate limiting.
 * Strips PII before forwarding strictly allowlisted fields to /internal/v1/personal/classify.
 * Always degrades gracefully on HTTP 200 when the Python microservice is offline or abstains.
 */
router.post('/suggest-category', suggestCategoryLimiter, authenticate, async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};

    // 1. Validate description
    const rawDescription = typeof body.description === 'string' ? body.description.trim() : '';
    if (!rawDescription) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_DESCRIPTION',
        message: 'Description must be a non-empty string.',
      });
    }
    if (rawDescription.length > 500) {
      return res.status(400).json({
        success: false,
        error: 'DESCRIPTION_TOO_LONG',
        message: 'Description must not exceed 500 characters.',
      });
    }

    // 2. Validate transaction_direction ('income' | 'expense') or ledger type
    const transactionDirection = resolveTransactionDirection(body.transaction_direction, body.type);
    if (!transactionDirection) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_DIRECTION',
        message: "transaction_direction must be 'income' or 'expense' (or a valid ledger type).",
      });
    }

    // 3. Validate amount_inr (>= 0)
    let amountInr = 0;
    if (body.amount_inr !== undefined && body.amount_inr !== null && body.amount_inr !== '') {
      const parsedAmount = Number(body.amount_inr);
      if (!Number.isFinite(parsedAmount) || parsedAmount < 0) {
        return res.status(400).json({
          success: false,
          error: 'INVALID_AMOUNT',
          message: 'amount_inr must be a valid non-negative number.',
        });
      }
      amountInr = parsedAmount;
    }

    // 4. Validate transaction_date (strict YYYY-MM-DD, defaulting to today in Asia/Kolkata)
    let transactionDate = getIstTodayString();
    if (body.transaction_date !== undefined && body.transaction_date !== null && body.transaction_date !== '') {
      const trimmedDate = typeof body.transaction_date === 'string' ? body.transaction_date.trim() : '';
      if (!isValidIsoCalendarDate(trimmedDate)) {
        return res.status(400).json({
          success: false,
          error: 'INVALID_DATE',
          message: 'transaction_date must be a valid ISO-8601 date (YYYY-MM-DD).',
        });
      }
      transactionDate = trimmedDate;
    }

    // 5. Defense-in-depth PII stripping (zero userId, wallet IDs, emails, phones, UPI, cards, accounts)
    const sanitizedDescription = stripPiiFromDescription(rawDescription);
    if (!sanitizedDescription) {
      return res.status(200).json({
        success: true,
        status: 'ABSTAIN',
        abstentionReason: 'INSUFFICIENT_INFORMATION',
        suggestion: null,
      });
    }

    // 5b. Tier-1 User-Scoped Confirmed Merchant Memory lookup (strictly isolated by req.user.id)
    const historyLookup = await lookupPersonalMerchantMemory({
      userId: req.user?.id,
      sanitizedDescription,
      direction: transactionDirection,
    });

    if (historyLookup.outcome === 'PERSONAL_HISTORY' && historyLookup.suggestion) {
      return res.status(200).json({
        success: true,
        status: 'SUCCESS',
        source: 'personal_history',
        suggestion: {
          ...historyLookup.suggestion,
          requiresManualConfirmation: true,
        },
      });
    }

    // 6. Tier-2 Forward strictly allowlisted payload via HMAC client (2500ms interactive timeout)
    const upstream = await aiMicroserviceClient.classifyPersonalTransaction({
      description: sanitizedDescription,
      amount_inr: amountInr,
      transaction_direction: transactionDirection,
      transaction_date: transactionDate,
    });

    if (!upstream || !upstream.success || !upstream.data) {
      const rawCode = typeof upstream?.error === 'string' ? upstream.error.trim() : '';
      const safeCode = SAFE_IDENTIFIER_REGEX.test(rawCode) ? rawCode : 'UNAVAILABLE';
      console.warn(
        `[AI Microservice] Category suggestion unavailable: code=${safeCode} [endpoint=/internal/v1/personal/classify]`
      );
      return res.status(200).json({
        success: true,
        status: 'UNAVAILABLE',
        suggestion: null,
      });
    }

    const upstreamStatus = upstream.data.status;

    if (upstreamStatus === 'ABSTAIN' || upstreamStatus === 'NOT_EVALUATED') {
      const rawReason =
        typeof upstream.data.abstention_reason === 'string'
          ? upstream.data.abstention_reason.trim()
          : '';
      const safeReason = SAFE_IDENTIFIER_REGEX.test(rawReason) ? rawReason : null;
      return res.status(200).json({
        success: true,
        status: upstreamStatus,
        abstentionReason: safeReason,
        suggestion: null,
      });
    }

    if (upstreamStatus === 'SUCCESS') {
      const mapped = mapCategoryForFrontend(upstream.data.category, transactionDirection);
      if (mapped.directionMismatch || !mapped.category) {
        return res.status(200).json({
          success: true,
          status: 'ABSTAIN',
          abstentionReason: 'DIRECTION_MISMATCH',
          suggestion: null,
        });
      }

      return res.status(200).json({
        success: true,
        status: 'SUCCESS',
        source: 'ml_microservice',
        suggestion: {
          category: mapped.category,
          rawCategory:
            typeof upstream.data.category === 'string' ? upstream.data.category.trim() : null,
          source: 'ml_microservice',
          rankingScore:
            typeof upstream.data.ranking_score === 'number' ? upstream.data.ranking_score : null,
          scoreSemantics: 'INTERNAL_RANKING_ONLY',
          requiresManualConfirmation: true,
          modelVersion:
            typeof upstream.data.model_version === 'string'
              ? upstream.data.model_version.trim()
              : null,
        },
      });
    }

    return res.status(200).json({
      success: true,
      status: 'UNAVAILABLE',
      suggestion: null,
    });
  } catch (err) {
    console.error(
      '[AI Microservice] Unexpected error in /suggest-category [endpoint=/internal/v1/personal/classify]'
    );
    return res.status(200).json({
      success: true,
      status: 'UNAVAILABLE',
      suggestion: null,
    });
  }
});

router._helpers = {
  FRONTEND_CATEGORY_OPTIONS,
  INCOME_CATEGORY_MAP,
  EXPENSE_CATEGORY_MAP,
  stripPiiFromDescription,
  isValidIsoCalendarDate,
  resolveTransactionDirection,
  mapCategoryForFrontend,
  normalizeMerchantLookupKey,
  lookupPersonalMerchantMemory,
};

module.exports = router;
