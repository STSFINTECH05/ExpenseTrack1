/**
 * STS FINTECH PRIVATE LIMITED
 * Personal Deterministic Statistical Outlier Engine (Phase 2 - Step 2.3.2.1)
 *
 * Provides a read-only, deterministic spending variance detection service
 * evaluating personal expense transactions against the authenticated user's
 * verified historical financial ledger (`segregation`).
 *
 * Strict Architectural & Safety Principles:
 * 1. Deterministic Robust Statistics: Employs Median, Interquartile Range (IQR = Q3 - Q1),
 *    and Median Absolute Deviation (MAD). Replaces Gaussian mean/stddev to prevent single-spike distortion.
 * 2. Conservative Eligibility: Requires >= 30 calendar days of user history, >= 20 total
 *    historical expenses, and >= 5 category-specific transactions before establishing a baseline.
 * 3. Zero Self-Inclusion & Look-Ahead: The evaluated transaction is strictly excluded from its
 *    own baseline. Same-day transactions with ambiguous sequence are safely excluded.
 * 4. Materiality Safeguard: Evaluates statistical fences independently, but suppresses alarms
 *    under MIN_MATERIALITY_AMOUNT (₹500.00) with transparent status `SUPPRESSED_BELOW_MATERIALITY`.
 * 5. Recurring Payment Exemption: Cross-references active recurring commitments and bills
 *    (Step 2.3.1), exempting genuine recurring matches while refusing blanket merchant exemptions.
 * 6. High-Value Income Observations: Flags purchases exceeding 40% of average monthly income
 *    strictly when >= 3 complete calendar months of income history are available.
 * 7. Privacy & Isolation: Strictly filters by authenticated `user_id` on PostgreSQL `segregation`.
 *    Never combines with `finance_records`.
 * 8. Zero ML & Zero LLM Invocation: Does not call Model B, Python ML microservice, or Groq/Ollama.
 * 9. Non-Mutation Guarantee: 100% read-only SELECT operations. Zero database changes.
 * 10. Non-Alarmist Advisory Wording: Uses mandatory informational disclaimers. Strictly prohibits
 *     the terms "fraud", "unauthorized", "policy violation", or "financial loss".
 */

const pool = require('../db');
const {
  detectRecurringExpenses,
  normalizeTransactionName,
} = require('./recurringExpense.service');
const {
  getIstTodayString,
} = require('../utils/istDate');

// =============================================================================
// Configuration Constants
// =============================================================================
const MIN_MATERIALITY_AMOUNT = 500.0;           // ₹500.00 materiality threshold
const MAX_LOOKBACK_DAYS = 365;                 // 1-year historical baseline window
const MIN_USER_HISTORY_DAYS = 30;              // Minimum 30 calendar days required for user baseline
const MIN_USER_EXPENSE_COUNT = 20;             // Minimum 20 historical expenses across all categories
const MIN_CATEGORY_EXPENSE_COUNT = 5;          // Minimum 5 category transactions for quartile math
const IQR_MULTIPLIER = 2.5;                    // Upper fence = Q3 + 2.5 * IQR
const MODIFIED_Z_SCORE_THRESHOLD = 3.5;        // Modified Z-score threshold when IQR == 0 & MAD > 0
const MODIFIED_Z_CONSTANT = 0.6745;            // Standard normal scale factor for MAD
const HIGH_INCOME_RATIO_THRESHOLD = 0.40;      // 40% of average monthly income triggers observation
const MIN_INCOME_MONTHS_REQUIRED = 3;          // Minimum 3 complete calendar months for income baseline

const DISCLAIMER_TEXT =
  'Statistical variance indicator based on personal transaction history. This is an informational spending observation, not a determination of fraud or unauthorized activity.';

const ELIGIBLE_EXPENSE_TYPES = ['additional_expense', 'fixed_expense', 'bill'];
const ELIGIBLE_INCOME_TYPES = ['additional_income', 'fixed_income'];

// =============================================================================
// Timezone-Safe UTC Calendar Date Utilities
// =============================================================================

/**
 * Parses an ISO date string or Date object into a UTC midnight Date.
 * Ensures local timezone offsets do not shift dates.
 *
 * @param {string|Date} dateInput
 * @returns {Date|null}
 */
