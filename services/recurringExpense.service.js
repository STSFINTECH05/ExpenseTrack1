/**
 * STS FINTECH PRIVATE LIMITED
 * Deterministic Recurring Expense Detection Service (Phase 2 - Step 2.3.1.2 Hardened)
 *
 * Provides conservative, deterministic pattern matching to identify
 * recurring expenses (weekly, monthly, quarterly, yearly) using the primary
 * financial ledger table (`segregation`).
 *
 * Strict Architectural & Safety Principles:
 * 1. Strict Multi-User Isolation: Every query filters by authenticated `user_id`.
 * 2. Primary Ledger: Uses `segregation` exclusively; never combines with `finance_records`.
 * 3. Conservative Matching: Minimum 3 historical occurrences with at least 2 comparable intervals.
 * 4. Amount Tolerance: ±5% relative to the cluster's representative (median) amount.
 * 5. Counterparty / Name Matching: Normalized lowercase alphanumeric tokens.
 * 6. Deduplication & Segregation: Deduplicates historical bill payments and fixed obligations
 *    by genuine obligation. Excludes one-time/unknown schedules from recurring totals.
 * 7. Contractual vs. Flexible Separation: Distinguishes non-discretionary contractual
 *    commitments (subscriptions, utilities, rent, EMI, insurance) from flexible routine
 *    spending (groceries, food delivery, shopping).
 * 8. Recency & Grace Rules: Identifies lapsed/discontinued patterns; does not allow
 *    isolated recent transactions to extend dead patterns or project phantom future dates.
 * 9. Timezone-Safe Calendar Date Math: Uses pure UTC calendar date parsing and arithmetic
 *    to prevent shifts under negative UTC timezones (e.g., America/New_York).
 * 10. Non-Mutation Guarantee: 100% read-only SELECT queries; zero INSERT/UPDATE/DELETE.
 * 11. Privacy: Omits internal numeric user IDs from public response objects.
 */

const pool = require('../db');
const { getIstTodayString } = require('../utils/istDate');

// Default configuration constants
const DEFAULT_AMOUNT_TOLERANCE_PCT = 5.0; // ±5% relative to median
const MIN_OCCURRENCES_REQUIRED = 3;       // Minimum 3 occurrences required
const MIN_INTERVALS_REQUIRED = 2;         // Minimum 2 intervals required
const MAX_LOOKBACK_DAYS = 730;            // 2 years max lookback

// Standard cadence definitions and interval expectations (in days)
const CADENCE_SPECS = {
  weekly: {
    name: 'Weekly',
    minIntervalDays: 5,
    maxIntervalDays: 9,
    targetIntervalDays: 7,
    toleranceDays: 2,
    multiplierToMonthly: 52 / 12, // ~4.3333
    gracePeriodDays: 21,          // 3 weeks grace period
  },
  monthly: {
    name: 'Monthly',
    minIntervalDays: 25,
    maxIntervalDays: 35,
    targetIntervalDays: 30,
    toleranceDays: 5,
    multiplierToMonthly: 1.0,
    gracePeriodDays: 60,          // ~2 months grace period
  },
  quarterly: {
    name: 'Quarterly',
    minIntervalDays: 80,
    maxIntervalDays: 105,
    targetIntervalDays: 91,
    toleranceDays: 12,
    multiplierToMonthly: 1 / 3,   // ~0.3333
    gracePeriodDays: 180,         // ~6 months grace period
  },
  yearly: {
    name: 'Yearly',
    minIntervalDays: 345,
    maxIntervalDays: 385,
    targetIntervalDays: 365,
    toleranceDays: 20,
    multiplierToMonthly: 1 / 12,  // ~0.0833
    gracePeriodDays: 450,         // ~15 months grace period
  },
};

// Contractual / non-discretionary category keywords
const CONTRACTUAL_CATEGORIES = new Set([
  'subscriptions',
  'subscription',
  'ott',
  'streaming',
  'utilities',
  'electricity',
  'water',
  'gas',
  'bills',
  'insurance',
  'housing',
  'rent',
  'mortgage',
  'emi',
  'loan repayment',
  'education',
  'tuition',
  'childcare',
  'taxes',
]);

// Explicit flexible categories that should never be classified as contractual debt
const FLEXIBLE_CATEGORIES = new Set([
  'groceries',
  'grocery',
  'food',
  'food & dining',
  'dining',
  'restaurants',
  'supermarket',
  'delivery',
  'shopping',
  'clothing',
  'personal care',
]);

const CONTRACTUAL_NAME_KEYWORDS = [
  'subscription',
  'sub',
  'bill',
  'rent',
  'insurance',
  'emi',
  'loan',
  'plan',
  'premium',
  'broadband',
  'fiber',
  'wifi',
  'membership',
  'lic',
  'policy',
  'netflix',
  'spotify',
  'hotstar',
  'prime video',
  'youtube',
  'apple services',
  'apple.com',
  'icloud',
  'cloud',
  'bescom',
  'tneb',
  'airtel',
  'jio',
  'vodafone',
  'vi',
];

/**
 * Parses YYYY-MM-DD date-only string into a UTC-anchored Date object.
 * Anchoring to 12:00:00 UTC prevents calendar day shifting in any local timezone.
 *
 * @param {string} dateStr
 * @returns {Date|null}
 */