function parseUTCDate(dateInput) {
  if (!dateInput) return null;
  if (dateInput instanceof Date) {
    if (Number.isNaN(dateInput.getTime())) return null;
    return new Date(Date.UTC(dateInput.getFullYear(), dateInput.getMonth(), dateInput.getDate(), 12, 0, 0));
  }
  if (typeof dateInput !== 'string') return null;

  const match = dateInput.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;

  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  const day = parseInt(match[3], 10);

  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const d = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Formats a Date object into an ISO YYYY-MM-DD date-only string in UTC.
 *
 * @param {Date|string} d
 * @returns {string}
 */
function formatUTCDate(d) {
  if (!d) return '';
  const parsed = parseUTCDate(d);
  if (!parsed || Number.isNaN(parsed.getTime())) return '';
  const y = parsed.getUTCFullYear();
  const m = String(parsed.getUTCMonth() + 1).padStart(2, '0');
  const day = String(parsed.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Adds or subtracts days to a YYYY-MM-DD date string using pure UTC math.
 *
 * @param {string} dateStr
 * @param {number} days
 * @returns {string}
 */
function addDays(dateStr, days) {
  const d = parseUTCDate(dateStr);
  if (!d) return dateStr;
  d.setUTCDate(d.getUTCDate() + days);
  return formatUTCDate(d);
}

/**
 * Calculates absolute calendar days difference between two YYYY-MM-DD dates.
 *
 * @param {string|Date} d1
 * @param {string|Date} d2
 * @returns {number}
 */
function getDaysDifference(d1, d2) {
  const date1 = parseUTCDate(d1);
  const date2 = parseUTCDate(d2);
  if (!date1 || !date2) return 0;
  return Math.abs(Math.round((date2.getTime() - date1.getTime()) / (1000 * 60 * 60 * 24)));
}

// =============================================================================
// Robust Statistical Calculation Helpers
// =============================================================================

/**
 * Calculates the statistical median (Q2) of an array of numeric values.
 *
 * @param {number[]} values
 * @returns {number|null}
 */
function calculateMedian(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const clean = values
    .map(Number)
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);
  if (clean.length === 0) return null;

  const n = clean.length;
  const mid = Math.floor(n / 2);
  if (n % 2 === 1) {
    return Math.round(clean[mid] * 100) / 100;
  }
  return Math.round(((clean[mid - 1] + clean[mid]) / 2) * 100) / 100;
}

/**
 * Calculates quartiles (Q1, Q2/Median, Q3) using standard Type 7 linear interpolation
 * (the standard default in NumPy, R, and Excel).
 *
 * Formula for quantile at percentile p in [0, 1]:
 * index k = (n - 1) * p
 * i = floor(k), d = k - i
 * Q(p) = values[i] + d * (values[i + 1] - values[i])
 *
 * @param {number[]} values
 * @returns {{ q1: number, q2: number, q3: number }|null}
 */
function calculateQuartiles(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const clean = values
    .map(Number)
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);
  if (clean.length === 0) return null;

  const n = clean.length;
  if (n === 1) {
    const val = Math.round(clean[0] * 100) / 100;
    return { q1: val, q2: val, q3: val };
  }

  function getPercentile(p) {
    const k = (n - 1) * p;
    const i = Math.floor(k);
    const d = k - i;
    if (i >= n - 1) return clean[n - 1];
    return clean[i] + d * (clean[i + 1] - clean[i]);
  }

  const q1 = Math.round(getPercentile(0.25) * 100) / 100;
  const q2 = Math.round(getPercentile(0.50) * 100) / 100;
  const q3 = Math.round(getPercentile(0.75) * 100) / 100;

  return { q1, q2, q3 };
}

/**
 * Calculates the Interquartile Range (IQR = Q3 - Q1).
 *
 * @param {number[]} values
 * @returns {number|null}
 */
function calculateIQR(values) {
  const quartiles = calculateQuartiles(values);
  if (!quartiles) return null;
  return Math.max(0, Math.round((quartiles.q3 - quartiles.q1) * 100) / 100);
}

/**
 * Calculates the Median Absolute Deviation (MAD).
 * MAD = median(|x_i - median(x)|)
 *
 * @param {number[]} values
 * @returns {number|null}
 */
function calculateMAD(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const median = calculateMedian(values);
  if (median === null) return null;

  const clean = values.map(Number).filter((v) => Number.isFinite(v));
  const absDeviations = clean.map((v) => Math.abs(v - median));
  return calculateMedian(absDeviations);
}

/**
 * Evaluates a target expense amount against an array of historical amounts.
 * Implements:
 * 1. Primary: IQR Upper Fence (Q3 + 2.5 * IQR)
 * 2. Secondary: Modified Z-score (threshold 3.5) when IQR == 0 and MAD > 0
 * 3. Zero-variance: Returns NOT_EVALUATED_ZERO_VARIANCE when IQR == 0 and MAD == 0
 * 4. Materiality: Identifies statistical outliers below ₹500 as SUPPRESSED_BELOW_MATERIALITY
 *
 * @param {number[]} values - Historical baseline amounts
 * @param {number} targetAmount - Target transaction amount to evaluate
 * @returns {object} Evaluation results and statistical metrics
 */
function evaluateCategoryBaseline(values, targetAmount) {
  const clean = (values || []).map(Number).filter((v) => Number.isFinite(v) && v > 0);
  const target = parseFloat(targetAmount);

  if (clean.length === 0 || !Number.isFinite(target) || target <= 0) {
    return {
      status: 'NOT_EVALUATED_INVALID_INPUT',
      evaluationMethod: 'NONE',
      historicalObservationsCount: clean.length,
      median: null,
      q1: null,
      q3: null,
      iqr: null,
      mad: null,
      upperThreshold: null,
      materialityThreshold: MIN_MATERIALITY_AMOUNT,
      isAboveUpperThreshold: false,
      isMaterial: false,
      explanation: 'Invalid input values or target amount.',
    };
  }

  const median = calculateMedian(clean);
  const quartiles = calculateQuartiles(clean);
  const iqr = calculateIQR(clean);
  const mad = calculateMAD(clean);

  const q1 = quartiles.q1;
  const q3 = quartiles.q3;

  let evaluationMethod = 'NONE';
  let upperThreshold = null;
  let status = 'WITHIN_BASELINE';
  let explanation = '';

  if (iqr > 0) {
    // Primary robust method: Upper Outlier Fence = Q3 + 2.5 * IQR
    evaluationMethod = 'IQR_UPPER_FENCE';
    upperThreshold = Math.round((q3 + IQR_MULTIPLIER * iqr) * 100) / 100;
  } else if (mad > 0) {
    // Secondary method: Modified Z-score with threshold 3.5
    // M_i = (0.6745 * (target - median)) / mad > 3.5
    // => target > median + (3.5 / 0.6745) * mad
    evaluationMethod = 'MODIFIED_Z_SCORE';
    upperThreshold = Math.round((median + (MODIFIED_Z_SCORE_THRESHOLD / MODIFIED_Z_CONSTANT) * mad) * 100) / 100;
  } else {
    // Both IQR == 0 and MAD == 0 (all historical transactions have identical amounts)
    evaluationMethod = 'ZERO_VARIANCE';
    upperThreshold = null;
    status = 'NOT_EVALUATED_ZERO_VARIANCE';
    explanation = `All ${clean.length} historical transactions in this category have identical amounts (₹${median}). Statistical variance cannot be reliably evaluated without natural variation.`;
    return {
      status,
      evaluationMethod,
      historicalObservationsCount: clean.length,
      median,
      q1,
      q3,
      iqr: 0,
      mad: 0,
      upperThreshold: null,
      materialityThreshold: MIN_MATERIALITY_AMOUNT,
      isAboveUpperThreshold: false,
      isMaterial: target >= MIN_MATERIALITY_AMOUNT,
      explanation,
    };
  }

  const isAboveUpperThreshold = target > upperThreshold;
  const isMaterial = target >= MIN_MATERIALITY_AMOUNT;

  if (isAboveUpperThreshold) {
    if (isMaterial) {
      status = 'STATISTICAL_VARIANCE';
      explanation = `Transaction of ₹${target} exceeds the upper statistical threshold of ₹${upperThreshold} (median: ₹${median}, IQR: ₹${iqr}, Q3: ₹${q3}). Review recommended.`;
    } else {
      status = 'SUPPRESSED_BELOW_MATERIALITY';
      explanation = `Transaction of ₹${target} exceeded the statistical threshold (₹${upperThreshold}), but is suppressed from anomaly alerting because it is below the ₹${MIN_MATERIALITY_AMOUNT.toFixed(2)} materiality threshold.`;
    }
  } else {
    status = 'WITHIN_BASELINE';
    explanation = `Transaction of ₹${target} is within the expected baseline (upper threshold: ₹${upperThreshold}, median: ₹${median}).`;
  }

  return {
    status,
    evaluationMethod,
    historicalObservationsCount: clean.length,
    median,
    q1,
    q3,
    iqr,
    mad,
    upperThreshold,
    materialityThreshold: MIN_MATERIALITY_AMOUNT,
    isAboveUpperThreshold,
    isMaterial,
    explanation,
  };
}

// =============================================================================
// Recurring Payment Exemption Matching
// =============================================================================

/**
 * Cross-references target transaction with user's detected and declared recurring commitments.
 * Exempts transactions that genuinely match an established, active recurring payment.
 * Refuses blanket exemptions for merchants or flexible spending that exceeds pattern amounts.
 *
 * @param {number} userId
 * @param {object} tx - Target transaction object
 * @returns {Promise<{ isRecurringExempt: boolean, exemptionReason: string|null, matchedCommitment: object|null }>}
 */
async function checkRecurringExemption(userId, tx) {
  try {
    const recurringData = await detectRecurringExpenses(userId);
    if (!recurringData || !recurringData.success) {
      return { isRecurringExempt: false, exemptionReason: null, matchedCommitment: null };
    }

    const normTxName = normalizeTransactionName(tx.name || '');
    const normCategory = (tx.category || '').toLowerCase().trim();
    const txAmount = parseFloat(tx.amount);

    if (!normTxName || !Number.isFinite(txAmount) || txAmount <= 0) {
      return { isRecurringExempt: false, exemptionReason: null, matchedCommitment: null };
    }

    // 1. Declared commitments and observed subscriptions (contractual patterns)
    const contractualCandidates = [
      ...(recurringData.declaredCommitments?.fixedExpenses || []),
      ...(recurringData.declaredCommitments?.bills || []),
      ...(recurringData.observedRecurringSubscriptions || []),
    ];

    for (const pattern of contractualCandidates) {
      // Never exempt lapsed patterns
      if (pattern.status === 'LAPSED' || pattern.isLapsed) continue;

      const patternNorm =
        pattern.normalizedIdentifier ||
        pattern.normalizedName ||
        normalizeTransactionName(pattern.groupName || pattern.name || '');
      const patternCat = (pattern.category || '').toLowerCase().trim();
      const patternAmt = parseFloat(pattern.representativeAmount || pattern.amount);

      if (!Number.isFinite(patternAmt) || patternAmt <= 0) continue;

      // Merchant counterparty matching
      const nameMatches =
        patternNorm &&
        (patternNorm === normTxName ||
         normTxName.includes(patternNorm) ||
         patternNorm.includes(normTxName));

      // Category matching
      const catMatches = !patternCat || patternCat === normCategory;

      if (nameMatches && catMatches) {
        // Tolerances: ±5% for observed subscriptions, ±10% for declared bills/fixed expenses
        const tolerancePct = pattern.spendingNature === 'OBSERVED_SUBSCRIPTION' ? 0.05 : 0.10;
        const diffPct = Math.abs(txAmount - patternAmt) / patternAmt;

        if (diffPct <= tolerancePct) {
          const groupName = pattern.groupName || pattern.name || 'Recurring Obligation';
          const cadence = pattern.displayCadence || pattern.cadence || 'Monthly';
          return {
            isRecurringExempt: true,
            exemptionReason: `Matches confirmed active recurring obligation "${groupName}" (${cadence}) with representative amount ₹${patternAmt} (actual: ₹${txAmount}, deviation: ${(diffPct * 100).toFixed(1)}%).`,
            matchedCommitment: {
              groupName,
              cadence,
              representativeAmount: patternAmt,
              spendingNature: pattern.spendingNature || 'CONTRACTUAL_COMMITMENT',
            },
          };
        }
      }
    }

    // 2. Flexible recurring spending (groceries, dining): DO NOT universally exempt!
    // Strictly require counterparty match AND amount within ±5% of cluster median
    const flexibleCandidates = recurringData.flexibleRecurringSpending || [];
    for (const pattern of flexibleCandidates) {
      if (pattern.status === 'LAPSED' || pattern.isLapsed) continue;

      const patternNorm =
        pattern.normalizedIdentifier ||
        pattern.normalizedName ||
        normalizeTransactionName(pattern.groupName || pattern.name || '');
      const patternCat = (pattern.category || '').toLowerCase().trim();
      const patternAmt = parseFloat(pattern.representativeAmount || pattern.medianAmount);

      if (!Number.isFinite(patternAmt) || patternAmt <= 0) continue;

      const nameMatches = patternNorm && (patternNorm === normTxName || normTxName.includes(patternNorm));
      const catMatches = !patternCat || patternCat === normCategory;

      if (nameMatches && catMatches) {
        const diffPct = Math.abs(txAmount - patternAmt) / patternAmt;
        if (diffPct <= 0.05) {
          return {
            isRecurringExempt: true,
            exemptionReason: `Matches routine flexible spending pattern "${pattern.groupName}" (${pattern.displayCadence}) of ₹${patternAmt} within ±5% tolerance.`,
            matchedCommitment: {
              groupName: pattern.groupName,
              cadence: pattern.displayCadence,
              representativeAmount: patternAmt,
              spendingNature: pattern.spendingNature,
            },
          };
        }
      }
    }

    return { isRecurringExempt: false, exemptionReason: null, matchedCommitment: null };
  } catch (err) {
    console.warn('[Personal Anomaly] Non-fatal error evaluating recurring exemption:', err.message);
    return { isRecurringExempt: false, exemptionReason: null, matchedCommitment: null };
  }
}

// =============================================================================
// Income Baseline & High-Value Ratio Evaluation
// =============================================================================

/**
 * Calculates average monthly income and evaluates if target amount exceeds 40% of income.
 * Strictly requires >= 3 complete calendar months of income history.
 *
 * @param {number} userId
 * @param {number} targetAmount
 * @param {string} targetDate - Target transaction date (YYYY-MM-DD)
 * @returns {Promise<object>} Income observation metadata
 */
async function evaluateIncomeObservation(userId, targetAmount, targetDate) {
  try {
    const incomeQuery = `
      SELECT
        TO_CHAR(date, 'YYYY-MM') AS month_key,
        SUM(amount)::numeric AS monthly_income
      FROM segregation
      WHERE user_id = $1
        AND COALESCE(excluded_from_totals, FALSE) = FALSE
        AND COALESCE(flow_type, 'income') = 'income'
        AND type IN ('additional_income', 'fixed_income')
        AND amount > 0
        AND date < $2
      GROUP BY TO_CHAR(date, 'YYYY-MM')
      HAVING SUM(amount) > 0
      ORDER BY month_key ASC;
    `;
    const res = await pool.query(incomeQuery, [userId, targetDate]);
    const months = res.rows || [];

    if (months.length < MIN_INCOME_MONTHS_REQUIRED) {
      return {
        incomeBaselineAvailable: false,
        monthsRecorded: months.length,
        averageMonthlyIncome: null,
        incomeRatio: null,
        exceedsIncomeThreshold: false,
        incomeComparisonReason: `INSUFFICIENT_INCOME_HISTORY (Found ${months.length} complete months, minimum ${MIN_INCOME_MONTHS_REQUIRED} required).`,
        observationNote: null,
      };
    }

    const monthlySums = months.map((m) => parseFloat(m.monthly_income));
    const totalIncome = monthlySums.reduce((acc, val) => acc + val, 0);
    const avgMonthlyIncome = Math.round((totalIncome / monthlySums.length) * 100) / 100;

    if (avgMonthlyIncome <= 0) {
      return {
        incomeBaselineAvailable: false,
        monthsRecorded: months.length,
        averageMonthlyIncome: null,
        incomeRatio: null,
        exceedsIncomeThreshold: false,
        incomeComparisonReason: 'ZERO_AVERAGE_INCOME',
        observationNote: null,
      };
    }

    const ratio = Math.round((targetAmount / avgMonthlyIncome) * 1000) / 1000;
    const exceeds = ratio > HIGH_INCOME_RATIO_THRESHOLD;

    return {
      incomeBaselineAvailable: true,
      monthsRecorded: months.length,
      averageMonthlyIncome: avgMonthlyIncome,
      incomeRatio: ratio,
      exceedsIncomeThreshold: exceeds,
      incomeComparisonReason: null,
      observationNote: exceeds
        ? `High-value observation: Transaction of ₹${targetAmount} represents ${(ratio * 100).toFixed(1)}% of your average monthly income (₹${avgMonthlyIncome}), exceeding the 40% informational observation threshold.`
        : null,
    };
  } catch (err) {
    console.warn('[Personal Anomaly] Non-fatal error evaluating income observation:', err.message);
    return {
      incomeBaselineAvailable: false,
      monthsRecorded: 0,
      averageMonthlyIncome: null,
      incomeRatio: null,
      exceedsIncomeThreshold: false,
      incomeComparisonReason: 'INCOME_EVALUATION_ERROR',
      observationNote: null,
    };
  }
}

// =============================================================================
// Core Transaction Evaluation Service
// =============================================================================

/**
 * Evaluates an expense transaction against the authenticated user's prior spending history.
 *
 * @param {number} userId - Authenticated user identifier
 * @param {number|object} transactionOrId - Transaction ID (integer) or transaction object
 * @returns {Promise<object>} Structured deterministic screening report
 */
async function evaluateTransactionAgainstHistory(userId, transactionOrId) {
  if (!userId || typeof userId !== 'number') {
    throw new Error('Personal Anomaly Service: Valid numeric userId is required.');
  }

  let tx = null;

  // 1. Fetch or resolve the target transaction
  if (typeof transactionOrId === 'number' || (typeof transactionOrId === 'string' && /^\d+$/.test(transactionOrId))) {
    const txId = parseInt(transactionOrId, 10);
    const txQuery = `
      SELECT id, name, description, amount, category, date, time, type, flow_type, flow_nature, excluded_from_totals, associated_wallet, user_id, created_at
      FROM segregation
      WHERE id = $1 AND user_id = $2;
    `;
    const res = await pool.query(txQuery, [txId, userId]);
    if (res.rows.length === 0) {
      return {
        success: false,
        screeningType: 'DETERMINISTIC_STATISTICAL_VARIANCE',
        status: 'TRANSACTION_NOT_FOUND',
        explanation: `Transaction with ID ${txId} was not found for the authenticated user.`,
        disclaimer: DISCLAIMER_TEXT,
      };
    }
    tx = res.rows[0];
  } else if (typeof transactionOrId === 'object' && transactionOrId !== null) {
    tx = transactionOrId;
  } else {
    throw new Error('Personal Anomaly Service: transactionOrId must be a numeric ID or transaction object.');
  }

  // 2. Validate transaction eligibility (neutral flows are never screened as expense anomalies)
  const targetType = (tx.type || '').trim();
  const targetFlowType = (tx.flow_type || '').trim();
  const isNeutralFlow =
    Boolean(tx.excluded_from_totals) ||
    ['self_transfer', 'refund', 'investment', 'cc_bill_payment'].includes(targetType) ||
    (targetFlowType && !['expense', 'bill'].includes(targetFlowType));

  if (isNeutralFlow || !ELIGIBLE_EXPENSE_TYPES.includes(targetType)) {
    return {
      success: false,
      screeningType: 'DETERMINISTIC_STATISTICAL_VARIANCE',
      status: 'INVALID_TRANSACTION_TYPE',
      transactionReference: {
        id: tx.id || null,
        name: tx.name,
        type: targetType,
        flowType: targetFlowType || null,
        amount: tx.amount,
      },
      explanation: `Transaction type '${targetType}' is not an expense. Only 'additional_expense', 'fixed_expense', and 'bill' are screened for spending variance.`,
      disclaimer: DISCLAIMER_TEXT,
    };
  }

  const targetAmount = parseFloat(tx.amount);
  if (!Number.isFinite(targetAmount) || targetAmount <= 0) {
    return {
      success: false,
      screeningType: 'DETERMINISTIC_STATISTICAL_VARIANCE',
      status: 'INVALID_AMOUNT',
      transactionReference: {
        id: tx.id || null,
        name: tx.name,
        amount: tx.amount,
      },
      explanation: `Transaction amount '${tx.amount}' is invalid. Amount must be a positive, finite number.`,
      disclaimer: DISCLAIMER_TEXT,
    };
  }

  const targetDateStr = formatUTCDate(tx.date);
  if (!targetDateStr) {
    return {
      success: false,
      screeningType: 'DETERMINISTIC_STATISTICAL_VARIANCE',
      status: 'INVALID_DATE',
      explanation: `Transaction date '${tx.date}' is invalid. Expected valid calendar date (YYYY-MM-DD).`,
      disclaimer: DISCLAIMER_TEXT,
    };
  }

  const targetTimeStr = (tx.time || '').trim() || null;
  const targetCategory = (tx.category || 'General').trim();
  const normCategory = targetCategory.toLowerCase();

  // 3. Query historical expense transactions preceding the target transaction
  // Historical Window: up to MAX_LOOKBACK_DAYS (365 days) prior to target date
  // Sequence rules:
  // - Strictly excludes the target transaction (id != tx.id)
  // - Includes records with date < targetDate
  // - For same-day records: only included if BOTH records have valid time AND prior record's time < targetTime
  //   (Same-day records with equal or null time are safely excluded to prevent look-ahead order ambiguity)
  const windowStartStr = addDays(targetDateStr, -MAX_LOOKBACK_DAYS);

  const historyQuery = `
    SELECT id, name, description, amount, category, date, time, type
    FROM segregation
    WHERE user_id = $1
      AND COALESCE(excluded_from_totals, FALSE) = FALSE
      AND COALESCE(flow_type, 'expense') IN ('expense', 'bill')
      AND type IN ('additional_expense', 'fixed_expense', 'bill')
      AND amount > 0
      AND date >= $2
      AND (
        date < $3
        OR (
          date = $3
          AND ($4::integer IS NULL OR id != $4)
          AND time IS NOT NULL
          AND $5::text IS NOT NULL
          AND time < $5
        )
      )
    ORDER BY date ASC, time ASC, id ASC;
  `;

  const historyRes = await pool.query(historyQuery, [
    userId,
    windowStartStr,
    targetDateStr,
    tx.id || null,
    targetTimeStr,
  ]);

  const allPriorExpenses = historyRes.rows || [];
  const totalUserExpensesCount = allPriorExpenses.length;

  // Calculate calendar span of user history
  let userHistoryCalendarDays = 0;
  if (totalUserExpensesCount > 0) {
    const earliestDateStr = formatUTCDate(allPriorExpenses[0].date);
    userHistoryCalendarDays = getDaysDifference(earliestDateStr, targetDateStr);
  }

  // 4. Evaluate recurring commitment exemption
  const recurringExemption = await checkRecurringExemption(userId, tx);

  // 5. Check User-Level Eligibility (>= 30 days & >= 20 expenses)
  if (userHistoryCalendarDays < MIN_USER_HISTORY_DAYS || totalUserExpensesCount < MIN_USER_EXPENSE_COUNT) {
    return {
      success: true,
      screeningType: 'DETERMINISTIC_STATISTICAL_VARIANCE',
      status: recurringExemption.isRecurringExempt ? 'RECURRING_PAYMENT_EXEMPT' : 'INSUFFICIENT_USER_HISTORY',
      transactionReference: {
        id: tx.id || null,
        name: tx.name,
        date: targetDateStr,
        amount: targetAmount,
        category: targetCategory,
        type: targetType,
      },
      historicalSummary: {
        totalUserExpensesCount,
        userHistoryCalendarDays,
        categoryObservationsCount: 0,
        baselineWindowDays: MAX_LOOKBACK_DAYS,
        baselineWindowStart: windowStartStr,
        baselineWindowEnd: targetDateStr,
        median: null,
        q1: null,
        q3: null,
        iqr: null,
        mad: null,
        evaluationMethod: 'NONE',
      },
      thresholds: {
        upperThreshold: null,
        materialityThreshold: MIN_MATERIALITY_AMOUNT,
        isAboveUpperThreshold: false,
        isMaterial: targetAmount >= MIN_MATERIALITY_AMOUNT,
      },
      recurringExemption,
      incomeObservation: {
        incomeBaselineAvailable: false,
        averageMonthlyIncome: null,
        incomeRatio: null,
        exceedsIncomeThreshold: false,
        incomeComparisonReason: 'USER_HISTORY_INSUFFICIENT',
        observationNote: null,
      },
      explanation: recurringExemption.isRecurringExempt
        ? `Transaction of ₹${targetAmount} is confirmed as an active recurring payment (${recurringExemption.exemptionReason}).`
        : `User spending history is insufficient to establish a reliable baseline. Requires at least ${MIN_USER_HISTORY_DAYS} calendar days (current: ${userHistoryCalendarDays} days) and at least ${MIN_USER_EXPENSE_COUNT} previous expenses (current: ${totalUserExpensesCount}).`,
      disclaimer: DISCLAIMER_TEXT,
      limitations: [
        'Deterministic robust statistical screening based on personal spending history.',
        'Requires minimum 30 days and 20 historical expenses before establishing statistical baseline.',
      ],
    };
  }

  // 6. Filter for Category-Specific Prior Transactions
  const categoryExpenses = allPriorExpenses.filter(
    (r) => (r.category || 'General').toLowerCase().trim() === normCategory
  );
  const categoryObservationsCount = categoryExpenses.length;

  // 7. Check Category-Level Eligibility
  if (categoryObservationsCount === 0) {
    return {
      success: true,
      screeningType: 'DETERMINISTIC_STATISTICAL_VARIANCE',
      status: recurringExemption.isRecurringExempt ? 'RECURRING_PAYMENT_EXEMPT' : 'INFORMATIONAL_FIRST_OCCURRENCE',
      transactionReference: {
        id: tx.id || null,
        name: tx.name,
        date: targetDateStr,
        amount: targetAmount,
        category: targetCategory,
        type: targetType,
      },
      historicalSummary: {
        totalUserExpensesCount,
        userHistoryCalendarDays,
        categoryObservationsCount: 0,
        baselineWindowDays: MAX_LOOKBACK_DAYS,
        baselineWindowStart: windowStartStr,
        baselineWindowEnd: targetDateStr,
        median: null,
        q1: null,
        q3: null,
        iqr: null,
        mad: null,
        evaluationMethod: 'NONE',
      },
      thresholds: {
        upperThreshold: null,
        materialityThreshold: MIN_MATERIALITY_AMOUNT,
        isAboveUpperThreshold: false,
        isMaterial: targetAmount >= MIN_MATERIALITY_AMOUNT,
      },
      recurringExemption,
      incomeObservation: await evaluateIncomeObservation(userId, targetAmount, targetDateStr),
      explanation: recurringExemption.isRecurringExempt
        ? `Transaction of ₹${targetAmount} is confirmed as an active recurring payment (${recurringExemption.exemptionReason}).`
        : `This is the first recorded transaction in category '${targetCategory}'. No historical category baseline exists yet.`,
      disclaimer: DISCLAIMER_TEXT,
      limitations: [
        'First occurrences in a category are classified as informational observations, not statistical anomalies.',
      ],
    };
  }

  if (categoryObservationsCount < MIN_CATEGORY_EXPENSE_COUNT) {
    return {
      success: true,
      screeningType: 'DETERMINISTIC_STATISTICAL_VARIANCE',
      status: recurringExemption.isRecurringExempt ? 'RECURRING_PAYMENT_EXEMPT' : 'INSUFFICIENT_CATEGORY_DATA',
      transactionReference: {
        id: tx.id || null,
        name: tx.name,
        date: targetDateStr,
        amount: targetAmount,
        category: targetCategory,
        type: targetType,
      },
      historicalSummary: {
        totalUserExpensesCount,
        userHistoryCalendarDays,
        categoryObservationsCount,
        baselineWindowDays: MAX_LOOKBACK_DAYS,
        baselineWindowStart: windowStartStr,
        baselineWindowEnd: targetDateStr,
        median: calculateMedian(categoryExpenses.map((r) => parseFloat(r.amount))),
        q1: null,
        q3: null,
        iqr: null,
        mad: null,
        evaluationMethod: 'NONE',
      },
      thresholds: {
        upperThreshold: null,
        materialityThreshold: MIN_MATERIALITY_AMOUNT,
        isAboveUpperThreshold: false,
        isMaterial: targetAmount >= MIN_MATERIALITY_AMOUNT,
      },
      recurringExemption,
      incomeObservation: await evaluateIncomeObservation(userId, targetAmount, targetDateStr),
      explanation: recurringExemption.isRecurringExempt
        ? `Transaction of ₹${targetAmount} is confirmed as an active recurring payment (${recurringExemption.exemptionReason}).`
        : `Category '${targetCategory}' has only ${categoryObservationsCount} historical transactions. A minimum of ${MIN_CATEGORY_EXPENSE_COUNT} historical records in this category is required for robust quartile evaluation.`,
      disclaimer: DISCLAIMER_TEXT,
      limitations: [
        'Categories with fewer than 5 historical transactions abstain from quartile-based outlier screening.',
      ],
    };
  }

  // 8. Calculate Robust Category Baseline Statistics
  const categoryAmounts = categoryExpenses.map((r) => parseFloat(r.amount));
  const baselineStats = evaluateCategoryBaseline(categoryAmounts, targetAmount);

  let finalStatus = baselineStats.status;
  let finalExplanation = baselineStats.explanation;

  if (recurringExemption.isRecurringExempt) {
    finalStatus = 'RECURRING_PAYMENT_EXEMPT';
    finalExplanation = `Transaction of ₹${targetAmount} is confirmed as an active recurring payment (${recurringExemption.exemptionReason}) and is exempted from spending variance alerts.`;
  }

  // 9. High-Value Income Ratio Observation
  const incomeObservation = await evaluateIncomeObservation(userId, targetAmount, targetDateStr);

  return {
    success: true,
    screeningType: 'DETERMINISTIC_STATISTICAL_VARIANCE',
    status: finalStatus,
    transactionReference: {
      id: tx.id || null,
      name: tx.name,
      date: targetDateStr,
      amount: targetAmount,
      category: targetCategory,
      type: targetType,
    },
    historicalSummary: {
      totalUserExpensesCount,
      userHistoryCalendarDays,
      categoryObservationsCount,
      baselineWindowDays: MAX_LOOKBACK_DAYS,
      baselineWindowStart: windowStartStr,
      baselineWindowEnd: targetDateStr,
      median: baselineStats.median,
      q1: baselineStats.q1,
      q3: baselineStats.q3,
      iqr: baselineStats.iqr,
      mad: baselineStats.mad,
      evaluationMethod: baselineStats.evaluationMethod,
    },
    thresholds: {
      upperThreshold: baselineStats.upperThreshold,
      materialityThreshold: MIN_MATERIALITY_AMOUNT,
      isAboveUpperThreshold: baselineStats.isAboveUpperThreshold,
      isMaterial: baselineStats.isMaterial,
    },
    recurringExemption,
    incomeObservation,
    explanation: finalExplanation,
    disclaimer: DISCLAIMER_TEXT,
    limitations: [
      'Deterministic robust statistical screening based on personal spending history.',
      'Screens for unusually high expenditure only; low spending is not treated as variance.',
      'Excludes same-day transactions from the baseline when transaction order cannot be reliably determined.',
      'Materiality threshold of ₹500 suppresses minor spending variances below operational significance.',
      'Confirmed recurring contractual commitments and bills are exempted from anomaly alerting.',
    ],
  };
}

/**
 * Screens recent expense transactions for an authenticated user over a recent time window.
 *
 * @param {number} userId - Authenticated user identifier
 * @param {object} options - Filtering options (limit, lookbackDays)
 * @returns {Promise<object>} Summary and array of transaction evaluations
 */
async function getRecentSpendingVariance(userId, options = {}) {
  if (!userId || typeof userId !== 'number') {
    throw new Error('Personal Anomaly Service: Valid numeric userId is required.');
  }

  const limit = Math.min(Math.max(1, parseInt(options.limit, 10) || 10), 50);
  const lookbackDays = Math.min(Math.max(1, parseInt(options.lookbackDays, 10) || 30), 365);

  const endDateStr = getIstTodayString(options.now);
  const startDateStr = addDays(endDateStr, -lookbackDays);

  const query = `
    SELECT id, name, description, amount, category, date, time, type, associated_wallet
    FROM segregation
    WHERE user_id = $1
      AND COALESCE(excluded_from_totals, FALSE) = FALSE
      AND COALESCE(flow_type, 'expense') IN ('expense', 'bill')
      AND type IN ('additional_expense', 'fixed_expense', 'bill')
      AND amount > 0
      AND date >= $2 AND date <= $3
    ORDER BY date DESC, time DESC NULLS LAST, id DESC
    LIMIT $4;
  `;

  const res = await pool.query(query, [userId, startDateStr, endDateStr, limit]);
  const rows = res.rows || [];

  const evaluations = [];
  for (const row of rows) {
    const evaluation = await evaluateTransactionAgainstHistory(userId, row.id);
    evaluations.push(evaluation);
  }

  const statisticalVariancesCount = evaluations.filter((e) => e.status === 'STATISTICAL_VARIANCE').length;
  const withinBaselineCount = evaluations.filter((e) => e.status === 'WITHIN_BASELINE').length;
  const suppressedCount = evaluations.filter((e) => e.status === 'SUPPRESSED_BELOW_MATERIALITY').length;
  const recurringExemptCount = evaluations.filter((e) => e.status === 'RECURRING_PAYMENT_EXEMPT').length;
  const otherCount = evaluations.length - statisticalVariancesCount - withinBaselineCount - suppressedCount - recurringExemptCount;

  return {
    success: true,
    screeningType: 'DETERMINISTIC_STATISTICAL_VARIANCE',
    screenedTransactionsCount: evaluations.length,
    dateRange: { startDate: startDateStr, endDate: endDateStr },
    summary: {
      statisticalVariancesCount,
      withinBaselineCount,
      suppressedCount,
      recurringExemptCount,
      otherObservationsCount: otherCount,
    },
    evaluations,
    disclaimer: DISCLAIMER_TEXT,
  };
}

module.exports = {
  evaluateTransactionAgainstHistory,
  getRecentSpendingVariance,
  calculateMedian,
  calculateQuartiles,
  calculateIQR,
  calculateMAD,
  evaluateCategoryBaseline,
  checkRecurringExemption,
  evaluateIncomeObservation,
  parseUTCDate,
  formatUTCDate,
  addDays,
  getDaysDifference,
  MIN_MATERIALITY_AMOUNT,
  MAX_LOOKBACK_DAYS,
  MIN_USER_HISTORY_DAYS,
  MIN_USER_EXPENSE_COUNT,
  MIN_CATEGORY_EXPENSE_COUNT,
  IQR_MULTIPLIER,
  MODIFIED_Z_SCORE_THRESHOLD,
  HIGH_INCOME_RATIO_THRESHOLD,
  DISCLAIMER_TEXT,
};