function parseUTCDate(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') return null;
  const match = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;

  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  const day = parseInt(match[3], 10);

  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const d = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Formats a UTC Date object into ISO YYYY-MM-DD date-only string.
 *
 * @param {Date} d
 * @returns {string}
 */
function formatUTCDate(d) {
  if (!d || Number.isNaN(d.getTime())) return '';
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Shared stable identifier regex components across all 9 supported types:
// 1) meter, 2) policy, 3) account/acct/a/c, 4) consumer (consumer id), 5) connection (connection id),
// 6) sim (sim id / sim card), 7) card, 8) service (service id), 9) ca (ca no / ca number).
// CRITICAL BOUNDARY RULES:
// - Keyword must match as a discrete word token (\b...\b) so "Cardiff", "Cafe", "ServiceNow" are NOT captured.
// - Separator supports compound forms ("No #", "No.", "Number", "ID:", "#") or punctuation ([:#-]).
// - `card` as a sub-label is restricted strictly after `sim` so standalone `Card #4321` remains `card`.
// - Value supports optional +91 prefix on 10-digit SIM/mobile numbers or alphanumeric IDs with at least one digit.
const STABLE_ID_TYPE_PATTERN =
  '(?:meter|policy|account|acct|a\\/c|consumer(?:\\s*id)?|connection(?:\\s*id)?|sim(?:\\s*(?:id|card))?|card|service(?:\\s*id)?|ca(?:\\s*no|\\s*number)?)';
const STABLE_ID_SEP_PATTERN =
  '(?:\\s*[:#-]+\\s*|\\s+(?:(?:no\\.?|number|id)\\s*[:#-]*\\s*|#\\s*)?)';
const STABLE_ID_VAL_PATTERN =
  '((?:\\+91[\\s-]*)?\\d{5}[\\s-]?\\d{5}|[a-z0-9_-]*\\d[a-z0-9_-]*)';
const STABLE_ID_REGEX_SOURCE = `\\b(${STABLE_ID_TYPE_PATTERN})${STABLE_ID_SEP_PATTERN}${STABLE_ID_VAL_PATTERN}\\b`;

/**
 * Canonicalizes a matched stable obligation identifier prefix and raw value.
 * Used identically by normalizeTransactionName and extractObligationKey so grouping never drifts.
 *
 * @param {string} rawPrefix
 * @param {string} rawValue
 * @returns {{ type: string, value: string, token: string }}
 */
function canonicalizeStableIdentifier(rawPrefix, rawValue) {
  const rawP = String(rawPrefix || '').toLowerCase().replace(/[^a-z]/g, '');
  let type = rawP;
  if (rawP === 'acct' || rawP === 'ac' || rawP === 'account') type = 'account';
  else if (rawP.startsWith('consumer')) type = 'consumer';
  else if (rawP.startsWith('connection')) type = 'connection';
  else if (rawP.startsWith('sim')) type = 'sim';
  else if (rawP.startsWith('service')) type = 'service';
  else if (rawP === 'card') type = 'card';
  else if (rawP.startsWith('ca')) type = 'ca';

  let value = String(rawValue || '').toLowerCase().trim();
  if (type === 'sim') {
    value = value.replace(/^\+91[\s-]*/, '');
  }
  value = value.replace(/[\s_-]+/g, '');

  return {
    type,
    value,
    token: `${type}_${value}`,
  };
}

/**
 * Normalizes transaction name/description for conservative candidate matching.
 * Converts to lowercase, strips leading/trailing whitespace, punctuation,
 * transaction IDs, dates, and common noise tokens while preserving valid brand names
 * (e.g. "Autopay Supermarket", "AutoPay", "Subway", "BillDesk", "Emission Testing Center")
 * and stable obligation identifiers across all 9 supported types:
 * meter, policy, account, consumer, connection, sim, card, service, ca numbers.
 *
 * @param {string} rawText
 * @returns {string} Normalized token string
 */
function normalizeTransactionName(rawText) {
  if (!rawText || typeof rawText !== 'string') return '';

  let text = rawText.toLowerCase().trim();

  // 1. Unify variations of "auto pay" / "auto-pay" to "autopay"
  text = text.replace(/\bauto[- ]pay\b/gi, 'autopay');

  // 2. Protect genuine merchant names that contain keywords:
  // - "autopay supermarket" (contains "autopay")
  // - "subway" (contains "sub")
  // - "billdesk" (contains "bill")
  // - "emission" (contains "emi")
  text = text
    .replace(/\bautopay\s+supermarket\b/gi, '__merchant_autopay_supermarket__')
    .replace(/\bsubway\b/gi, '__merchant_subway__')
    .replace(/\bbilldesk\b/gi, '__merchant_billdesk__')
    .replace(/\bemission\b/gi, '__merchant_emission__');

  // If the ENTIRE name is simply "autopay" (user entered "AutoPay" as merchant name), protect it:
  if (text === 'autopay') {
    text = '__merchant_autopay__';
  }

  // 3. Protect stable obligation identifiers using shared canonicalization helper
  const idRegex = new RegExp(STABLE_ID_REGEX_SOURCE, 'gi');
  text = text.replace(idRegex, (_match, prefix, idVal) => {
    const canonical = canonicalizeStableIdentifier(prefix, idVal);
    return `__id_${canonical.token}__`;
  });

  // 4. Strip temporary order/invoice/transaction references with variable numbers:
  // e.g. "Order 101", "Order #102", "Inv 42", "Invoice 8472", "Txn 89123", "Receipt 99", "Ref 8421", "Payment Ref 29384"
  text = text.replace(/\b(order|ord|inv|invoice|receipt|txn|transaction|token|payment\s*ref|ref)\s*[:#-]?\s*[a-z0-9_-]+\b/gi, ' ');

  // 5. Strip standalone hash tokens (e.g. "#98412", "#101")
  text = text.replace(/#\w+/g, ' ');

  // 6. Strip arbitrary long numbers (6+ digits) that are not protected identifiers
  text = text.replace(/\b\d{6,}\b/g, ' ');

  // 7. Strip month / year references (e.g. "Oct 2025", "Jan 2026", "2026")
  text = text.replace(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s*\d{2,4}\b/gi, ' ');
  text = text.replace(/\b20\d{2}\b/g, ' ');

  // 8. Replace punctuation with spaces (hyphens, dots, colons, slashes)
  text = text.replace(/[^a-z0-9_\s]/g, ' ');

  // 9. Strip genuine payment descriptors and non-merchant noise tokens:
  // "auto-debit", "auto debit", "autopay" (when attached to another merchant, e.g. "Netflix Autopay"),
  // "standing order", "e-mandate", "emandate", "nach", "sip", "payment descriptor", "payment", "descriptor",
  // "subscription", "sub", "bill", "emi", "monthly", "quarterly", "annual", "recurring"
  text = text.replace(/\b(payment\s+descriptor|descriptor|payment\s*ref|payment)\b/gi, ' ');
  text = text.replace(/\b(auto\s*debit|standing\s*order|e[- ]?mandate|emandate|nach|sip|autopay)\b/gi, ' ');
  text = text.replace(/\b(subscription|sub|bill|emi|monthly|quarterly|annual|recurring)\b/gi, ' ');

  // 10. Restore protected merchant names
  text = text
    .replace(/__merchant_autopay_supermarket__/g, 'autopay supermarket')
    .replace(/__merchant_autopay__/g, 'autopay')
    .replace(/__merchant_subway__/g, 'subway')
    .replace(/__merchant_billdesk__/g, 'billdesk')
    .replace(/__merchant_emission__/g, 'emission');

  // 11. Restore protected identifiers to clean canonical format "<type> <val>"
  text = text.replace(/__id_([a-z]+)_([a-z0-9_-]+)__/g, (match, type, idVal) => {
    return `${type} ${idVal}`;
  });

  // 12. Normalize whitespace
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Normalizes schedule string to a canonical schedule and monthly multiplier.
 *
 * @param {string} rawSchedule
 * @returns {{ canonicalSchedule: string, multiplierToMonthly: number, isRecurring: boolean, isUnknown: boolean }}
 */
function normalizeSchedule(rawSchedule) {
  if (!rawSchedule || typeof rawSchedule !== 'string') {
    return {
      canonicalSchedule: 'Unknown',
      multiplierToMonthly: 0,
      isRecurring: false,
      isUnknown: true,
    };
  }

  const clean = rawSchedule.trim().toLowerCase();

  if (clean.includes('one-time') || clean.includes('onetime') || clean === 'none' || clean === 'adhoc') {
    return {
      canonicalSchedule: 'One-time',
      multiplierToMonthly: 0,
      isRecurring: false,
      isUnknown: false,
    };
  }

  if (clean.includes('week') && !clean.includes('bi')) {
    return {
      canonicalSchedule: 'Weekly',
      multiplierToMonthly: Math.round((52 / 12) * 10000) / 10000, // ~4.3333
      isRecurring: true,
      isUnknown: false,
    };
  }

  if (clean.includes('bi-week') || clean.includes('biweekly')) {
    return {
      canonicalSchedule: 'Bi-weekly',
      multiplierToMonthly: Math.round((26 / 12) * 10000) / 10000, // ~2.1667
      isRecurring: true,
      isUnknown: false,
    };
  }

  if (clean.includes('month')) {
    return {
      canonicalSchedule: 'Monthly',
      multiplierToMonthly: 1.0,
      isRecurring: true,
      isUnknown: false,
    };
  }

  if (clean.includes('quarter')) {
    return {
      canonicalSchedule: 'Quarterly',
      multiplierToMonthly: Math.round((1 / 3) * 10000) / 10000, // ~0.3333
      isRecurring: true,
      isUnknown: false,
    };
  }

  if (clean.includes('year') || clean.includes('annual')) {
    return {
      canonicalSchedule: 'Yearly',
      multiplierToMonthly: Math.round((1 / 12) * 10000) / 10000, // ~0.0833
      isRecurring: true,
      isUnknown: false,
    };
  }

  // Unknown schedule - must not silently inflate recurring commitments
  return {
    canonicalSchedule: rawSchedule.trim(),
    multiplierToMonthly: 0,
    isRecurring: false,
    isUnknown: true,
  };
}

/**
 * Normalizes description for obligation deduplication by removing ephemeral invoice,
 * month, year, payment method noise while preserving genuine obligation qualifiers.
 *
 * @param {string} desc
 * @returns {string}
 */
function normalizeObligationDescription(desc) {
  if (!desc || typeof desc !== 'string') return '';
  let clean = desc.toLowerCase().trim();
  clean = clean.replace(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s*\d{0,4}\b/gi, '');
  clean = clean.replace(/\b20\d{2}\b/g, '');
  clean = clean.replace(/\b(order|ord|inv|invoice|receipt|txn|transaction|token|payment\s*ref|ref)\s*[:#-]?\s*[a-z0-9_-]+\b/gi, '');
  clean = clean.replace(/\b(payment|bill\s*pay|auto\s*debit|paid\s*via\s*upi|online|monthly|quarterly|annual|recurring)\b/gi, '');
  clean = clean.replace(/[^a-z0-9\s]/g, ' ');
  clean = clean.replace(/\s+/g, ' ').trim();
  return clean;
}

/**
 * Extracts a deterministic obligation identity key for declared bills and fixed expenses.
 * Incorporates normalized name, category, schedule, and stable account/meter/policy/scope identifiers
 * from both name and description to prevent accidental merging of distinct accounts from the same provider.
 *
 * @param {object} item
 * @returns {string} Unique obligation identity key
 */
function extractObligationKey(item) {
  const normName = item.normalizedName || normalizeTransactionName(item.name || '');
  const catKey = (item.category || 'General').toLowerCase().trim();
  const schedKey = item.scheduleInfo?.canonicalSchedule || normalizeSchedule(item.rawSchedule).canonicalSchedule;

  const combined = `${item.name || ''} ${item.description || ''}`;

  // 1. Explicit stable account, meter, policy, consumer, connection, sim, card, service, ca identifiers
  const idMatch = combined.match(new RegExp(STABLE_ID_REGEX_SOURCE, 'i'));
  if (idMatch) {
    const canonical = canonicalizeStableIdentifier(idMatch[1], idMatch[2]);
    return `${normName}:::${catKey}:::${schedKey}:::id_${canonical.token}`;
  }

  // 2. Specific location, unit, flat, or property scope qualifiers
  const scopeMatch = combined.match(/\b(home|office|shop|factory|unit\s*\d+|flat\s*\d+|apt\s*\d+|line\s*\d+)\b/i);
  if (scopeMatch) {
    const token = scopeMatch[1].toLowerCase().replace(/\s+/g, '');
    return `${normName}:::${catKey}:::${schedKey}:::scope_${token}`;
  }

  // 3. Clean distinguishing description if present
  const cleanDesc = normalizeObligationDescription(item.description);
  if (cleanDesc) {
    return `${normName}:::${catKey}:::${schedKey}:::desc_${cleanDesc}`;
  }

  // 4. Default baseline when no distinguishing identifier exists
  return `${normName}:::${catKey}:::${schedKey}:::default`;
}

/**
 * Determines whether a transaction cluster represents an observed subscription
 * (e.g., Netflix, Spotify, broadband, gym) or routine flexible spending (e.g., groceries, dining).
 * Inferred subscriptions are categorized as OBSERVED_SUBSCRIPTION for informational tracking,
 * strictly distinguishing them from user-declared contractual commitments.
 *
 * @param {string} category
 * @param {string} rawName
 * @returns {'OBSERVED_SUBSCRIPTION'|'FLEXIBLE_SPENDING'}
 */
function classifySpendingNature(category, rawName) {
  const normCat = (category || '').trim().toLowerCase();

  // Explicit flexible categories (groceries, dining, delivery, shopping)
  if (FLEXIBLE_CATEGORIES.has(normCat)) {
    return 'FLEXIBLE_SPENDING';
  }

  // Contractual / recurring subscription categories
  if (CONTRACTUAL_CATEGORIES.has(normCat)) {
    return 'OBSERVED_SUBSCRIPTION';
  }

  const normName = (rawName || '').trim().toLowerCase();
  for (const kw of CONTRACTUAL_NAME_KEYWORDS) {
    if (normName.includes(kw)) {
      return 'OBSERVED_SUBSCRIPTION';
    }
  }

  return 'FLEXIBLE_SPENDING';
}

/**
 * Calculates calendar day difference between two Date objects (date2 - date1) in pure UTC.
 *
 * @param {Date} date1
 * @param {Date} date2
 * @returns {number} Days difference (positive if date2 is after date1)
 */
function getDaysDifference(date1, date2) {
  const msPerDay = 1000 * 60 * 60 * 24;
  const utc1 = Date.UTC(date1.getUTCFullYear(), date1.getUTCMonth(), date1.getUTCDate());
  const utc2 = Date.UTC(date2.getUTCFullYear(), date2.getUTCMonth(), date2.getUTCDate());
  return Math.round((utc2 - utc1) / msPerDay);
}

/**
 * Evaluates whether two dates represent weekly recurrence (~7 days).
 *
 * @param {Date} d1 Earlier date
 * @param {Date} d2 Later date
 * @returns {boolean} True if dates appear to be weekly recurrences
 */
function isWeeklyRecurrence(d1, d2) {
  const daysDiff = getDaysDifference(d1, d2);
  return daysDiff >= CADENCE_SPECS.weekly.minIntervalDays && daysDiff <= CADENCE_SPECS.weekly.maxIntervalDays;
}

/**
 * Evaluates whether two dates represent consecutive calendar month recurrence in pure UTC,
 * handling variable month lengths (28, 29, 30, 31) and month-end dates.
 *
 * @param {Date} d1 Earlier date
 * @param {Date} d2 Later date
 * @returns {boolean} True if dates appear to be monthly recurrences
 */
function isMonthlyRecurrence(d1, d2) {
  const daysDiff = getDaysDifference(d1, d2);
  if (daysDiff < CADENCE_SPECS.monthly.minIntervalDays || daysDiff > CADENCE_SPECS.monthly.maxIntervalDays) {
    return false;
  }

  const monthsDiff = (d2.getUTCFullYear() - d1.getUTCFullYear()) * 12 + (d2.getUTCMonth() - d1.getUTCMonth());
  if (monthsDiff !== 1) {
    return false;
  }

  const day1 = d1.getUTCDate();
  const day2 = d2.getUTCDate();

  // Exact calendar day match (e.g., 5th of Jan and 5th of Feb)
  if (Math.abs(day1 - day2) <= 3) {
    return true;
  }

  // Month-end recurrence: check if both are at or near the last day of their respective months
  const lastDay1 = new Date(Date.UTC(d1.getUTCFullYear(), d1.getUTCMonth() + 1, 0, 12)).getUTCDate();
  const lastDay2 = new Date(Date.UTC(d2.getUTCFullYear(), d2.getUTCMonth() + 1, 0, 12)).getUTCDate();

  const isD1NearEnd = day1 >= lastDay1 - 2;
  const isD2NearEnd = day2 >= lastDay2 - 2;

  if (isD1NearEnd && isD2NearEnd) {
    return true;
  }

  return false;
}

/**
 * Evaluates whether two dates represent quarterly recurrence (~3 calendar months) in pure UTC.
 * Rejects off-cycle coincidence transactions that happen to fall inside 80-105 days.
 *
 * @param {Date} d1 Earlier date
 * @param {Date} d2 Later date
 * @returns {boolean} True if dates appear to be quarterly recurrences
 */
function isQuarterlyRecurrence(d1, d2) {
  const daysDiff = getDaysDifference(d1, d2);
  if (daysDiff < CADENCE_SPECS.quarterly.minIntervalDays || daysDiff > CADENCE_SPECS.quarterly.maxIntervalDays) {
    return false;
  }

  const monthsDiff = (d2.getUTCFullYear() - d1.getUTCFullYear()) * 12 + (d2.getUTCMonth() - d1.getUTCMonth());
  if (monthsDiff !== 3) {
    return false;
  }

  const day1 = d1.getUTCDate();
  const day2 = d2.getUTCDate();

  // Day of month alignment within 3 days
  if (Math.abs(day1 - day2) <= 3) {
    return true;
  }

  // Valid quarterly month-end transitions (e.g. Jan 31 -> Apr 30 -> Jul 31 -> Oct 31)
  const lastDay1 = new Date(Date.UTC(d1.getUTCFullYear(), d1.getUTCMonth() + 1, 0, 12)).getUTCDate();
  const lastDay2 = new Date(Date.UTC(d2.getUTCFullYear(), d2.getUTCMonth() + 1, 0, 12)).getUTCDate();

  const isD1NearEnd = day1 >= lastDay1 - 2;
  const isD2NearEnd = day2 >= lastDay2 - 2;

  if (isD1NearEnd && isD2NearEnd) {
    return true;
  }

  return false;
}

/**
 * Evaluates whether two dates represent yearly recurrence (~365 days / 12 months) in pure UTC.
 *
 * @param {Date} d1 Earlier date
 * @param {Date} d2 Later date
 * @returns {boolean} True if dates appear to be yearly recurrences
 */
function isYearlyRecurrence(d1, d2) {
  const daysDiff = getDaysDifference(d1, d2);
  if (daysDiff < CADENCE_SPECS.yearly.minIntervalDays || daysDiff > CADENCE_SPECS.yearly.maxIntervalDays) {
    return false;
  }

  const yearsDiff = d2.getUTCFullYear() - d1.getUTCFullYear();
  if (yearsDiff !== 1) return false;

  const monthDiff = Math.abs(d1.getUTCMonth() - d2.getUTCMonth());
  if (monthDiff > 1 && monthDiff !== 11) return false;

  const day1 = d1.getUTCDate();
  const day2 = d2.getUTCDate();
  if (Math.abs(day1 - day2) <= 4) return true;

  const lastDay1 = new Date(Date.UTC(d1.getUTCFullYear(), d1.getUTCMonth() + 1, 0, 12)).getUTCDate();
  const lastDay2 = new Date(Date.UTC(d2.getUTCFullYear(), d2.getUTCMonth() + 1, 0, 12)).getUTCDate();
  if (day1 >= lastDay1 - 2 && day2 >= lastDay2 - 2) return true;

  return false;
}

/**
 * Calculates mathematical median of an array of numbers.
 *
 * @param {number[]} numbers
 * @returns {number} Median value
 */
function calculateMedian(numbers) {
  if (!numbers || numbers.length === 0) return 0;
  const sorted = [...numbers].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return (sorted[mid - 1] + sorted[mid]) / 2;
  }
  return sorted[mid];
}

/**
 * Calculates projected next expected payment date based on cadence and last payment date
 * using strict UTC calendar math.
 *
 * @param {Date} lastDate UTC-anchored date
 * @param {string} cadenceKey ('weekly', 'monthly', 'quarterly', 'yearly')
 * @returns {string|null} ISO date string (YYYY-MM-DD)
 */
function calculateNextExpectedDate(lastDate, cadenceKey) {
  if (!lastDate || Number.isNaN(lastDate.getTime())) return null;

  const next = new Date(Date.UTC(
    lastDate.getUTCFullYear(),
    lastDate.getUTCMonth(),
    lastDate.getUTCDate(),
    12, 0, 0
  ));

  switch (cadenceKey) {
    case 'weekly':
      next.setUTCDate(next.getUTCDate() + 7);
      break;

    case 'monthly': {
      const origDay = lastDate.getUTCDate();
      const targetMonth = lastDate.getUTCMonth() + 1;
      next.setUTCMonth(targetMonth);
      // Handle month rollover (e.g. Jan 31 -> Mar 2/3 in Feb)
      if (next.getUTCDate() !== origDay) {
        const lastDayOfTarget = new Date(Date.UTC(next.getUTCFullYear(), targetMonth + 1, 0, 12)).getUTCDate();
        next.setUTCFullYear(next.getUTCFullYear(), targetMonth, lastDayOfTarget);
      }
      break;
    }

    case 'quarterly': {
      const origDay = lastDate.getUTCDate();
      const targetMonth = lastDate.getUTCMonth() + 3;
      next.setUTCMonth(targetMonth);
      if (next.getUTCDate() !== origDay) {
        const lastDayOfTarget = new Date(Date.UTC(next.getUTCFullYear(), targetMonth + 1, 0, 12)).getUTCDate();
        next.setUTCFullYear(next.getUTCFullYear(), targetMonth, lastDayOfTarget);
      }
      break;
    }

    case 'yearly': {
      const origDay = lastDate.getUTCDate();
      const targetYear = lastDate.getUTCFullYear() + 1;
      const targetMonth = lastDate.getUTCMonth();
      next.setUTCFullYear(targetYear, targetMonth, origDay);
      // Handle Feb 29 leap-year moving to non-leap year Feb 28
      if (next.getUTCDate() !== origDay) {
        const lastDayOfTarget = new Date(Date.UTC(targetYear, targetMonth + 1, 0, 12)).getUTCDate();
        next.setUTCFullYear(targetYear, targetMonth, lastDayOfTarget);
      }
      break;
    }

    default:
      return null;
  }

  return formatUTCDate(next);
}

/**
 * Evaluates candidate items for a contiguous recurrence sequence.
 * Discards isolated outlier transactions so they cannot extend discontinued subscriptions.
 *
 * @param {Array<{ dateObj: Date, amount: number, id: any, date: string }>} sortedItems
 * @param {Date} referenceNow UTC current date
 * @returns {{
 *   cadenceKey: string,
 *   cadenceName: string,
 *   matchingSequence: Array<any>,
 *   matchedIntervals: number[],
 *   latestMatchingDate: Date,
 *   isLapsed: boolean,
 *   status: 'ACTIVE'|'LAPSED',
 * } | null}
 */
function analyzeContiguousRecurrenceSequence(sortedItems, referenceNow) {
  if (!sortedItems || sortedItems.length < MIN_OCCURRENCES_REQUIRED) return null;

  const cadencesToCheck = [
    { key: 'weekly', matcher: isWeeklyRecurrence },
    { key: 'monthly', matcher: isMonthlyRecurrence },
    { key: 'quarterly', matcher: isQuarterlyRecurrence },
    { key: 'yearly', matcher: isYearlyRecurrence },
  ];

  for (const { key, matcher } of cadencesToCheck) {
    const spec = CADENCE_SPECS[key];

    // Find the longest contiguous chain of matching intervals
    // or the latest contiguous matching chain
    let bestChain = [];
    let currentChain = [sortedItems[0]];
    let currentIntervals = [];
    let bestIntervals = [];

    for (let i = 1; i < sortedItems.length; i++) {
      const prev = sortedItems[i - 1];
      const curr = sortedItems[i];

      if (matcher(prev.dateObj, curr.dateObj)) {
        currentChain.push(curr);
        currentIntervals.push(getDaysDifference(prev.dateObj, curr.dateObj));
      } else {
        if (currentChain.length >= bestChain.length) {
          bestChain = [...currentChain];
          bestIntervals = [...currentIntervals];
        }
        currentChain = [curr];
        currentIntervals = [];
      }
    }

    if (currentChain.length >= bestChain.length) {
      bestChain = [...currentChain];
      bestIntervals = [...currentIntervals];
    }

    // Require at least MIN_OCCURRENCES_REQUIRED (3) and MIN_INTERVALS_REQUIRED (2)
    if (bestChain.length >= MIN_OCCURRENCES_REQUIRED && bestIntervals.length >= MIN_INTERVALS_REQUIRED) {
      const latestMatchingItem = bestChain[bestChain.length - 1];
      const elapsedDaysSinceLastMatch = getDaysDifference(latestMatchingItem.dateObj, referenceNow);

      const isLapsed = elapsedDaysSinceLastMatch > spec.gracePeriodDays;

      return {
        cadenceKey: key,
        cadenceName: spec.name,
        matchingSequence: bestChain,
        matchedIntervals: bestIntervals,
        latestMatchingDate: latestMatchingItem.dateObj,
        lastPaymentDate: latestMatchingItem.date,
        isLapsed,
        status: isLapsed ? 'LAPSED' : 'ACTIVE',
      };
    }
  }

  return null;
}

/**
 * Backward-compatible interval detector for clusters.
 *
 * @param {Array<{ dateObj: Date, amount: number }>} txList
 * @returns {{ cadenceKey: string, matchedIntervals: number[], avgIntervalDays: number } | null}
 */
function detectCadenceFromIntervals(txList, now = new Date()) {
  const refNow = parseUTCDate(getIstTodayString(now));
  const res = analyzeContiguousRecurrenceSequence(txList, refNow);
  if (!res) return null;

  return {
    cadenceKey: res.cadenceKey,
    matchedIntervals: res.matchedIntervals,
    avgIntervalDays: Math.round(res.matchedIntervals.reduce((a, b) => a + b, 0) / res.matchedIntervals.length),
  };
}

/**
 * Detects recurring expenses deterministically from the user's segregation records.
 *
 * @param {number|string} userId Authenticated user ID
 * @param {object} [options]
 * @param {number} [options.lookbackDays=730] Maximum historical lookback in days
 * @param {number} [options.amountTolerancePct=5.0] Maximum amount deviation percentage (±%)
 * @param {string} [options.category] Optional category filter
 * @returns {Promise<object>} Structured recurring expenses detection result
 */
async function detectRecurringExpenses(userId, options = {}) {
  const numericUserId = parseInt(userId, 10);
  if (!numericUserId || Number.isNaN(numericUserId) || numericUserId <= 0) {
    throw new Error('Invalid or unauthenticated user ID provided for recurring expense detection.');
  }

  const lookbackDays = Math.min(
    MAX_LOOKBACK_DAYS,
    Math.max(30, parseInt(options.lookbackDays, 10) || MAX_LOOKBACK_DAYS)
  );
  const tolerancePct = Math.min(
    20.0,
    Math.max(1.0, parseFloat(options.amountTolerancePct) || DEFAULT_AMOUNT_TOLERANCE_PCT)
  );

  const endDateStr = getIstTodayString(options.now);
  const utcNow = parseUTCDate(endDateStr);
  const startDate = new Date(Date.UTC(utcNow.getUTCFullYear(), utcNow.getUTCMonth(), utcNow.getUTCDate() - lookbackDays, 12, 0, 0));
  const startDateStr = formatUTCDate(startDate);

  // 1. Fetch user expenses strictly from `segregation` ledger
  // Excludes incomes, strictly filters by user_id and valid dates
  const query = `
    SELECT
      id,
      name,
      description,
      amount::numeric AS amount,
      date::text AS date,
      time,
      category,
      type,
      schedule,
      associated_wallet
    FROM segregation
    WHERE user_id = $1
      AND COALESCE(excluded_from_totals, FALSE) = FALSE
      AND COALESCE(flow_type, 'expense') IN ('expense', 'bill')
      AND type IN ('additional_expense', 'fixed_expense', 'bill')
      AND amount > 0
      AND date IS NOT NULL
      AND date >= $2 AND date <= $3
    ORDER BY date ASC, id ASC;
  `;

  const { rows } = await pool.query(query, [numericUserId, startDateStr, endDateStr]);

  if (!rows || rows.length === 0) {
    return {
      success: true,
      lookbackDays,
      amountTolerancePct: tolerancePct,
      dateRange: { startDate: startDateStr, endDate: endDateStr },
      summary: {
        totalCommittedMonthlyEquivalent: 0,
        declaredMonthlyCommitments: 0,
        detectedContractualMonthlyEquivalent: 0,
        flexibleRecurringMonthlyEquivalent: 0,
        totalRecurringMonthlyEquivalent: 0,
        activeRecurringCount: 0,
        declaredFixedExpensesCount: 0,
        declaredBillsCount: 0,
        detectedContractualCount: 0,
        flexibleSpendingCount: 0,
        possiblePatternsCount: 0,
        lapsedPatternsCount: 0,
      },
      declaredCommitments: {
        fixedExpenses: [],
        bills: [],
      },
      detectedContractualCommitments: [],
      flexibleRecurringSpending: [],
      newlyDetectedRecurring: [],
      possibleRecurringPatterns: [],
      lapsedRecurringPatterns: [],
      allRecurringExpenses: [],
      recurringExpenses: [],
      limitations: [
        'No expense records found within the requested lookback window.',
        'Recurring detection requires at least 3 historical occurrences with regular cadences.',
      ],
      advisoryDisclaimer:
        'Deterministic pattern screening for informational awareness only. Does not modify financial records, create automated bills, or schedule bank debits.',
    };
  }

  // 2. Separate declared recurring commitments (fixed_expense and bill) vs candidates
  const rawDeclaredFixed = [];
  const rawDeclaredBills = [];
  const candidateExpenseList = [];

  for (const row of rows) {
    const rawAmt = parseFloat(row.amount);
    if (!Number.isFinite(rawAmt) || rawAmt <= 0) continue;

    const parsedDate = parseUTCDate(row.date);
    if (!parsedDate) continue;

    const normName = normalizeTransactionName(row.name || '');
    const scheduleInfo = normalizeSchedule(row.schedule);

    const item = {
      id: row.id,
      name: (row.name || '').trim(),
      normalizedName: normName,
      description: (row.description || '').trim(),
      amount: rawAmt,
      date: formatUTCDate(parsedDate),
      dateObj: parsedDate,
      category: row.category || 'General',
      type: row.type,
      rawSchedule: row.schedule || 'One-time',
      scheduleInfo,
      associatedWallet: row.associated_wallet || 'Primary Wallet',
    };

    if (row.type === 'fixed_expense') {
      rawDeclaredFixed.push(item);
    } else if (row.type === 'bill') {
      rawDeclaredBills.push(item);
    } else {
      candidateExpenseList.push(item);
    }
  }

  // 3. Deduplicate declared obligations (Bills & Fixed Expenses)
  // Prevents multiple historical payment records of the same bill from multiplying monthly commitments,
  // while strictly preserving distinct obligations with differing meter, account, policy, or scope identifiers.
  const deduplicatedBillsMap = new Map();
  for (const b of rawDeclaredBills) {
    const key = extractObligationKey(b);
    const isDefaultKey = key.endsWith(':::default');
    if (!deduplicatedBillsMap.has(key)) {
      deduplicatedBillsMap.set(key, {
        id: b.id,
        name: b.name,
        normalizedName: b.normalizedName,
        description: b.description,
        obligationKey: key,
        category: b.category,
        schedule: b.scheduleInfo.canonicalSchedule,
        originalSchedule: b.rawSchedule,
        type: 'bill',
        isRecurring: b.scheduleInfo.isRecurring,
        isUnknownSchedule: b.scheduleInfo.isUnknown,
        historicalPaymentsCount: 0,
        amounts: [],
        latestDate: b.date,
        latestDateObj: b.dateObj,
        isIdentityAmbiguous: false,
        identityAmbiguityReason: null,
      });
    }
    const obligation = deduplicatedBillsMap.get(key);
    obligation.historicalPaymentsCount++;
    obligation.amounts.push(b.amount);

    // If multiple records were mapped to this same default key without distinguishing identifiers
    if (isDefaultKey && obligation.historicalPaymentsCount > 1) {
      obligation.isIdentityAmbiguous = true;
      obligation.identityAmbiguityReason =
        'Multiple records share the same provider, category, and schedule without distinguishing account/meter identifiers or scope descriptions.';
    }

    if (b.dateObj > obligation.latestDateObj) {
      obligation.latestDateObj = b.dateObj;
      obligation.latestDate = b.date;
      obligation.name = b.name; // Keep most recent name variant
      if (b.description) obligation.description = b.description;
    }
  }

  const formattedDeclaredBills = Array.from(deduplicatedBillsMap.values()).map((obl) => {
    const repAmount = calculateMedian(obl.amounts);
    const scheduleMeta = normalizeSchedule(obl.schedule);
    const monthlyEquivalent = Math.round(repAmount * scheduleMeta.multiplierToMonthly * 100) / 100;

    return {
      id: obl.id,
      name: obl.name,
      description: obl.description || '',
      obligationKey: obl.obligationKey,
      category: obl.category,
      schedule: obl.schedule,
      originalSchedule: obl.originalSchedule,
      type: 'bill',
      representativeAmount: repAmount,
      amount: repAmount,
      monthlyEquivalent,
      historicalPaymentsCount: obl.historicalPaymentsCount,
      latestPaymentDate: obl.latestDate,
      isRecurring: obl.isRecurring,
      isUnknownSchedule: obl.isUnknownSchedule,
      isIdentityAmbiguous: Boolean(obl.isIdentityAmbiguous),
      identityAmbiguityReason: obl.identityAmbiguityReason || null,
    };
  });

  const deduplicatedFixedMap = new Map();
  for (const f of rawDeclaredFixed) {
    const key = extractObligationKey(f);
    const isDefaultKey = key.endsWith(':::default');
    if (!deduplicatedFixedMap.has(key)) {
      deduplicatedFixedMap.set(key, {
        id: f.id,
        name: f.name,
        normalizedName: f.normalizedName,
        description: f.description,
        obligationKey: key,
        category: f.category,
        schedule: f.scheduleInfo.canonicalSchedule,
        originalSchedule: f.rawSchedule,
        type: 'fixed_expense',
        isRecurring: f.scheduleInfo.isRecurring,
        isUnknownSchedule: f.scheduleInfo.isUnknown,
        historicalPaymentsCount: 0,
        amounts: [],
        latestDate: f.date,
        latestDateObj: f.dateObj,
        isIdentityAmbiguous: false,
        identityAmbiguityReason: null,
      });
    }
    const obligation = deduplicatedFixedMap.get(key);
    obligation.historicalPaymentsCount++;
    obligation.amounts.push(f.amount);

    if (isDefaultKey && obligation.historicalPaymentsCount > 1) {
      obligation.isIdentityAmbiguous = true;
      obligation.identityAmbiguityReason =
        'Multiple records share the same provider, category, and schedule without distinguishing account/meter identifiers or scope descriptions.';
    }

    if (f.dateObj > obligation.latestDateObj) {
      obligation.latestDateObj = f.dateObj;
      obligation.latestDate = f.date;
      obligation.name = f.name;
      if (f.description) obligation.description = f.description;
    }
  }

  const formattedDeclaredFixed = Array.from(deduplicatedFixedMap.values()).map((obl) => {
    const repAmount = calculateMedian(obl.amounts);
    const scheduleMeta = normalizeSchedule(obl.schedule);
    const monthlyEquivalent = Math.round(repAmount * scheduleMeta.multiplierToMonthly * 100) / 100;

    return {
      id: obl.id,
      name: obl.name,
      description: obl.description || '',
      obligationKey: obl.obligationKey,
      category: obl.category,
      schedule: obl.schedule,
      originalSchedule: obl.originalSchedule,
      type: 'fixed_expense',
      representativeAmount: repAmount,
      amount: repAmount,
      monthlyEquivalent,
      historicalPaymentsCount: obl.historicalPaymentsCount,
      latestPaymentDate: obl.latestDate,
      isRecurring: obl.isRecurring,
      isUnknownSchedule: obl.isUnknownSchedule,
      isIdentityAmbiguous: Boolean(obl.isIdentityAmbiguous),
      identityAmbiguityReason: obl.identityAmbiguityReason || null,
    };
  });

  // 4. Cluster candidate additional expenses by normalized name & category
  const candidateClusters = new Map();
  for (const item of candidateExpenseList) {
    const matchName = item.normalizedName.length >= 2 ? item.normalizedName : item.name.toLowerCase().trim();
    if (!matchName) continue;

    const clusterKey = `${matchName}:::${item.category.toLowerCase().trim()}`;
    if (!candidateClusters.has(clusterKey)) {
      candidateClusters.set(clusterKey, []);
    }
    candidateClusters.get(clusterKey).push(item);
  }

  const observedSubscriptions = [];
  const detectedContractual = observedSubscriptions; // alias for backward compatibility
  const flexibleSpending = [];
  const possiblePatterns = [];
  const lapsedPatterns = [];

  // 5. Evaluate each cluster for recurrence patterns
  for (const [clusterKey, clusterItems] of candidateClusters.entries()) {
    if (clusterItems.length < MIN_OCCURRENCES_REQUIRED) {
      continue;
    }

    clusterItems.sort((a, b) => a.dateObj - b.dateObj);

    // Group items into amount sub-clusters using ±tolerancePct relative to median
    const allAmounts = clusterItems.map((i) => i.amount);
    const medianAmt = calculateMedian(allAmounts);

    const minAllowedAmt = medianAmt * (1 - tolerancePct / 100);
    const maxAllowedAmt = medianAmt * (1 + tolerancePct / 100);

    const amountCompliantItems = clusterItems.filter(
      (i) => i.amount >= minAllowedAmt && i.amount <= maxAllowedAmt
    );

    // Fallback evaluation for variable amounts (e.g. utility bills with seasonal surge)
    if (amountCompliantItems.length < MIN_OCCURRENCES_REQUIRED) {
      const variableSeq = analyzeContiguousRecurrenceSequence(clusterItems, utcNow);
      if (variableSeq) {
        const rawAmounts = clusterItems.map((i) => i.amount);
        const spec = CADENCE_SPECS[variableSeq.cadenceKey];
        const monthlyEq = Math.round(calculateMedian(rawAmounts) * spec.multiplierToMonthly * 100) / 100;
        const nextDate = variableSeq.isLapsed
          ? null
          : calculateNextExpectedDate(variableSeq.latestMatchingDate, variableSeq.cadenceKey);

        const spendingNature = classifySpendingNature(clusterItems[0].category, clusterItems[0].name);

        const possibleItem = {
          groupName: clusterItems[0].name,
          normalizedIdentifier: clusterKey.split(':::')[0],
          category: clusterItems[0].category,
          cadence: variableSeq.cadenceName.toUpperCase(),
          displayCadence: variableSeq.cadenceName,
          cadenceKey: variableSeq.cadenceKey,
          spendingNature,
          spendingType: spendingNature,
          classification: 'POSSIBLE_RECURRING_VARIABLE_AMOUNT',
          reviewFlag: 'POSSIBLE_RECURRING_VARIABLE_AMOUNT',
          occurrencesFound: variableSeq.matchingSequence.length,
          occurrenceCount: variableSeq.matchingSequence.length,
          observedIntervals: variableSeq.matchedIntervals,
          representativeAmount: calculateMedian(rawAmounts),
          medianAmount: calculateMedian(rawAmounts),
          minAmount: Math.min(...rawAmounts),
          maxAmount: Math.max(...rawAmounts),
          amountVariationPct: Math.round(((Math.max(...rawAmounts) - Math.min(...rawAmounts)) / calculateMedian(rawAmounts)) * 1000) / 10,
          monthlyEquivalent: monthlyEq,
          estimatedMonthlyEquivalent: monthlyEq,
          lastPaymentDate: variableSeq.lastPaymentDate,
          nextExpectedDate: nextDate,
          isLapsed: variableSeq.isLapsed,
          status: variableSeq.status,
          matchingMethod: 'INTERVAL_MATCHED_VARIABLE_AMOUNT',
          detectionExplanation: `Identified ${variableSeq.matchingSequence.length} transactions with consistent ${spec.name.toLowerCase()} timing, but amount varies by > ±${tolerancePct}%.`,
          transactions: variableSeq.matchingSequence.map((t) => ({ id: t.id, date: t.date, amount: t.amount })),
        };

        if (variableSeq.isLapsed) {
          lapsedPatterns.push(possibleItem);
        } else {
          possiblePatterns.push(possibleItem);
        }
      }
      continue;
    }

    // Evaluate contiguous recurrence sequence on amount-compliant items
    const seqResult = analyzeContiguousRecurrenceSequence(amountCompliantItems, utcNow);
    if (!seqResult) {
      continue;
    }

    const compliantAmounts = seqResult.matchingSequence.map((i) => i.amount);
    const groupMedian = calculateMedian(compliantAmounts);
    const spec = CADENCE_SPECS[seqResult.cadenceKey];
    const monthlyEquivalent = Math.round(groupMedian * spec.multiplierToMonthly * 100) / 100;

    const amountSpread = Math.max(...compliantAmounts) - Math.min(...compliantAmounts);
    const actualVariationPct = groupMedian > 0 ? Math.round((amountSpread / groupMedian) * 1000) / 10 : 0;

    const normName = clusterKey.split(':::')[0];
    const alreadyDeclaredInFixed = formattedDeclaredFixed.some(
      (f) => (f.normalizedName === normName || f.name.toLowerCase() === normName) &&
             Math.abs(f.amount - groupMedian) / groupMedian <= 0.15
    );
    const alreadyDeclaredInBills = formattedDeclaredBills.some(
      (b) => (b.normalizedName === normName || b.name.toLowerCase() === normName) &&
             Math.abs(b.amount - groupMedian) / groupMedian <= 0.15
    );

    let classification = 'DETECTED_RECURRING_EXPENSE';
    if (alreadyDeclaredInFixed) {
      classification = 'CONFIRMED_DECLARED_FIXED_EXPENSE';
    } else if (alreadyDeclaredInBills) {
      classification = 'CONFIRMED_DECLARED_BILL';
    }

    const spendingNature = classifySpendingNature(amountCompliantItems[0].category, amountCompliantItems[0].name);
    const nextExpected = seqResult.isLapsed
      ? null
      : calculateNextExpectedDate(seqResult.latestMatchingDate, seqResult.cadenceKey);

    const patternItem = {
      groupName: amountCompliantItems[0].name,
      normalizedIdentifier: normName,
      category: amountCompliantItems[0].category,
      cadence: spec.name.toUpperCase(),
      displayCadence: spec.name,
      cadenceKey: seqResult.cadenceKey,
      spendingNature,
      spendingType: spendingNature,
      classification: seqResult.isLapsed ? 'LAPSED_RECURRING_PATTERN' : classification,
      isNewlyDetected: !alreadyDeclaredInFixed && !alreadyDeclaredInBills,
      occurrencesFound: seqResult.matchingSequence.length,
      occurrenceCount: seqResult.matchingSequence.length,
      observedIntervals: seqResult.matchedIntervals,
      representativeAmount: groupMedian,
      medianAmount: groupMedian,
      minAmount: Math.min(...compliantAmounts),
      maxAmount: Math.max(...compliantAmounts),
      amountVariationPct: actualVariationPct,
      monthlyEquivalent,
      estimatedMonthlyEquivalent: monthlyEquivalent,
      lastPaymentDate: seqResult.lastPaymentDate,
      nextExpectedDate: nextExpected,
      isLapsed: seqResult.isLapsed,
      status: seqResult.status,
      matchingMethod: 'DETERMINISTIC_INTERVAL_AND_TOLERANCE',
      detectionExplanation: seqResult.isLapsed
        ? `Discontinued recurrence: Last observed payment was on ${seqResult.lastPaymentDate} (> ${spec.gracePeriodDays} days ago).`
        : `Observed ${seqResult.matchingSequence.length} transactions at ${spec.name.toLowerCase()} intervals with amount within ±${tolerancePct}% tolerance.`,
      transactions: seqResult.matchingSequence.map((t) => ({ id: t.id, date: t.date, amount: t.amount })),
    };

    if (seqResult.isLapsed) {
      lapsedPatterns.push(patternItem);
    } else if (patternItem.isNewlyDetected) {
      if (spendingNature === 'OBSERVED_SUBSCRIPTION' || spendingNature === 'CONTRACTUAL_COMMITMENT') {
        observedSubscriptions.push(patternItem);
      } else {
        flexibleSpending.push(patternItem);
      }
    }
  }

  // 6. Aggregate monthly-equivalent commitments cleanly without double counting
  // A. Declared commitments (strictly user-declared fixed expenses & bills):
  const monthlyFromFixed = formattedDeclaredFixed.reduce((acc, i) => acc + i.monthlyEquivalent, 0);
  const monthlyFromBills = formattedDeclaredBills.reduce((acc, i) => acc + i.monthlyEquivalent, 0);
  const declaredMonthlyCommitment = Math.round((monthlyFromFixed + monthlyFromBills) * 100) / 100;

  // B. Observed recurring subscriptions (informational inferred subscriptions/utilities):
  const observedSubscriptionsMonthly = observedSubscriptions.reduce((acc, i) => acc + i.monthlyEquivalent, 0);

  // C. Flexible recurring spending (informational routine discretionary observations):
  const flexibleMonthlyEquivalent = flexibleSpending.reduce((acc, i) => acc + i.monthlyEquivalent, 0);

  // Total committed monthly equivalent = Declared commitments ONLY.
  // Inferred subscriptions are NOT added to declared contractual commitment totals.
  const totalCommittedMonthly = declaredMonthlyCommitment;

  // Total observed recurring = Subscriptions + Flexible
  const totalObservedMonthly = Math.round((observedSubscriptionsMonthly + flexibleMonthlyEquivalent) * 100) / 100;

  // Grand total recurring monthly spending = Declared + Observed Subscriptions + Flexible
  const grandTotalRecurringMonthly = Math.round((declaredMonthlyCommitment + observedSubscriptionsMonthly + flexibleMonthlyEquivalent) * 100) / 100;

  // Newly detected recurring = all active detected items (subscriptions + flexible) for backward compatibility
  const activeNewlyDetected = [...observedSubscriptions, ...flexibleSpending];

  return {
    success: true,
    lookbackDays,
    amountTolerancePct: tolerancePct,
    dateRange: { startDate: startDateStr, endDate: endDateStr },
    summary: {
      totalCommittedMonthlyEquivalent: totalCommittedMonthly, // Strictly declared fixed & bill commitments
      declaredMonthlyCommitments: declaredMonthlyCommitment,
      observedSubscriptionsMonthlyEquivalent: Math.round(observedSubscriptionsMonthly * 100) / 100,
      detectedContractualMonthlyEquivalent: Math.round(observedSubscriptionsMonthly * 100) / 100, // backward compat alias
      flexibleRecurringMonthlyEquivalent: Math.round(flexibleMonthlyEquivalent * 100) / 100,
      totalObservedRecurringMonthlyEquivalent: totalObservedMonthly,
      totalRecurringMonthlyEquivalent: grandTotalRecurringMonthly, // Grand total recurring spending
      activeRecurringCount: activeNewlyDetected.length + formattedDeclaredFixed.length + formattedDeclaredBills.length,
      declaredFixedExpensesCount: formattedDeclaredFixed.length,
      declaredBillsCount: formattedDeclaredBills.length,
      observedSubscriptionsCount: observedSubscriptions.length,
      detectedContractualCount: observedSubscriptions.length, // backward compat alias
      flexibleSpendingCount: flexibleSpending.length,
      detectedRecurringCount: activeNewlyDetected.length,
      possiblePatternsCount: possiblePatterns.length,
      lapsedPatternsCount: lapsedPatterns.length,
      ambiguousObligationsCount:
        Array.from(deduplicatedBillsMap.values()).filter((b) => b.isIdentityAmbiguous).length +
        Array.from(deduplicatedFixedMap.values()).filter((f) => f.isIdentityAmbiguous).length,
    },
    declaredCommitments: {
      fixedExpenses: formattedDeclaredFixed,
      bills: formattedDeclaredBills,
    },
    observedRecurringSubscriptions: observedSubscriptions,
    detectedContractualCommitments: observedSubscriptions, // backward compat alias
    flexibleRecurringSpending: flexibleSpending,
    newlyDetectedRecurring: activeNewlyDetected,
    possibleRecurringPatterns: possiblePatterns,
    lapsedRecurringPatterns: lapsedPatterns,
    allRecurringExpenses: [...observedSubscriptions, ...flexibleSpending, ...possiblePatterns, ...lapsedPatterns],
    recurringExpenses: activeNewlyDetected,
    limitations: [
      'Transaction names are normalized as candidate matching signals; counterparty identity cannot be guaranteed without bank merchant codes.',
      `Amount matching requires transactions to remain within ±${tolerancePct}% of the median cluster amount.`,
      'Discretionary payments occurring at arbitrary intervals are excluded from recurring classifications.',
      'Flexible recurring spending (e.g. groceries, dining) is presented as informational spending observations, not fixed contractual debt.',
      'When multiple records share the same provider, category, and schedule without distinguishing meter/account numbers or descriptions, the engine cannot distinguish multiple distinct obligations from repeat payments for a single obligation. Such records are conservatively grouped and flagged as identity-ambiguous.',
    ],
    advisoryDisclaimer:
      'Deterministic pattern screening for informational awareness only. Does not modify financial records, create automated bills, or schedule bank debits.',
  };
}

module.exports = {
  detectRecurringExpenses,
  normalizeTransactionName,
  canonicalizeStableIdentifier,
  normalizeObligationDescription,
  extractObligationKey,
  normalizeSchedule,
  classifySpendingNature,
  detectCadenceFromIntervals,
  analyzeContiguousRecurrenceSequence,
  calculateMedian,
  calculateNextExpectedDate,
  isWeeklyRecurrence,
  isMonthlyRecurrence,
  isQuarterlyRecurrence,
  isYearlyRecurrence,
  parseUTCDate,
  formatUTCDate,
  getDaysDifference,
  CADENCE_SPECS,
  DEFAULT_AMOUNT_TOLERANCE_PCT,
  MIN_OCCURRENCES_REQUIRED,
};
