/**
 * STS FINTECH PRIVATE LIMITED
 * Phase 4A Deterministic Statement Classification & Review Service
 *
 * Strict Phase 4A Boundaries:
 * - 100% deterministic local rules, thresholds & dictionaries (ZERO LLM/embedding/external calls).
 * - ZERO writes to `segregation` (all results stay on `extracted_rows` & `recurring_series`).
 * - Repeatable classification: NEVER overwrites `is_user_edited = TRUE` rows or
 *   `recurring_series` confirmed/rejected by the user.
 * - Never logs raw descriptions, merchant names, phone numbers, or account secrets.
 */

const pool = require('../db');
const {
  CANONICAL_CATEGORIES,
  CLASSIFICATION_THRESHOLDS,
  EXCLUSION_PATTERNS,
  SPECIAL_FLOW_PATTERNS,
  EXPENSE_KIND_PATTERNS,
  MERCHANT_DICTIONARY,
} = require('../config/classificationConfig');
const {
  detectChannel,
  extractBankReference,
  extractAndNormalizeCounterparty,
  buildCounterpartyMatchKey,
  formatCounterpartyTitleCase,
} = require('./descriptionNormalizer.service');
const { paiseToDecimalString } = require('./statementAccuracyGate.service');
const { formatCalendarDate } = require('../utils/istDate');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ZERO_UUID = '00000000-0000-0000-0000-000000000000';
const NEUTRAL_TYPES = new Set(['self_transfer', 'refund', 'investment', 'cc_bill_payment']);
const VALID_SUGGESTED_TYPES = new Set([
  'fixed_income',
  'additional_income',
  'fixed_expense',
  'additional_expense',
  'bill',
  'self_transfer',
  'refund',
  'investment',
  'cc_bill_payment',
]);

class StatementClassificationError extends Error {
  constructor(code, message, status = 400, details = undefined) {
    super(message);
    this.name = 'StatementClassificationError';
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

function assertUuid(id, label = 'ID') {
  if (!id || typeof id !== 'string' || !UUID_REGEX.test(id.trim())) {
    throw new StatementClassificationError('INVALID_ID', `Invalid ${label}.`, 400);
  }
  return id.trim();
}

function deriveFlowTupleFromType(suggestedType) {
  if (NEUTRAL_TYPES.has(suggestedType)) {
    return {
      suggestedType,
      suggestedFlowType: suggestedType,
      suggestedFlowNature: 'neutral',
    };
  }
  if (suggestedType === 'fixed_income') {
    return {
      suggestedType: 'fixed_income',
      suggestedFlowType: 'income',
      suggestedFlowNature: 'fixed',
    };
  }
  if (suggestedType === 'additional_income') {
    return {
      suggestedType: 'additional_income',
      suggestedFlowType: 'income',
      suggestedFlowNature: 'additional',
    };
  }
  if (suggestedType === 'fixed_expense') {
    return {
      suggestedType: 'fixed_expense',
      suggestedFlowType: 'expense',
      suggestedFlowNature: 'fixed',
    };
  }
  if (suggestedType === 'bill') {
    return {
      suggestedType: 'bill',
      suggestedFlowType: 'bill',
      suggestedFlowNature: 'fixed',
    };
  }
  return {
    suggestedType: 'additional_expense',
    suggestedFlowType: 'expense',
    suggestedFlowNature: 'additional',
  };
}

function resolveFlowTuple({ suggestedType, flowType, flowNature, direction }) {
  if (suggestedType && VALID_SUGGESTED_TYPES.has(suggestedType)) {
    return deriveFlowTupleFromType(suggestedType);
  }
  const ft = String(flowType || '').toLowerCase();
  const fn = String(flowNature || '').toLowerCase();

  if (NEUTRAL_TYPES.has(ft)) {
    return deriveFlowTupleFromType(ft);
  }
  if (ft === 'bill') {
    return deriveFlowTupleFromType('bill');
  }
  if (ft === 'income') {
    return deriveFlowTupleFromType(fn === 'fixed' ? 'fixed_income' : 'additional_income');
  }
  if (ft === 'expense') {
    return deriveFlowTupleFromType(fn === 'fixed' ? 'fixed_expense' : 'additional_expense');
  }
  return deriveFlowTupleFromType(direction === 'credit' ? 'additional_income' : 'additional_expense');
}

function formatPgDate(val) {
  return formatCalendarDate(val);
}

function parseIsoUtcMs(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y, m - 1, d, 12, 0, 0);
}

function calendarDayDiff(isoA, isoB) {
  return Math.round(Math.abs(parseIsoUtcMs(isoA) - parseIsoUtcMs(isoB)) / (24 * 60 * 60 * 1000));
}

function signedDayDiff(laterIso, earlierIso) {
  return Math.round((parseIsoUtcMs(laterIso) - parseIsoUtcMs(earlierIso)) / (24 * 60 * 60 * 1000));
}

function getDaysInMonth(year, month1to12) {
  return new Date(Date.UTC(year, month1to12, 0)).getUTCDate();
}

function circularDayOfMonthDiff(isoDate, expectedDay) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const clampedExpected = Math.min(expectedDay, getDaysInMonth(y, m));
  const sameMonthDiff = Math.abs(d - clampedExpected);

  // Also check adjacent month end/start boundary (e.g. expected 1st paid on 30th/31st prev month, or expected 31st paid on 1st/2nd next month)
  const prevMonthDays = m === 1 ? getDaysInMonth(y - 1, 12) : getDaysInMonth(y, m - 1);
  const prevDiff = Math.abs(d + prevMonthDays - expectedDay);
  const nextDiff = Math.abs(d - getDaysInMonth(y, m) - expectedDay);

  return Math.min(sameMonthDiff, prevDiff, nextDiff);
}

function expectedDayHitsWeekend(year, month1to12, expectedDay) {
  const clamped = Math.min(expectedDay, getDaysInMonth(year, month1to12));
  const dow = new Date(Date.UTC(year, month1to12 - 1, clamped)).getUTCDay();
  return dow === 0 || dow === 6;
}

function medianBigInt(values) {
  if (!values || values.length === 0) return 0n;
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2n;
}

function medianNumber(values) {
  if (!values || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function ratioDiffBigInt(val, target) {
  if (target <= 0n) return 1;
  const diff = val >= target ? val - target : target - val;
  return Number(diff * 10000n / target) / 10000;
}

function detectStepChange(sortedItems, { minBefore, minAfter, minDeltaRatio, withinRatio }) {
  if (sortedItems.length < minBefore + minAfter) return null;

  let best = null;

  for (let k = minBefore; k <= sortedItems.length - minAfter; k++) {
    const beforeItems = sortedItems.slice(0, k);
    const afterItems = sortedItems.slice(k);
    const beforeMonths = new Set(beforeItems.map((x) => x.statementMonth).filter(Boolean));
    const afterMonths = new Set(afterItems.map((x) => x.statementMonth).filter(Boolean));
    if (beforeMonths.size < minBefore || afterMonths.size < minAfter) continue;

    const beforeAmts = beforeItems.map((x) => x.amountPaise);
    const afterAmts = afterItems.map((x) => x.amountPaise);
    const m1 = medianBigInt(beforeAmts);
    const m2 = medianBigInt(afterAmts);
    if (m1 <= 0n || m2 <= 0n) continue;

    const deltaRatio = ratioDiffBigInt(m2, m1);
    if (deltaRatio < minDeltaRatio) continue;

    const beforeOk = beforeAmts.every((a) => ratioDiffBigInt(a, m1) <= withinRatio);
    const afterOk = afterAmts.every((a) => ratioDiffBigInt(a, m2) <= withinRatio);
    if (!beforeOk || !afterOk) continue;

    let totalError = 0;
    for (const a of beforeAmts) totalError += ratioDiffBigInt(a, m1);
    for (const a of afterAmts) totalError += ratioDiffBigInt(a, m2);

    if (
      !best ||
      totalError < best.totalError - 1e-6 ||
      (Math.abs(totalError - best.totalError) <= 1e-6 && deltaRatio > best.deltaRatio)
    ) {
      const signedPct = Number(((m2 - m1) * 1000n) / m1) / 10;
      best = {
        totalError,
        deltaRatio,
        splitIndex: k,
        previousAmountPaise: m1,
        newAmountPaise: m2,
        previousAmount: paiseToDecimalString(m1),
        newAmount: paiseToDecimalString(m2),
        effectiveMonth: sortedItems[k].statementMonth,
        effectiveDate: sortedItems[k].txnDate,
        changePct: signedPct,
      };
    }
  }

  if (!best) return null;
  const { totalError: _te, deltaRatio: _dr, ...result } = best;
  return result;
}

function compileSafeRegex(pattern) {
  try {
    if (!pattern || pattern.length > 160) return null;
    // Reject obvious nested quantifiers to prevent ReDoS
    if (/(\+|\*|\{[^}]+\})\s*\)?\s*(\+|\*|\{)/.test(pattern)) return null;
    return new RegExp(pattern, 'i');
  } catch {
    return null;
  }
}

function matchUserCategoryRule(row, categoryRules) {
  if (!categoryRules || categoryRules.length === 0) return null;
  const norm = String(row.normalizedCounterparty || '').toLowerCase();
  const clean = String(row.cleanMerchant || '').toLowerCase();
  const raw = String(row.rawDescription || '').replace(/@[A-Za-z0-9.]+/g, '').toLowerCase();
  const cpKey = String(row.counterpartyKey || buildCounterpartyMatchKey(row.normalizedCounterparty || '')).toUpperCase();
  const vpaHandle = row.vpaHandle ? String(row.vpaHandle).toLowerCase() : '';

  for (const rule of categoryRules) {
    if (!rule.is_active) continue;
    if (rule.direction !== 'both' && row.direction && rule.direction !== row.direction) {
      continue;
    }
    const pv = String(rule.pattern_value || '').trim();
    if (!pv) continue;
    const pvLower = pv.toLowerCase();
    const pvUpper = pv.toUpperCase();

    let matched = false;
    if (rule.pattern_type === 'counterparty_key') {
      matched = cpKey === pvUpper;
    } else if (rule.pattern_type === 'vpa_handle') {
      matched = Boolean(vpaHandle) && vpaHandle === pvLower;
    } else if (rule.pattern_type === 'exact_merchant') {
      matched =
        norm === pvLower ||
        clean === pvLower ||
        cpKey === buildCounterpartyMatchKey(pvLower) ||
        buildCounterpartyMatchKey(norm) === buildCounterpartyMatchKey(pvLower);
    } else if (rule.pattern_type === 'token_contains') {
      matched = norm.includes(pvLower) || clean.includes(pvLower) || raw.includes(pvLower);
    } else if (rule.pattern_type === 'regex_safe') {
      const re = compileSafeRegex(pv);
      if (re) {
        matched = re.test(norm) || re.test(clean) || re.test(raw);
      }
    }

    if (matched) {
      return rule;
    }
  }
  return null;
}

function matchAccountInText(rawText, bankAccounts, ownBankAccountId) {
  const text = String(rawText || '');
  const upper = text.toUpperCase();

  for (const acct of bankAccounts) {
    if (ownBankAccountId && acct.id === ownBankAccountId) continue;
    const last4 = acct.account_last4 ? String(acct.account_last4).trim() : '';
    const bankNameUpper = String(acct.bank_name || '').trim().toUpperCase();
    const bankFirstWord = bankNameUpper.split(/\s+/)[0] || '';

    if (last4 && /^\d{4}$/.test(last4)) {
      const last4Regex = new RegExp(`(?:X+|\\*+|A\\/C|ACCT|AC|ACCOUNT|NO\\.?|\\b)${last4}\\b`, 'i');
      if (last4Regex.test(text)) {
        return {
          account: acct,
          reason: `Matched user's own account (${acct.bank_name} •••• ${last4})`,
        };
      }
    }

    if (
      bankFirstWord.length >= 3 &&
      upper.includes(bankFirstWord) &&
      SPECIAL_FLOW_PATTERNS.selfTransferKeywordRegex.test(text)
    ) {
      return {
        account: acct,
        reason: `Matched self-transfer to own ${acct.bank_name} account`,
      };
    }
  }

  if (SPECIAL_FLOW_PATTERNS.selfTransferKeywordRegex.test(text)) {
    return {
      account: null,
      reason: 'Self-transfer keyword detected (own account transfer)',
    };
  }
  return null;
}

function isFriendRepaymentCredit(row) {
  const raw = String(row.rawDescription || '');
  if (EXCLUSION_PATTERNS.friendRepaymentRegex.test(raw)) {
    return true;
  }
  // P2P UPI handle without any salary/corporate/business/retainer markers
  if (
    row.detectedChannel === 'UPI' &&
    EXCLUSION_PATTERNS.personalUpiHandleRegex.test(raw) &&
    !EXCLUSION_PATTERNS.businessOrSalaryMarkerRegex.test(raw) &&
    !SPECIAL_FLOW_PATTERNS.refundRegex.test(raw)
  ) {
    return true;
  }
  return false;
}

function stripVpaDomainsFromText(text) {
  return String(text || '').replace(/@[A-Za-z0-9.]+/g, '');
}

function matchMerchantDictionaryAndRegex(row) {
  const rawNoDomain = stripVpaDomainsFromText(row.rawDescription);
  const combined = `${row.normalizedCounterparty || ''} | ${row.cleanMerchant || ''} | ${rawNoDomain}`;
  const vpaLocal = row.vpaLocal ? String(row.vpaLocal).toLowerCase() : '';

  for (const entry of MERCHANT_DICTIONARY) {
    if (entry.direction !== 'both' && row.direction && entry.direction !== row.direction) {
      continue;
    }
    const nameMatched = entry.pattern.test(combined);
    const vpaLocalMatched = Boolean(vpaLocal && entry.vpaLocalRegex && entry.vpaLocalRegex.test(vpaLocal));
    if (nameMatched || vpaLocalMatched) {
      return {
        category: entry.category,
        source: entry.source || (entry.category !== 'General' ? 'merchant_dictionary' : 'regex_rule'),
        confidence:
          entry.category !== 'General'
            ? CLASSIFICATION_THRESHOLDS.confidence.merchantDictionary
            : CLASSIFICATION_THRESHOLDS.confidence.regexRule,
      };
    }
  }
  return null;
}

function inferExpenseCategory(row) {
  const dict = matchMerchantDictionaryAndRegex(row);
  if (dict) return dict.category;
  const combined = `${row.normalizedCounterparty || ''} ${stripVpaDomainsFromText(row.rawDescription)}`;
  if (EXPENSE_KIND_PATTERNS.officeRentRegex.test(combined)) return 'Office Rent';
  if (EXPENSE_KIND_PATTERNS.houseRentRegex.test(combined)) return 'House Rent';
  if (EXPENSE_KIND_PATTERNS.utilityBillRegex.test(combined)) return 'Utilities & Bills';
  if (EXPENSE_KIND_PATTERNS.subscriptionRegex.test(combined)) return 'Software Subscription';
  if (EXPENSE_KIND_PATTERNS.emiRegex.test(combined)) return 'Loans & EMI';
  if (EXPENSE_KIND_PATTERNS.insuranceRegex.test(combined)) return 'Insurance';
  return 'General';
}

const CC_ISSUER_PATTERNS = [
  { key: 'HDFC', label: 'HDFC', regex: /\bHDFC\b/i },
  { key: 'SBI', label: 'SBI', regex: /\bSBI\b/i },
  { key: 'ICICI', label: 'ICICI', regex: /\bICICI\b/i },
  { key: 'AXIS', label: 'Axis', regex: /\bAXIS\b/i },
  { key: 'KOTAK', label: 'Kotak', regex: /\bKOTAK\b/i },
  { key: 'AMEX', label: 'Amex', regex: /\b(?:AMEX|AMERICAN\s*EXPRESS)\b/i },
  { key: 'RBL', label: 'RBL', regex: /\bRBL\b/i },
  { key: 'INDUSIND', label: 'IndusInd', regex: /\bINDUSIND\b/i },
  { key: 'IDFC', label: 'IDFC', regex: /\bIDFC\b/i },
  { key: 'YES', label: 'Yes Bank', regex: /\bYES\s*BANK\b/i },
  { key: 'CITI', label: 'Citi', regex: /\bCITI\b/i },
  { key: 'HSBC', label: 'HSBC', regex: /\bHSBC\b/i },
  { key: 'CRED', label: 'CRED', regex: /\bCRED\b/i },
];

function extractCreditCardIdentity(rawDescription, cleanMerchant = '', bankAccount = null) {
  if (bankAccount && bankAccount.account_type === 'credit_card') {
    const rawBank = String(bankAccount.bank_name || 'CREDIT CARD').trim();
    const issuerToken = rawBank.toUpperCase().split(/\s+/)[0].replace(/[^A-Z0-9]/g, '') || 'CARD';
    const last4 = bankAccount.account_last4 && /^\d{4}$/.test(String(bankAccount.account_last4))
      ? String(bankAccount.account_last4)
      : null;
    const cardKey = (last4 ? `${issuerToken}_${last4}` : issuerToken).slice(0, 80);
    const cardLabel = last4 ? `${rawBank} •••• ${last4}` : `${rawBank} Credit Card`;
    return { cardKey, cardLabel };
  }

  const text = `${rawDescription || ''} ${cleanMerchant || ''}`.trim();
  let issuerKey = 'CREDIT_CARD';
  let issuerLabel = 'Credit Card';
  for (const iss of CC_ISSUER_PATTERNS) {
    if (iss.regex.test(text)) {
      issuerKey = iss.key;
      issuerLabel = iss.label;
      break;
    }
  }

  let last4 = null;
  const maskedMatch = /(?:\d{2,6}[Xx*]{2,10}|[Xx*]{4,})(\d{4})\b/.exec(text);
  if (maskedMatch) {
    last4 = maskedMatch[1];
  } else {
    const contextMatch =
      /(?:CREDIT\s*CARD|CARD|CC|AUTO[\s-]*DEBIT)\s*(?:BILL|PAY|PAYMENT|PMT|NO\.?|NUMBER|ENDING|#|:|-|\s){0,12}(\d{4})(?!\d)/i.exec(text);
    if (contextMatch) {
      last4 = contextMatch[1];
    } else {
      const trailingMatch = /(?<![0-9A-Za-z])(\d{4})\s*$/.exec(text);
      if (trailingMatch && !/^20[23]\d$/.test(trailingMatch[1])) {
        last4 = trailingMatch[1];
      }
    }
  }

  const cardKey = (last4 ? `${issuerKey}_${last4}` : issuerKey).slice(0, 80);
  const cardLabel = last4
    ? `${issuerLabel} Card •••• ${last4}`
    : issuerKey === 'CREDIT_CARD'
    ? 'Credit Card'
    : `${issuerLabel} Credit Card`;

  return { cardKey, cardLabel };
}

async function loadCreditCardState(clientOrPool, userId) {
  const flagsByCardKey = new Map();
  const autoUploadedCardKeys = new Set();

  const tblCheck = await clientOrPool.query(
    `SELECT to_regclass('public.credit_card_statement_flags') AS tbl;`
  );
  if (tblCheck.rows[0]?.tbl) {
    const flagsRes = await clientOrPool.query(
      `SELECT card_key, card_label, statements_uploaded
       FROM credit_card_statement_flags
       WHERE user_id = $1;`,
      [userId]
    );
    for (const row of flagsRes.rows) {
      flagsByCardKey.set(row.card_key, {
        cardKey: row.card_key,
        cardLabel: row.card_label,
        statementsUploaded: Boolean(row.statements_uploaded),
      });
    }
  }

  const ccStmtsRes = await clientOrPool.query(
    `SELECT ba.bank_name, ba.account_last4, ba.account_type
     FROM statement_files sf
     INNER JOIN bank_accounts ba
       ON ba.id = sf.bank_account_id AND ba.user_id = sf.user_id
     WHERE sf.user_id = $1
       AND ba.account_type = 'credit_card'
       AND sf.status IN ('uploaded', 'ready_for_review', 'partially_confirmed', 'confirmed');`,
    [userId]
  );
  for (const row of ccStmtsRes.rows) {
    const idInfo = extractCreditCardIdentity('', '', row);
    autoUploadedCardKeys.add(idInfo.cardKey);
  }

  return { flagsByCardKey, autoUploadedCardKeys };
}

function clampReason(str) {
  const cleaned = String(str || '').replace(/\s+/g, ' ').trim();
  return cleaned.length > 255 ? `${cleaned.slice(0, 252)}...` : cleaned;
}

function analyzeDebitCadence(sortedRows) {
  const cfg = CLASSIFICATION_THRESHOLDS.fixedExpense;
  if (sortedRows.length === 0) return null;

  // Deduplicate by calendar date for interval checking
  const uniqueDates = [];
  const seenDates = new Set();
  for (const r of sortedRows) {
    if (r.txnDate && !seenDates.has(r.txnDate)) {
      seenDates.add(r.txnDate);
      uniqueDates.push(r.txnDate);
    }
  }

  const intervals = [];
  for (let i = 1; i < uniqueDates.length; i++) {
    intervals.push(signedDayDiff(uniqueDates[i], uniqueDates[i - 1]));
  }

  const distinctMonths = Array.from(new Set(sortedRows.map((r) => r.statementMonth).filter(Boolean))).sort();
  const hasMandateChannel = sortedRows.some((r) => cfg.mandateChannels.includes(r.detectedChannel));
  const combinedText = sortedRows.map((r) => `${r.rawDescription} ${r.normalizedCounterparty}`).join(' ');
  const isUtility = EXPENSE_KIND_PATTERNS.utilityBillRegex.test(combinedText);
  const isFixedKindKeyword =
    EXPENSE_KIND_PATTERNS.rentRegex.test(combinedText) ||
    EXPENSE_KIND_PATTERNS.emiRegex.test(combinedText) ||
    EXPENSE_KIND_PATTERNS.insuranceRegex.test(combinedText) ||
    EXPENSE_KIND_PATTERNS.subscriptionRegex.test(combinedText);

  if (intervals.length >= 1) {
    const medInterval = medianNumber(intervals);
    if (
      medInterval >= cfg.yearlyIntervalMinDays &&
      medInterval <= cfg.yearlyIntervalMaxDays &&
      uniqueDates.length >= cfg.minOccurrencesYearly
    ) {
      return { cadence: 'yearly', hasMandateChannel, isUtility, isFixedKindKeyword, distinctMonths };
    }
    if (
      medInterval >= cfg.quarterlyIntervalMinDays &&
      medInterval <= cfg.quarterlyIntervalMaxDays &&
      uniqueDates.length >= cfg.minOccurrencesQuarterly
    ) {
      return { cadence: 'quarterly', hasMandateChannel, isUtility, isFixedKindKeyword, distinctMonths };
    }
    if (
      medInterval >= cfg.monthlyIntervalMinDays &&
      medInterval <= cfg.monthlyIntervalMaxDays &&
      distinctMonths.length >= cfg.minOccurrencesMonthly
    ) {
      return { cadence: 'monthly', hasMandateChannel, isUtility, isFixedKindKeyword, distinctMonths };
    }
  }

  // Monthly fallback if distinct months >= 2 and day of month is reasonably consistent
  if (distinctMonths.length >= cfg.minOccurrencesMonthly && sortedRows.length >= 2) {
    const days = sortedRows.map((r) => Number(r.txnDate.slice(8, 10)));
    const medDay = medianNumber(days);
    const maxDayDiff = Math.max(...sortedRows.map((r) => circularDayOfMonthDiff(r.txnDate, medDay)));
    if (maxDayDiff <= cfg.dayOfMonthToleranceDays || hasMandateChannel || isFixedKindKeyword || isUtility) {
      return { cadence: 'monthly', hasMandateChannel, isUtility, isFixedKindKeyword, distinctMonths };
    }
  }

  // Single or repeated NACH / ECS mandate
  if (hasMandateChannel && !isUtility) {
    return { cadence: 'monthly', hasMandateChannel: true, isUtility: false, isFixedKindKeyword, distinctMonths };
  }

  return null;
}

/**
 * Runs deterministic multi-pass Phase 4A classification for a statement,
 * leveraging all non-deleted statements of the user (per bank_account_id).
 * NEVER writes to `segregation` and NEVER overwrites `is_user_edited = TRUE` rows.
 */
async function classifyStatementForUser(userId, statementId) {
  const validStmtId = assertUuid(statementId, 'statement ID');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const stmtRes = await client.query(
      `SELECT *
       FROM statement_files
       WHERE id = $1 AND user_id = $2;`,
      [validStmtId, userId]
    );
    if (stmtRes.rows.length === 0) {
      throw new StatementClassificationError('STATEMENT_NOT_FOUND', 'Statement not found.', 404);
    }
    const targetStmt = stmtRes.rows[0];

    if (
      Number(targetStmt.row_count_confirmed || 0) > 0 ||
      targetStmt.status === 'confirmed' ||
      targetStmt.status === 'posted' ||
      targetStmt.status === 'partially_confirmed'
    ) {
      throw new StatementClassificationError(
        'STATEMENT_ALREADY_CONFIRMED',
        'Cannot reclassify a statement whose transactions have already been posted.',
        409
      );
    }

    if (targetStmt.status === 'ai_extraction_not_available') {
      throw new StatementClassificationError(
        'AI_EXTRACTION_NOT_AVAILABLE',
        'AI extraction not available yet for scanned PDFs or photos.',
        409
      );
    }

    // Load user's bank accounts, category rules, and existing recurring series decisions (sequentially on pool client)
    const acctRes = await client.query(
      `SELECT id, bank_name, account_last4, account_type
       FROM bank_accounts
       WHERE user_id = $1 AND is_active = TRUE
       ORDER BY created_at ASC;`,
      [userId]
    );
    const rulesRes = await client.query(
      `SELECT *
       FROM category_rules
       WHERE user_id = $1 AND is_active = TRUE
       ORDER BY
         CASE pattern_type
           WHEN 'vpa_handle' THEN 1
           WHEN 'counterparty_key' THEN 2
           WHEN 'exact_merchant' THEN 3
           WHEN 'token_contains' THEN 4
           ELSE 5
         END ASC,
         hit_count DESC,
         created_at ASC;`,
      [userId]
    );
    const seriesRes = await client.query(
      `SELECT *
       FROM recurring_series
       WHERE user_id = $1;`,
      [userId]
    );
    const allStmtsRes = await client.query(
      `SELECT id, bank_account_id, bank_name, account_last4, statement_months, status
       FROM statement_files
       WHERE user_id = $1
         AND status IN ('ready_for_review', 'partially_confirmed', 'confirmed');`,
      [userId]
    );
    const allRowsRes = await client.query(
      `SELECT er.*
       FROM extracted_rows er
       INNER JOIN statement_files sf
         ON sf.id = er.statement_file_id AND sf.user_id = er.user_id
       WHERE er.user_id = $1
         AND sf.status IN ('ready_for_review', 'partially_confirmed', 'confirmed')
       ORDER BY er.txn_date ASC NULLS LAST, er.row_index ASC;`,
      [userId]
    );

    const creditCardState = await loadCreditCardState(client, userId);

    const bankAccounts = acctRes.rows;
    const categoryRules = rulesRes.rows;
    const existingSeriesByKey = new Map();
    for (const s of seriesRes.rows) {
      const acctKey = s.bank_account_id || ZERO_UUID;
      existingSeriesByKey.set(`${acctKey}|${s.series_kind}|${buildCounterpartyMatchKey(s.normalized_merchant)}`, s);
    }

    const accountMap = new Map(bankAccounts.map((a) => [a.id, a]));

    // Build working objects for all rows across all non-deleted statements
    const workingRows = allRowsRes.rows.map((dbRow) => {
      const detectedChannel = detectChannel(dbRow.raw_description);
      const bankReference = extractBankReference(dbRow.raw_description, dbRow.bank_reference);
      const cpInfo = extractAndNormalizeCounterparty(
        dbRow.raw_description,
        dbRow.clean_merchant,
        detectedChannel
      );
      return {
        id: dbRow.id,
        statementFileId: dbRow.statement_file_id,
        bankAccountId: dbRow.bank_account_id || null,
        rowIndex: Number(dbRow.row_index),
        txnDate: formatPgDate(dbRow.txn_date),
        statementMonth: dbRow.statement_month || (formatPgDate(dbRow.txn_date) ? formatPgDate(dbRow.txn_date).slice(0, 7) : null),
        direction: dbRow.direction || null,
        amountPaise: dbRow.amount_paise !== null && dbRow.amount_paise !== undefined ? BigInt(dbRow.amount_paise) : null,
        rawDescription: dbRow.raw_description || '',
        cleanMerchant: dbRow.clean_merchant || '',
        bankReference,
        detectedChannel,
        normalizedCounterparty: cpInfo.normalizedCounterparty,
        counterpartyDisplay: cpInfo.counterpartyDisplay,
        counterpartyKey: cpInfo.counterpartyKey,
        counterpartyMatchKey: cpInfo.counterpartyKey,
        vpaHandle: cpInfo.vpaHandle,
        vpaLocal: cpInfo.vpaLocal,
        isPhonePayee: cpInfo.isPhonePayee,
        hasNamedPayee: cpInfo.hasNamedPayee,
        appliedRuleId: dbRow.applied_rule_id || null,
        accuracyStatus: dbRow.accuracy_status || 'passed',
        duplicateStatus: dbRow.duplicate_status || 'unique',
        isIncluded: Boolean(dbRow.is_included),
        isUserEdited: Boolean(dbRow.is_user_edited),
        postedSegregationId: dbRow.posted_segregation_id || null,
        // Existing classification values (preserved if isUserEdited)
        suggestedType: dbRow.suggested_type || null,
        suggestedFlowType: dbRow.suggested_flow_type || null,
        suggestedFlowNature: dbRow.suggested_flow_nature || null,
        suggestedCategory: dbRow.suggested_category || null,
        classificationSource: dbRow.classification_source || null,
        classificationConfidence: dbRow.classification_confidence !== null ? Number(dbRow.classification_confidence) : null,
        classificationReason: dbRow.classification_reason || null,
        recurringSeriesId: dbRow.recurring_series_id || null,
        needsReview: Boolean(dbRow.needs_review),
        refundOfExtractedRowId: dbRow.refund_of_extracted_row_id || null,
        decidedByEarlyPass: false,
      };
    });

    const passedRows = workingRows.filter(
      (r) => r.accuracyStatus === 'passed' && r.txnDate && r.direction && r.amountPaise !== null && r.amountPaise > 0n
    );

    // -----------------------------------------------------------------------
    // Pass 0 & Pass 1: Respect user edits and user category_rules
    // -----------------------------------------------------------------------
    for (const r of workingRows) {
      if (r.isUserEdited && r.suggestedType) {
        const tuple = resolveFlowTuple({
          suggestedType: r.suggestedType,
          flowType: r.suggestedFlowType,
          flowNature: r.suggestedFlowNature,
          direction: r.direction,
        });
        r.suggestedType = tuple.suggestedType;
        r.suggestedFlowType = tuple.suggestedFlowType;
        r.suggestedFlowNature = tuple.suggestedFlowNature;
        r.suggestedCategory = r.suggestedCategory || 'General';
        r.classificationSource = 'user_edited';
        r.classificationConfidence = CLASSIFICATION_THRESHOLDS.confidence.userEdited;
        r.classificationReason = r.classificationReason || 'Edited by user during review';
        r.decidedByEarlyPass = true;
        continue;
      }

      if (r.accuracyStatus !== 'passed') {
        const fallback = deriveFlowTupleFromType(r.direction === 'credit' ? 'additional_income' : 'additional_expense');
        r.suggestedType = fallback.suggestedType;
        r.suggestedFlowType = fallback.suggestedFlowType;
        r.suggestedFlowNature = fallback.suggestedFlowNature;
        r.suggestedCategory = 'Uncategorised';
        r.classificationSource = 'uncategorised';
        r.classificationConfidence = CLASSIFICATION_THRESHOLDS.confidence.uncategorised;
        r.classificationReason = 'Row failed accuracy check — needs manual review';
        r.needsReview = true;
        r.recurringSeriesId = null;
        r.refundOfExtractedRowId = null;
        r.decidedByEarlyPass = true;
        continue;
      }

      const matchedRule = matchUserCategoryRule(r, categoryRules);
      if (matchedRule) {
        const tuple = resolveFlowTuple({
          suggestedType: matchedRule.assigned_type,
          direction: r.direction,
        });
        r.suggestedType = tuple.suggestedType;
        r.suggestedFlowType = tuple.suggestedFlowType;
        r.suggestedFlowNature = tuple.suggestedFlowNature;
        r.suggestedCategory = matchedRule.assigned_category || 'General';
        r.classificationSource = 'category_rule';
        r.classificationConfidence = CLASSIFICATION_THRESHOLDS.confidence.categoryRule;
        r.classificationReason = clampReason(
          `Matched user rule "${matchedRule.display_label || matchedRule.pattern_value}" -> ${r.suggestedCategory}`
        );
        r.appliedRuleId = matchedRule.id;
        r.needsReview = r.duplicateStatus === 'potential_manual_duplicate';
        r.recurringSeriesId = null;
        r.refundOfExtractedRowId = null;
        r.decidedByEarlyPass = true;
      } else {
        r.appliedRuleId = null;
      }
    }

    // -----------------------------------------------------------------------
    // Pass 2: Special Deterministic Neutral Flows & Cash Withdrawal
    //   a) Self-transfer (own account mention + equal opposite same-day pairs)
    //   b) Credit card bill payment
    //   c) SIP & Mutual fund investment
    //   d) Refund / reversal linked to original debit
    //   e) ATM cash withdrawal -> additional_expense + Cash Withdrawal
    // -----------------------------------------------------------------------
    const undecidedPassed = () => passedRows.filter((r) => !r.decidedByEarlyPass);

    // 2a-1: Equal opposite same-day pairs across user's statements (preferring different bank accounts)
    const debitsByAmtDate = new Map();
    for (const r of undecidedPassed()) {
      if (r.direction !== 'debit') continue;
      const key = `${r.txnDate}|${r.amountPaise.toString()}`;
      if (!debitsByAmtDate.has(key)) debitsByAmtDate.set(key, []);
      debitsByAmtDate.get(key).push(r);
    }

    for (const cr of undecidedPassed()) {
      if (cr.direction !== 'credit') continue;
      // Search same-day (or configured max days) equal debit
      const candidates = debitsByAmtDate.get(`${cr.txnDate}|${cr.amountPaise.toString()}`) || [];
      const pairedDebit = candidates.find((dr) => {
        if (dr.decidedByEarlyPass) return false;
        if (dr.bankAccountId && cr.bankAccountId && dr.bankAccountId !== cr.bankAccountId) {
          return true;
        }
        // Same or unknown account only if transfer markers exist on at least one side
        return (
          SPECIAL_FLOW_PATTERNS.transferChannelOrKeywordRegex.test(dr.rawDescription) &&
          SPECIAL_FLOW_PATTERNS.transferChannelOrKeywordRegex.test(cr.rawDescription) &&
          dr.statementFileId !== cr.statementFileId
        );
      });

      if (pairedDebit) {
        const srcAcct = accountMap.get(pairedDebit.bankAccountId);
        const dstAcct = accountMap.get(cr.bankAccountId);
        const srcLabel = srcAcct ? `${srcAcct.bank_name} •••• ${srcAcct.account_last4 || '----'}` : 'own account';
        const dstLabel = dstAcct ? `${dstAcct.bank_name} •••• ${dstAcct.account_last4 || '----'}` : 'own account';

        for (const side of [pairedDebit, cr]) {
          side.suggestedType = 'self_transfer';
          side.suggestedFlowType = 'self_transfer';
          side.suggestedFlowNature = 'neutral';
          side.suggestedCategory = 'General';
          side.classificationSource = 'transfer_matcher';
          side.classificationConfidence = CLASSIFICATION_THRESHOLDS.confidence.selfTransferPair;
          side.classificationReason = clampReason(
            `Self transfer: matched equal opposite same-day pair (${srcLabel} -> ${dstLabel})`
          );
          side.needsReview = false;
          side.recurringSeriesId = null;
          side.refundOfExtractedRowId = null;
          side.decidedByEarlyPass = true;
        }
      }
    }

    // 2a-2: Narration matching user's own bank_accounts or explicit self-transfer keywords
    for (const r of undecidedPassed()) {
      const acctMatch = matchAccountInText(r.rawDescription, bankAccounts, r.bankAccountId);
      if (acctMatch) {
        r.suggestedType = 'self_transfer';
        r.suggestedFlowType = 'self_transfer';
        r.suggestedFlowNature = 'neutral';
        r.suggestedCategory = 'General';
        r.classificationSource = 'transfer_matcher';
        r.classificationConfidence = CLASSIFICATION_THRESHOLDS.confidence.selfTransferAccountMatch;
        r.classificationReason = clampReason(acctMatch.reason);
        r.needsReview = false;
        r.recurringSeriesId = null;
        r.refundOfExtractedRowId = null;
        r.decidedByEarlyPass = true;
      }
    }

    // 2b: Credit Card Bill Payment
    //     Default: Expense (additional_expense / 'Credit Card Bill') when card statements are NOT uploaded.
    //     When user marks that card's statements as uploaded (or uploaded CC statements exist): neutral cc_bill_payment.
    for (const r of undecidedPassed()) {
      const acct = accountMap.get(r.bankAccountId);
      const isCreditOnCcStatement = Boolean(acct && acct.account_type === 'credit_card' && r.direction === 'credit');
      const isDebitCcBillPayment =
        r.direction === 'debit' && SPECIAL_FLOW_PATTERNS.ccBillPaymentRegex.test(r.rawDescription);

      if (isCreditOnCcStatement || isDebitCcBillPayment) {
        const ccIdentity = extractCreditCardIdentity(r.rawDescription, r.cleanMerchant, acct);
        const flag = creditCardState.flagsByCardKey.get(ccIdentity.cardKey);
        const statementsUploaded = isCreditOnCcStatement
          ? true
          : flag
          ? flag.statementsUploaded
          : creditCardState.autoUploadedCardKeys.has(ccIdentity.cardKey);

        if (statementsUploaded) {
          r.suggestedType = 'cc_bill_payment';
          r.suggestedFlowType = 'cc_bill_payment';
          r.suggestedFlowNature = 'neutral';
          r.suggestedCategory = 'Credit Card Bill';
          r.classificationSource = 'regex_rule';
          r.classificationConfidence = CLASSIFICATION_THRESHOLDS.confidence.ccBillPayment;
          r.classificationReason = 'Credit card bill payment (neutral flow — card statements uploaded)';
          r.needsReview = false;
        } else {
          r.suggestedType = 'additional_expense';
          r.suggestedFlowType = 'expense';
          r.suggestedFlowNature = 'additional';
          r.suggestedCategory = 'Credit Card Bill';
          r.classificationSource = 'regex_rule';
          r.classificationConfidence = CLASSIFICATION_THRESHOLDS.confidence.ccBillPayment;
          r.classificationReason = 'Credit card bill payment (counted as Expense; toggle if card statements are uploaded)';
          r.needsReview = r.duplicateStatus === 'potential_manual_duplicate';
        }
        r.recurringSeriesId = null;
        r.refundOfExtractedRowId = null;
        r.decidedByEarlyPass = true;
      }
    }

    // 2c: SIP & Mutual Fund Investments
    for (const r of undecidedPassed()) {
      if (SPECIAL_FLOW_PATTERNS.investmentRegex.test(r.rawDescription)) {
        r.suggestedType = 'investment';
        r.suggestedFlowType = 'investment';
        r.suggestedFlowNature = 'neutral';
        r.suggestedCategory = 'Investment & Yield';
        r.classificationSource = 'regex_rule';
        r.classificationConfidence = CLASSIFICATION_THRESHOLDS.confidence.investmentSip;
        r.classificationReason = 'SIP / mutual fund investment (neutral flow, excluded from expenses)';
        r.needsReview = false;
        r.recurringSeriesId = null;
        r.refundOfExtractedRowId = null;
        r.decidedByEarlyPass = true;
      }
    }

    // 2d: Refunds & Reversals (link to original debit when found)
    // Isolate claim tracking per refund statement so duplicate/overlapping statements
    // cannot steal original debits from another statement, and always prefer same-statement
    // debits before falling back to other statements (prioritizing posted & non-duplicate debits).
    const claimedOriginalDebitsByStmt = new Map();
    const getClaimedDebitsForStmt = (stmtId) => {
      if (!claimedOriginalDebitsByStmt.has(stmtId)) {
        claimedOriginalDebitsByStmt.set(stmtId, new Set());
      }
      return claimedOriginalDebitsByStmt.get(stmtId);
    };

    const eligibleDebits = passedRows.filter(
      (d) =>
        d.direction === 'debit' &&
        d.suggestedType !== 'self_transfer' &&
        d.suggestedType !== 'cc_bill_payment' &&
        d.suggestedType !== 'investment'
    );

    const sameStmtDebitsByStmt = new Map();
    for (const d of eligibleDebits) {
      if (!sameStmtDebitsByStmt.has(d.statementFileId)) {
        sameStmtDebitsByStmt.set(d.statementFileId, []);
      }
      sameStmtDebitsByStmt.get(d.statementFileId).push(d);
    }
    for (const list of sameStmtDebitsByStmt.values()) {
      list.sort((a, b) => (a.txnDate > b.txnDate ? -1 : a.txnDate < b.txnDate ? 1 : a.rowIndex - b.rowIndex));
    }

    const crossStmtDebitsSorted = [...eligibleDebits].sort((a, b) => {
      const aPosted = a.postedSegregationId !== null ? 1 : 0;
      const bPosted = b.postedSegregationId !== null ? 1 : 0;
      if (aPosted !== bPosted) return bPosted - aPosted;
      const aNonDup = a.duplicateStatus !== 'exact_statement_duplicate' ? 1 : 0;
      const bNonDup = b.duplicateStatus !== 'exact_statement_duplicate' ? 1 : 0;
      if (aNonDup !== bNonDup) return bNonDup - aNonDup;
      return a.txnDate > b.txnDate ? -1 : a.txnDate < b.txnDate ? 1 : a.rowIndex - b.rowIndex;
    });

    const findEligibleRefundDebit = (cr, predicate) => {
      const claimed = getClaimedDebitsForStmt(cr.statementFileId);
      const sameStmtList = sameStmtDebitsByStmt.get(cr.statementFileId) || [];
      const sameMatch = sameStmtList.find((dr) => !claimed.has(dr.id) && predicate(dr));
      if (sameMatch) return sameMatch;
      return crossStmtDebitsSorted.find(
        (dr) => dr.statementFileId !== cr.statementFileId && !claimed.has(dr.id) && predicate(dr)
      );
    };

    for (const cr of undecidedPassed()) {
      if (cr.direction !== 'credit') continue;
      const hasRefundKeyword = SPECIAL_FLOW_PATTERNS.refundRegex.test(cr.rawDescription);

      // Search prior debit by same normalized counterparty (word-order independent, within refundMaxLookbackDays)
      // Prefer purchase with amount >= refund; if keyword indicates refund and only a smaller purchase exists,
      // link to it and flag the excess for review (refund is capped at original purchase amount).
      let matchedDebit = findEligibleRefundDebit(cr, (dr) => {
        if (dr.txnDate > cr.txnDate) return false;
        const days = calendarDayDiff(cr.txnDate, dr.txnDate);
        if (days > CLASSIFICATION_THRESHOLDS.transferAndRefund.refundMaxLookbackDays) return false;
        if (dr.counterpartyMatchKey !== cr.counterpartyMatchKey) return false;
        if (hasRefundKeyword) {
          return cr.amountPaise <= dr.amountPaise;
        }
        return cr.amountPaise === dr.amountPaise;
      });

      let excessOverPurchase = false;
      if (!matchedDebit && hasRefundKeyword) {
        matchedDebit = findEligibleRefundDebit(cr, (dr) => {
          if (dr.txnDate > cr.txnDate) return false;
          const days = calendarDayDiff(cr.txnDate, dr.txnDate);
          if (days > CLASSIFICATION_THRESHOLDS.transferAndRefund.refundMaxLookbackDays) return false;
          return dr.counterpartyMatchKey === cr.counterpartyMatchKey && cr.amountPaise > dr.amountPaise;
        });
        if (matchedDebit) {
          excessOverPurchase = true;
        }
      }

      if (hasRefundKeyword || matchedDebit) {
        if (matchedDebit) getClaimedDebitsForStmt(cr.statementFileId).add(matchedDebit.id);
        cr.suggestedType = 'refund';
        cr.suggestedFlowType = 'refund';
        cr.suggestedFlowNature = 'neutral';
        cr.suggestedCategory = matchedDebit?.suggestedCategory || 'General';
        cr.classificationSource = 'refund_matcher';
        cr.classificationConfidence = matchedDebit
          ? CLASSIFICATION_THRESHOLDS.confidence.refundLinked
          : CLASSIFICATION_THRESHOLDS.confidence.refundKeywordOnly;
        cr.refundOfExtractedRowId = matchedDebit ? matchedDebit.id : null;
        cr.classificationReason = matchedDebit
          ? excessOverPurchase
            ? clampReason(
                `Refund (₹${paiseToDecimalString(cr.amountPaise)}) exceeds debit on ${matchedDebit.txnDate} (₹${paiseToDecimalString(matchedDebit.amountPaise)}); capped at purchase, excess requires review`
              )
            : clampReason(
                `Refund linked to debit on ${matchedDebit.txnDate} (₹${paiseToDecimalString(matchedDebit.amountPaise)})`
              )
          : 'Refund / reversal detected (neutral flow, excluded from income)';
        cr.needsReview = excessOverPurchase || cr.duplicateStatus === 'potential_manual_duplicate';
        cr.recurringSeriesId = null;
        cr.decidedByEarlyPass = true;
      }
    }

    // 2e: ATM Cash Withdrawals -> additional_expense + "Cash Withdrawal"
    for (const r of undecidedPassed()) {
      if (
        r.direction === 'debit' &&
        (r.detectedChannel === 'ATM' || SPECIAL_FLOW_PATTERNS.cashWithdrawalRegex.test(r.rawDescription))
      ) {
        r.suggestedType = 'additional_expense';
        r.suggestedFlowType = 'expense';
        r.suggestedFlowNature = 'additional';
        r.suggestedCategory = 'Cash Withdrawal';
        r.classificationSource = 'regex_rule';
        r.classificationConfidence = CLASSIFICATION_THRESHOLDS.confidence.cashWithdrawal;
        r.classificationReason = 'ATM / cash withdrawal classified as Additional Expense (Cash Withdrawal)';
        r.needsReview = r.duplicateStatus === 'potential_manual_duplicate';
        r.recurringSeriesId = null;
        r.refundOfExtractedRowId = null;
        r.decidedByEarlyPass = true;
      }
    }

    // -----------------------------------------------------------------------
    // Pass 3: Cross-Statement, Per-Bank-Account Fixed Income & Fixed Expenses
    // -----------------------------------------------------------------------
    const rowsByAccount = new Map();
    for (const r of passedRows) {
      const acctKey = r.bankAccountId || ZERO_UUID;
      if (!rowsByAccount.has(acctKey)) rowsByAccount.set(acctKey, []);
      rowsByAccount.get(acctKey).push(r);
    }

    const monthsByAccount = new Map();
    for (const st of allStmtsRes.rows) {
      const acctKey = st.bank_account_id || ZERO_UUID;
      if (!monthsByAccount.has(acctKey)) monthsByAccount.set(acctKey, new Set());
      for (const m of st.statement_months || []) {
        if (m) monthsByAccount.get(acctKey).add(m);
      }
    }
    for (const r of passedRows) {
      const acctKey = r.bankAccountId || ZERO_UUID;
      if (!monthsByAccount.has(acctKey)) monthsByAccount.set(acctKey, new Set());
      if (r.statementMonth) monthsByAccount.get(acctKey).add(r.statementMonth);
    }

    const upsertedSeriesRecords = [];
    const fixedIncomeStatusByAccount = new Map();

    const fiCfg = CLASSIFICATION_THRESHOLDS.fixedIncome;
    const feCfg = CLASSIFICATION_THRESHOLDS.fixedExpense;

    for (const [acctKey, rawAcctRows] of rowsByAccount.entries()) {
      const realBankAccountId = acctKey === ZERO_UUID ? null : acctKey;
      const coveredMonths = Array.from(monthsByAccount.get(acctKey) || []).sort();
      const coveredMonthsCount = coveredMonths.length;

      // Deduplicate overlapping statements for the same bank account so uploading
      // both a combined CSV and monthly PDFs never double-counts occurrences in Pass 3.
      const rowsByStmt = new Map();
      for (const r of rawAcctRows) {
        if (!rowsByStmt.has(r.statementFileId)) rowsByStmt.set(r.statementFileId, []);
        rowsByStmt.get(r.statementFileId).push(r);
      }
      const dedupSlotMap = new Map();
      const priorityScore = (r) =>
        (r.statementFileId === validStmtId ? 100 : 0) +
        (r.postedSegregationId !== null ? 10 : 0) +
        (r.duplicateStatus !== 'exact_statement_duplicate' ? 1 : 0);

      for (const sRows of rowsByStmt.values()) {
        sRows.sort((a, b) =>
          a.txnDate < b.txnDate ? -1 : a.txnDate > b.txnDate ? 1 : a.rowIndex - b.rowIndex
        );
        const occCounter = new Map();
        for (const r of sRows) {
          const baseKey = `${r.txnDate}|${r.direction}|${r.amountPaise}|${r.counterpartyMatchKey}`;
          const occ = (occCounter.get(baseKey) || 0) + 1;
          occCounter.set(baseKey, occ);
          const slotKey = `${baseKey}|${occ}`;
          if (!dedupSlotMap.has(slotKey)) {
            dedupSlotMap.set(slotKey, []);
          }
          dedupSlotMap.get(slotKey).push(r);
        }
      }

      const acctRows = [];
      const aliasesByRepId = new Map();
      for (const slotRows of dedupSlotMap.values()) {
        slotRows.sort((a, b) => priorityScore(b) - priorityScore(a));
        const rep = slotRows[0];
        acctRows.push(rep);
        if (slotRows.length > 1) {
          aliasesByRepId.set(rep.id, slotRows.slice(1));
        }
      }

      const propagateSeriesDecision = (rep) => {
        const aliases = aliasesByRepId.get(rep.id);
        if (!aliases) return;
        for (const al of aliases) {
          if (al.isUserEdited || al.decidedByEarlyPass) continue;
          al.recurringSeriesId = rep.recurringSeriesId;
          al.suggestedType = rep.suggestedType;
          al.suggestedFlowType = rep.suggestedFlowType;
          al.suggestedFlowNature = rep.suggestedFlowNature;
          al.suggestedCategory = rep.suggestedCategory;
          al.classificationSource = rep.classificationSource;
          al.classificationConfidence = rep.classificationConfidence;
          al.classificationReason = rep.classificationReason;
          al.needsReview = al.duplicateStatus === 'potential_manual_duplicate' ? true : rep.needsReview;
          al.decidedByEarlyPass = true;
        }
      };

      // Compute monthly largest credit metrics (among non-neutral credits)
      const creditsPerMonth = new Map();
      for (const r of acctRows) {
        if (r.direction !== 'credit' || !r.statementMonth) continue;
        if (NEUTRAL_TYPES.has(r.suggestedType)) continue;
        if (!creditsPerMonth.has(r.statementMonth)) creditsPerMonth.set(r.statementMonth, []);
        creditsPerMonth.get(r.statementMonth).push(r);
      }

      const monthMaxCreditPaise = new Map();
      const monthTopNCutoffPaise = new Map();
      for (const [m, list] of creditsPerMonth.entries()) {
        const sortedDesc = list.map((x) => x.amountPaise).sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
        monthMaxCreditPaise.set(m, sortedDesc[0] || 0n);
        const topIdx = Math.min(fiCfg.largestCreditTopN - 1, sortedDesc.length - 1);
        monthTopNCutoffPaise.set(m, topIdx >= 0 ? sortedDesc[topIdx] : 0n);
      }

      // ---- 3A: Fixed Income Detection (per bank account) ----
      const canDetermineFixedIncome = coveredMonthsCount >= fiCfg.minMonthsRequired;
      fixedIncomeStatusByAccount.set(acctKey, {
        bankAccountId: realBankAccountId,
        coveredMonths,
        coveredMonthsCount,
        minMonthsRequired: fiCfg.minMonthsRequired,
        canDetermine: canDetermineFixedIncome,
        message: canDetermineFixedIncome
          ? `${coveredMonthsCount} covered month(s) available for fixed income analysis.`
          : `Fixed income cannot be determined yet (${coveredMonthsCount}/${fiCfg.minMonthsRequired} months uploaded for this account).`,
      });

      const fiCandidateGroups = new Map();
      for (const r of acctRows) {
        if (r.direction !== 'credit' || r.decidedByEarlyPass) continue;
        if (EXCLUSION_PATTERNS.loanDisbursalRegex.test(r.rawDescription)) continue;
        if (EXCLUSION_PATTERNS.bonusRegex.test(r.rawDescription)) continue;
        if (isFriendRepaymentCredit(r)) continue;
        if (!r.statementMonth) continue;

        if (!fiCandidateGroups.has(r.counterpartyMatchKey)) {
          fiCandidateGroups.set(r.counterpartyMatchKey, []);
        }
        fiCandidateGroups.get(r.counterpartyMatchKey).push(r);
      }

      for (const [matchKey, groupRows] of fiCandidateGroups.entries()) {
        const existingSeries = existingSeriesByKey.get(`${acctKey}|fixed_income|${matchKey}`);
        const normMerchant = existingSeries?.normalized_merchant || groupRows[0].normalizedCounterparty;
        const isUserRejected = existingSeries?.review_status === 'rejected';
        const isUserConfirmed = existingSeries?.review_status === 'confirmed';

        // Group by statementMonth & pick 1 primary credit per month (closest to median amount)
        const overallMedAmt = medianBigInt(groupRows.map((x) => x.amountPaise));
        const byMonth = new Map();
        for (const r of groupRows) {
          if (!byMonth.has(r.statementMonth)) byMonth.set(r.statementMonth, []);
          byMonth.get(r.statementMonth).push(r);
        }

        const primaryMonthly = [];
        const extraSameMonthCredits = [];
        for (const m of Array.from(byMonth.keys()).sort()) {
          const mRows = byMonth.get(m);
          if (mRows.length === 1) {
            primaryMonthly.push(mRows[0]);
          } else {
            // Select the installment closest to series median amount
            const sortedByDiff = [...mRows].sort((a, b) => {
              const da = a.amountPaise >= overallMedAmt ? a.amountPaise - overallMedAmt : overallMedAmt - a.amountPaise;
              const db = b.amountPaise >= overallMedAmt ? b.amountPaise - overallMedAmt : overallMedAmt - b.amountPaise;
              return da < db ? -1 : da > db ? 1 : 0;
            });
            primaryMonthly.push(sortedByDiff[0]);
            for (let i = 1; i < sortedByDiff.length; i++) {
              extraSameMonthCredits.push(sortedByDiff[i]);
            }
          }
        }

        // Extra same-month credits from same employer stay additional_income
        for (const ex of extraSameMonthCredits) {
          ex.suggestedType = 'additional_income';
          ex.suggestedFlowType = 'income';
          ex.suggestedFlowNature = 'additional';
          ex.suggestedCategory = matchMerchantDictionaryAndRegex(ex)?.category || 'Payroll & Salaries';
          ex.classificationSource = 'recurring_series';
          ex.classificationConfidence = CLASSIFICATION_THRESHOLDS.confidence.regexRule;
          ex.classificationReason = 'Extra same-month credit from recurring employer (treated as additional income)';
          ex.needsReview = ex.duplicateStatus === 'potential_manual_duplicate';
          ex.recurringSeriesId = null;
          ex.decidedByEarlyPass = true;
          propagateSeriesDecision(ex);
        }

        if (isUserRejected) {
          continue;
        }

        const monthsSeen = primaryMonthly.map((r) => r.statementMonth);
        const occCount = primaryMonthly.length;
        const presenceRatio = coveredMonthsCount > 0 ? occCount / coveredMonthsCount : 0;
        const primaryAmounts = primaryMonthly.map((r) => r.amountPaise);
        const medAmt = medianBigInt(primaryAmounts);

        // If < 3 months uploaded and NOT previously confirmed by user -> cannot auto-promote
        if (!canDetermineFixedIncome && !isUserConfirmed) {
          continue;
        }

        if (occCount < fiCfg.needsConfirmationMinOccurrences && !isUserConfirmed) {
          continue;
        }

        // Date cadence & late outlier evaluation
        const daysOfMonth = primaryMonthly.map((r) => Number(r.txnDate.slice(8, 10)));
        const expectedDay = medianNumber(daysOfMonth);
        const lateOccurrences = [];

        for (const r of primaryMonthly) {
          const [ry, rm] = r.txnDate.split('-').map(Number);
          const diff = circularDayOfMonthDiff(r.txnDate, expectedDay);
          const allowedDiff =
            fiCfg.dayOfMonthToleranceDays +
            (expectedDayHitsWeekend(ry, rm, expectedDay) ? fiCfg.weekendHolidayExtraDays : 0);
          if (diff > allowedDiff) {
            lateOccurrences.push({
              month: r.statementMonth,
              txnDate: r.txnDate,
              expectedDay,
              actualDay: Number(r.txnDate.slice(8, 10)),
              delayDays: diff,
            });
          }
        }

        const allowedLateOutliers =
          occCount >= fiCfg.lateOutlierMinSeriesLength ? fiCfg.maxLateOutliersPer12Months : 0;
        const dateCheckPassed = lateOccurrences.length <= allowedLateOutliers;

        // Amount stability OR lasting step-change (salary raise)
        const withinMedianCount = primaryAmounts.filter(
          (a) => ratioDiffBigInt(a, medAmt) <= fiCfg.amountToleranceRatio
        ).length;
        const singleLevelStable = withinMedianCount === occCount;
        // Always check for a clean two-plateau step change (e.g., +20% raise) even when midpoint falls within ±15%
        const stepChange =
          detectStepChange(primaryMonthly, {
            minBefore: fiCfg.stepChangeMinMonthsBefore,
            minAfter: fiCfg.stepChangeMinMonthsAfter,
            minDeltaRatio: fiCfg.stepChangeMinDeltaRatio,
            withinRatio: singleLevelStable ? fiCfg.stepChangePlateauToleranceRatio : fiCfg.amountToleranceRatio,
          });
        const amountCheckPassed = singleLevelStable || Boolean(stepChange);

        // Among largest credits of the month
        let largestCreditMatches = 0;
        for (const r of primaryMonthly) {
          const maxM = monthMaxCreditPaise.get(r.statementMonth) || 0n;
          const topNCutoff = monthTopNCutoffPaise.get(r.statementMonth) || 0n;
          const minFracCutoff = (maxM * BigInt(Math.round(fiCfg.minFractionOfLargestMonthlyCredit * 100))) / 100n;
          if (r.amountPaise >= topNCutoff || r.amountPaise >= minFracCutoff) {
            largestCreditMatches++;
          }
        }
        const largestCreditPassed =
          medAmt >= fiCfg.minFixedIncomeAmountPaise &&
          largestCreditMatches / occCount >= fiCfg.minLargestCreditMatchRatio;

        const qualifiesFixedIncome =
          isUserConfirmed ||
          (occCount >= fiCfg.minOccurrences &&
            presenceRatio >= fiCfg.minMonthPresenceRatio &&
            dateCheckPassed &&
            amountCheckPassed &&
            largestCreditPassed);

        const qualifiesNeedsConfirmation =
          !qualifiesFixedIncome &&
          occCount >= fiCfg.needsConfirmationMinOccurrences &&
          presenceRatio >= fiCfg.needsConfirmationMinPresenceRatio &&
          medAmt >= fiCfg.minFixedIncomeAmountPaise;

        if (!qualifiesFixedIncome && !qualifiesNeedsConfirmation) {
          continue;
        }

        const reviewStatus = isUserConfirmed
          ? 'confirmed'
          : qualifiesFixedIncome
          ? 'detected'
          : 'needs_confirmation';

        const seriesExpectedAmtPaise = stepChange ? stepChange.newAmountPaise : medAmt;
        const seriesExpectedAmt = paiseToDecimalString(seriesExpectedAmtPaise);
        const seriesCategory =
          existingSeries?.category ||
          matchMerchantDictionaryAndRegex(primaryMonthly[0])?.category ||
          'Payroll & Salaries';

        const gapReasons = [];
        if (occCount < fiCfg.minOccurrences) gapReasons.push(`${occCount}/${fiCfg.minOccurrences} min months`);
        if (presenceRatio < fiCfg.minMonthPresenceRatio) {
          gapReasons.push(`${Math.round(presenceRatio * 100)}% < ${Math.round(fiCfg.minMonthPresenceRatio * 100)}% coverage`);
        }
        if (!dateCheckPassed) gapReasons.push(`${lateOccurrences.length} date outlier(s)`);
        if (!amountCheckPassed) gapReasons.push('amount varies beyond ±15%');
        if (!largestCreditPassed) gapReasons.push('not among largest monthly credits');

        const seriesMetadata = {
          coveredMonthsCount,
          presenceRatio: Number(presenceRatio.toFixed(3)),
          stepChange: stepChange
            ? {
                previousAmount: stepChange.previousAmount,
                newAmount: stepChange.newAmount,
                effectiveMonth: stepChange.effectiveMonth,
                changePct: stepChange.changePct,
              }
            : null,
          lateOccurrences,
          gapReasons,
        };

        const confidenceScore = qualifiesFixedIncome
          ? stepChange || lateOccurrences.length > 0
            ? CLASSIFICATION_THRESHOLDS.confidence.fixedIncomeWithVarianceOrRaise
            : CLASSIFICATION_THRESHOLDS.confidence.fixedIncomeExact
          : CLASSIFICATION_THRESHOLDS.confidence.needsConfirmation;

        const upsertSeriesRes = await client.query(
          `INSERT INTO recurring_series (
             user_id, bank_account_id, series_kind, normalized_merchant, display_name,
             category, expected_amount, amount_tolerance_pct, cadence, expected_day_of_month,
             occurrence_count, months_seen, confidence_score, detection_source,
             is_user_confirmed, is_active, last_seen_date,
             review_status, amount_variability, metadata
           )
           VALUES (
             $1, $2, 'fixed_income', $3, $4,
             $5, $6, $7, 'monthly', $8,
             $9, $10::text[], $11, 'statement_analyzer',
             $12, TRUE, $13,
             $14, 'stable', $15::jsonb
           )
           ON CONFLICT (user_id, COALESCE(bank_account_id, '00000000-0000-0000-0000-000000000000'::uuid), series_kind, normalized_merchant)
           DO UPDATE SET
             display_name = EXCLUDED.display_name,
             category = CASE WHEN recurring_series.review_status = 'confirmed' THEN recurring_series.category ELSE EXCLUDED.category END,
             expected_amount = EXCLUDED.expected_amount,
             expected_day_of_month = EXCLUDED.expected_day_of_month,
             occurrence_count = EXCLUDED.occurrence_count,
             months_seen = EXCLUDED.months_seen,
             confidence_score = EXCLUDED.confidence_score,
             last_seen_date = EXCLUDED.last_seen_date,
             review_status = CASE
               WHEN recurring_series.review_status IN ('confirmed', 'rejected') THEN recurring_series.review_status
               ELSE EXCLUDED.review_status
             END,
             is_active = TRUE,
             metadata = EXCLUDED.metadata,
             updated_at = NOW()
           RETURNING *;`,
          [
            userId,
            realBankAccountId,
            normMerchant.slice(0, 160),
            primaryMonthly[0].counterpartyDisplay.slice(0, 160),
            seriesCategory,
            seriesExpectedAmt,
            Number((fiCfg.amountToleranceRatio * 100).toFixed(2)),
            expectedDay,
            occCount,
            monthsSeen,
            confidenceScore.toFixed(3),
            isUserConfirmed,
            primaryMonthly[primaryMonthly.length - 1].txnDate,
            reviewStatus,
            JSON.stringify(seriesMetadata),
          ]
        );
        const savedSeries = upsertSeriesRes.rows[0];
        upsertedSeriesRecords.push(savedSeries);

        const lateMonthSet = new Set(lateOccurrences.map((l) => l.month));

        for (const r of primaryMonthly) {
          r.recurringSeriesId = savedSeries.id;
          if (qualifiesFixedIncome) {
            r.suggestedType = 'fixed_income';
            r.suggestedFlowType = 'income';
            r.suggestedFlowNature = 'fixed';
            r.suggestedCategory = seriesCategory;
            r.classificationSource = 'recurring_series';
            r.classificationConfidence = confidenceScore;

            const parts = [`Fixed income (${occCount}/${coveredMonthsCount} months)`];
            if (stepChange && r.statementMonth >= stepChange.effectiveMonth) {
              parts.push(`salary raise ₹${stepChange.previousAmount} -> ₹${stepChange.newAmount} (+${stepChange.changePct}%)`);
            }
            if (lateMonthSet.has(r.statementMonth)) {
              const lateInfo = lateOccurrences.find((l) => l.month === r.statementMonth);
              parts.push(`late credit outlier (+${lateInfo.delayDays}d vs usual day ${expectedDay})`);
            }
            r.classificationReason = clampReason(parts.join('; '));
            r.needsReview = r.duplicateStatus === 'potential_manual_duplicate';
          } else {
            // Below threshold -> mark needs confirmation, NEVER silently promote to fixed_income
            r.suggestedType = 'additional_income';
            r.suggestedFlowType = 'income';
            r.suggestedFlowNature = 'additional';
            r.suggestedCategory = seriesCategory;
            r.classificationSource = 'recurring_series';
            r.classificationConfidence = confidenceScore;
            r.classificationReason = clampReason(
              `Recurring credit candidate (${gapReasons.join(', ')}) — needs confirmation`
            );
            r.needsReview = true;
          }
          r.decidedByEarlyPass = true;
          propagateSeriesDecision(r);
        }
      }

      // ---- 3B: Fixed Expense & Variable-Amount Recurring Bills (per bank account) ----
      const feCandidateGroups = new Map();
      for (const r of acctRows) {
        if (r.direction !== 'debit' || r.decidedByEarlyPass) continue;
        if (!feCandidateGroups.has(r.counterpartyMatchKey)) {
          feCandidateGroups.set(r.counterpartyMatchKey, []);
        }
        feCandidateGroups.get(r.counterpartyMatchKey).push(r);
      }

      for (const [matchKey, groupRows] of feCandidateGroups.entries()) {
        const existingSeries = existingSeriesByKey.get(`${acctKey}|fixed_expense|${matchKey}`);
        const normMerchant = existingSeries?.normalized_merchant || groupRows[0].normalizedCounterparty;
        if (existingSeries?.review_status === 'rejected') {
          continue;
        }
        const isUserConfirmed = existingSeries?.review_status === 'confirmed';

        const sortedRows = [...groupRows].sort((a, b) =>
          a.txnDate < b.txnDate ? -1 : a.txnDate > b.txnDate ? 1 : a.rowIndex - b.rowIndex
        );
        const cadenceInfo = analyzeDebitCadence(sortedRows);
        if (!cadenceInfo && !isUserConfirmed) {
          continue;
        }

        const effectiveCadence = cadenceInfo?.cadence || existingSeries?.cadence || 'monthly';
        const hasMandate = Boolean(cadenceInfo?.hasMandateChannel);
        const isUtility = Boolean(cadenceInfo?.isUtility);
        const monthsSeen = Array.from(new Set(sortedRows.map((r) => r.statementMonth).filter(Boolean))).sort();
        const amounts = sortedRows.map((r) => r.amountPaise);
        const medAmt = medianBigInt(amounts);
        const minAmt = amounts.reduce((a, b) => (a < b ? a : b), amounts[0]);
        const maxAmt = amounts.reduce((a, b) => (a > b ? a : b), amounts[0]);
        const spreadRatio = medAmt > 0n ? Number(((maxAmt - minAmt) * 10000n) / medAmt) / 10000 : 0;

        const isStable = spreadRatio <= feCfg.stableAmountToleranceRatio;
        const priceChange =
          detectStepChange(sortedRows, {
            minBefore: feCfg.stepChangeMinMonthsBefore,
            minAfter: feCfg.stepChangeMinMonthsAfter,
            minDeltaRatio: feCfg.stepChangeMinDeltaRatio,
            withinRatio: isStable ? feCfg.stepChangePlateauToleranceRatio : feCfg.stableAmountToleranceRatio,
          });

        let amountVariability = 'stable';
        let qualifiesFixedOrBill = false;

        if (isStable || priceChange) {
          amountVariability = 'stable';
          qualifiesFixedOrBill =
            isUserConfirmed ||
            sortedRows.length >= 2 ||
            hasMandate;
        } else if (isUtility && sortedRows.length >= 2) {
          amountVariability = 'variable_amount';
          qualifiesFixedOrBill = true;
        } else if (hasMandate) {
          amountVariability = isUtility ? 'variable_amount' : 'stable';
          qualifiesFixedOrBill = true;
        } else if (isUserConfirmed) {
          amountVariability = spreadRatio > feCfg.variableAmountMinSpreadRatio ? 'variable_amount' : 'stable';
          qualifiesFixedOrBill = true;
        }

        if (!qualifiesFixedOrBill) {
          continue;
        }

        const expectedDay = medianNumber(sortedRows.map((r) => Number(r.txnDate.slice(8, 10))));
        const seriesCategory = existingSeries?.category || inferExpenseCategory(sortedRows[0]);
        const seriesExpectedAmt = paiseToDecimalString(priceChange ? priceChange.newAmountPaise : medAmt);
        const reviewStatus = isUserConfirmed ? 'confirmed' : 'detected';

        const seriesMetadata = {
          coveredMonthsCount,
          cadence: effectiveCadence,
          hasMandateChannel: hasMandate,
          isVariableBill: amountVariability === 'variable_amount',
          priceChange: priceChange
            ? {
                previousAmount: priceChange.previousAmount,
                newAmount: priceChange.newAmount,
                effectiveMonth: priceChange.effectiveMonth,
                changePct: priceChange.changePct,
              }
            : null,
        };

        const confidenceScore =
          amountVariability === 'variable_amount'
            ? CLASSIFICATION_THRESHOLDS.confidence.fixedExpenseVariableBill
            : hasMandate
            ? CLASSIFICATION_THRESHOLDS.confidence.fixedExpenseMandate
            : CLASSIFICATION_THRESHOLDS.confidence.fixedExpenseStable;

        const upsertSeriesRes = await client.query(
          `INSERT INTO recurring_series (
             user_id, bank_account_id, series_kind, normalized_merchant, display_name,
             category, expected_amount, amount_tolerance_pct, cadence, expected_day_of_month,
             occurrence_count, months_seen, confidence_score, detection_source,
             is_user_confirmed, is_active, last_seen_date,
             review_status, amount_variability, metadata
           )
           VALUES (
             $1, $2, 'fixed_expense', $3, $4,
             $5, $6, $7, $8, $9,
             $10, $11::text[], $12, 'statement_analyzer',
             $13, TRUE, $14,
             $15, $16, $17::jsonb
           )
           ON CONFLICT (user_id, COALESCE(bank_account_id, '00000000-0000-0000-0000-000000000000'::uuid), series_kind, normalized_merchant)
           DO UPDATE SET
             display_name = EXCLUDED.display_name,
             category = CASE WHEN recurring_series.review_status = 'confirmed' THEN recurring_series.category ELSE EXCLUDED.category END,
             expected_amount = EXCLUDED.expected_amount,
             cadence = EXCLUDED.cadence,
             expected_day_of_month = EXCLUDED.expected_day_of_month,
             occurrence_count = EXCLUDED.occurrence_count,
             months_seen = EXCLUDED.months_seen,
             confidence_score = EXCLUDED.confidence_score,
             last_seen_date = EXCLUDED.last_seen_date,
             review_status = CASE
               WHEN recurring_series.review_status IN ('confirmed', 'rejected') THEN recurring_series.review_status
               ELSE EXCLUDED.review_status
             END,
             amount_variability = EXCLUDED.amount_variability,
             is_active = TRUE,
             metadata = EXCLUDED.metadata,
             updated_at = NOW()
           RETURNING *;`,
          [
            userId,
            realBankAccountId,
            normMerchant.slice(0, 160),
            sortedRows[0].counterpartyDisplay.slice(0, 160),
            seriesCategory,
            seriesExpectedAmt,
            Number((feCfg.stableAmountToleranceRatio * 100).toFixed(2)),
            effectiveCadence,
            expectedDay,
            sortedRows.length,
            monthsSeen,
            confidenceScore.toFixed(3),
            isUserConfirmed,
            sortedRows[sortedRows.length - 1].txnDate,
            reviewStatus,
            amountVariability,
            JSON.stringify(seriesMetadata),
          ]
        );
        const savedSeries = upsertSeriesRes.rows[0];
        upsertedSeriesRecords.push(savedSeries);

        for (const r of sortedRows) {
          r.recurringSeriesId = savedSeries.id;
          if (amountVariability === 'variable_amount') {
            r.suggestedType = 'bill';
            r.suggestedFlowType = 'bill';
            r.suggestedFlowNature = 'fixed';
            r.suggestedCategory = seriesCategory;
            r.classificationSource = 'recurring_series';
            r.classificationConfidence = confidenceScore;
            r.classificationReason = clampReason(
              `Fixed, variable amount (${effectiveCadence} ${seriesCategory}, ${sortedRows.length} occurrences)`
            );
          } else {
            r.suggestedType = 'fixed_expense';
            r.suggestedFlowType = 'expense';
            r.suggestedFlowNature = 'fixed';
            r.suggestedCategory = seriesCategory;
            r.classificationSource = 'recurring_series';
            r.classificationConfidence = confidenceScore;
            if (priceChange) {
              const verb = priceChange.changePct > 0 ? 'price increase' : 'price change';
              r.classificationReason = clampReason(
                `Fixed ${effectiveCadence} ${seriesCategory}; ${verb} ₹${priceChange.previousAmount} -> ₹${priceChange.newAmount} from ${priceChange.effectiveMonth} (${priceChange.changePct > 0 ? '+' : ''}${priceChange.changePct}%)`
              );
            } else if (hasMandate) {
              r.classificationReason = clampReason(
                `Fixed commitment via ${r.detectedChannel} mandate (${seriesCategory})`
              );
            } else {
              r.classificationReason = clampReason(
                `Fixed ${effectiveCadence} expense (${sortedRows.length} occurrences, ${seriesCategory})`
              );
            }
          }
          r.needsReview = r.duplicateStatus === 'potential_manual_duplicate';
          r.decidedByEarlyPass = true;
          propagateSeriesDecision(r);
        }
      }
    }

    // -----------------------------------------------------------------------
    // Pass 4: Deterministic Merchant Dictionary, Regex Rules & Uncategorised
    // -----------------------------------------------------------------------
    for (const r of workingRows) {
      if (r.decidedByEarlyPass) continue;

      if (r.direction === 'credit') {
        r.suggestedType = 'additional_income';
        r.suggestedFlowType = 'income';
        r.suggestedFlowNature = 'additional';

        if (EXCLUSION_PATTERNS.bonusRegex.test(r.rawDescription)) {
          r.suggestedCategory = 'Payroll & Salaries';
          r.classificationSource = 'regex_rule';
          r.classificationConfidence = CLASSIFICATION_THRESHOLDS.confidence.merchantDictionary;
          r.classificationReason = 'Bonus / variable payout classified as Additional Income';
          r.needsReview = r.duplicateStatus === 'potential_manual_duplicate';
          r.recurringSeriesId = null;
          continue;
        }
        if (isFriendRepaymentCredit(r)) {
          r.suggestedCategory = 'General';
          r.classificationSource = 'regex_rule';
          r.classificationConfidence = CLASSIFICATION_THRESHOLDS.confidence.regexRule;
          r.classificationReason = 'Friend repayment / P2P credit — excluded from fixed income; verify';
          r.needsReview = true;
          r.recurringSeriesId = null;
          continue;
        }
        if (EXCLUSION_PATTERNS.loanDisbursalRegex.test(r.rawDescription)) {
          r.suggestedCategory = 'Legal & Compliance';
          r.classificationSource = 'regex_rule';
          r.classificationConfidence = CLASSIFICATION_THRESHOLDS.confidence.regexRule;
          r.classificationReason = 'Loan disbursal credit — excluded from fixed income; verify';
          r.needsReview = true;
          r.recurringSeriesId = null;
          continue;
        }

        const dictMatch = matchMerchantDictionaryAndRegex(r);
        if (dictMatch) {
          r.suggestedCategory = dictMatch.category;
          r.classificationSource = dictMatch.source;
          r.classificationConfidence = dictMatch.confidence;
          r.classificationReason = `Matched deterministic rule -> ${dictMatch.category}`;
          r.needsReview = r.duplicateStatus === 'potential_manual_duplicate';
        } else {
          r.suggestedCategory = 'Uncategorised';
          r.classificationSource = 'uncategorised';
          r.classificationConfidence = CLASSIFICATION_THRESHOLDS.confidence.uncategorised;
          r.classificationReason = 'No deterministic rule match found — needs review';
          r.needsReview = true;
        }
        r.recurringSeriesId = null;
        continue;
      }

      // Debit fallback
      const rawNoDomainForUtility = stripVpaDomainsFromText(r.rawDescription);
      const utilityEntry = MERCHANT_DICTIONARY.find((e) => e.category === 'Utilities & Bills');
      const vpaUtilityMatch = Boolean(
        r.vpaLocal && utilityEntry && utilityEntry.vpaLocalRegex && utilityEntry.vpaLocalRegex.test(r.vpaLocal)
      );
      if (
        EXPENSE_KIND_PATTERNS.utilityBillRegex.test(`${r.normalizedCounterparty} ${rawNoDomainForUtility}`) ||
        vpaUtilityMatch
      ) {
        r.suggestedType = 'bill';
        r.suggestedFlowType = 'bill';
        r.suggestedFlowNature = 'fixed';
        r.suggestedCategory = 'Utilities & Bills';
        r.classificationSource = 'regex_rule';
        r.classificationConfidence = CLASSIFICATION_THRESHOLDS.confidence.regexRule;
        r.classificationReason = 'Utility / telecom bill payment (Utilities & Bills)';
        r.needsReview = r.duplicateStatus === 'potential_manual_duplicate';
        r.recurringSeriesId = null;
        continue;
      }

      r.suggestedType = 'additional_expense';
      r.suggestedFlowType = 'expense';
      r.suggestedFlowNature = 'additional';

      const dictMatch = matchMerchantDictionaryAndRegex(r);
      if (dictMatch) {
        r.suggestedCategory = dictMatch.category;
        r.classificationSource = dictMatch.source;
        r.classificationConfidence = dictMatch.confidence;
        r.classificationReason = `Matched deterministic rule -> ${dictMatch.category}`;
        r.needsReview = r.duplicateStatus === 'potential_manual_duplicate';
      } else {
        r.suggestedCategory = 'Uncategorised';
        r.classificationSource = 'uncategorised';
        r.classificationConfidence = CLASSIFICATION_THRESHOLDS.confidence.uncategorised;
        r.classificationReason = 'No deterministic rule match found — needs review';
        r.needsReview = true;
      }
      r.recurringSeriesId = null;
    }

    // Sync linked refund category from matched original debit (after Pass 4 assigned categories)
    const rowById = new Map(workingRows.map((wr) => [wr.id, wr]));
    for (const r of workingRows) {
      if (r.suggestedType === 'refund' && r.refundOfExtractedRowId) {
        const orig = rowById.get(r.refundOfExtractedRowId);
        if (orig && orig.suggestedCategory && orig.suggestedCategory !== 'Uncategorised') {
          r.suggestedCategory = orig.suggestedCategory;
        }
      }
    }

    // -----------------------------------------------------------------------
    // Pass 5: Persist updates to unposted, non-user-edited extracted_rows
    //         (target statement + refresh other unposted statements in user scope)
    // -----------------------------------------------------------------------
    for (const r of workingRows) {
      // Never modify posted rows
      if (r.postedSegregationId !== null) continue;

      if (r.isUserEdited) {
        await client.query(
          `UPDATE extracted_rows
           SET detected_channel = COALESCE(detected_channel, $3),
               normalized_counterparty = COALESCE(normalized_counterparty, $4),
               counterparty_display = COALESCE(counterparty_display, $5),
               counterparty_key = COALESCE(counterparty_key, $6),
               vpa_handle = COALESCE(vpa_handle, $7),
               bank_reference = COALESCE(bank_reference, $8),
               updated_at = NOW()
           WHERE id = $1 AND user_id = $2;`,
          [
            r.id,
            userId,
            r.detectedChannel,
            r.normalizedCounterparty,
            r.counterpartyDisplay,
            r.counterpartyKey,
            r.vpaHandle,
            r.bankReference,
          ]
        );
        continue;
      }

      await client.query(
        `UPDATE extracted_rows
         SET detected_channel = $3,
             normalized_counterparty = $4,
             counterparty_display = $5,
             counterparty_key = $6,
             vpa_handle = $7,
             bank_reference = $8,
             suggested_type = $9,
             suggested_flow_type = $10,
             suggested_flow_nature = $11,
             suggested_category = $12,
             classification_source = $13,
             classification_confidence = $14,
             classification_reason = $15,
             recurring_series_id = $16,
             needs_review = $17,
             refund_of_extracted_row_id = $18,
             applied_rule_id = $19,
             updated_at = NOW()
         WHERE id = $1 AND user_id = $2;`,
        [
          r.id,
          userId,
          r.detectedChannel,
          r.normalizedCounterparty,
          r.counterpartyDisplay,
          r.counterpartyKey,
          r.vpaHandle,
          r.bankReference,
          r.suggestedType,
          r.suggestedFlowType,
          r.suggestedFlowNature,
          r.suggestedCategory,
          r.classificationSource,
          r.classificationConfidence !== null ? r.classificationConfidence.toFixed(3) : null,
          clampReason(r.classificationReason),
          r.recurringSeriesId,
          Boolean(r.needsReview),
          r.refundOfExtractedRowId,
          r.appliedRuleId || null,
        ]
      );
    }

    // Update classified_at and classification_summary on target statement (and any classified unposted statements)
    const stmtIdsToStamp = new Set(workingRows.filter((r) => r.postedSegregationId === null).map((r) => r.statementFileId));
    stmtIdsToStamp.add(validStmtId);

    for (const sid of stmtIdsToStamp) {
      const sRows = workingRows.filter((r) => r.statementFileId === sid);
      const summary = buildStatementClassificationSummary(sRows);
      await client.query(
        `UPDATE statement_files
         SET classified_at = COALESCE(classified_at, NOW()),
             classification_summary = $3::jsonb,
             updated_at = NOW()
         WHERE id = $1 AND user_id = $2;`,
        [sid, userId, JSON.stringify(summary)]
      );
    }

    // Also stamp classified_at = NOW() specifically on target statement even if already stamped previously
    const targetSummary = buildStatementClassificationSummary(
      workingRows.filter((r) => r.statementFileId === validStmtId)
    );
    await client.query(
      `UPDATE statement_files
       SET classified_at = NOW(),
           classification_summary = $3::jsonb,
           updated_at = NOW()
       WHERE id = $1 AND user_id = $2;`,
      [validStmtId, userId, JSON.stringify(targetSummary)]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  // Return refreshed preview via statementExtraction service (lazy require to avoid circular top-level load)
  const { getStatementPreviewForUser } = require('./statementExtraction.service');
  return getStatementPreviewForUser(userId, validStmtId);
}

function buildStatementClassificationSummary(rows) {
  const countsByFlow = {
    fixed_income: 0,
    additional_income: 0,
    fixed_expense: 0,
    additional_expense: 0,
    bill: 0,
    self_transfer: 0,
    refund: 0,
    investment: 0,
    cc_bill_payment: 0,
  };
  let needsReviewCount = 0;
  let uncategorisedCount = 0;

  for (const r of rows) {
    if (r.suggestedType && Object.prototype.hasOwnProperty.call(countsByFlow, r.suggestedType)) {
      countsByFlow[r.suggestedType]++;
    }
    if (r.needsReview) needsReviewCount++;
    if (r.suggestedCategory === 'Uncategorised') uncategorisedCount++;
  }

  return {
    totalRows: rows.length,
    needsReviewCount,
    uncategorisedCount,
    countsByFlow,
  };
}

/**
 * Inline edit of an extracted row during review (Phase 4A, no segregation writes).
 * Saving a category_rule ("Apply to similar rows") requires BOTH applyToSimilar=true AND confirmSaveRule=true.
 */
async function updateExtractedRowClassificationForUser(userId, statementId, rowId, payload = {}) {
  const validStmtId = assertUuid(statementId, 'statement ID');
  const validRowId = assertUuid(rowId, 'row ID');

  const client = await pool.connect();
  let updatedSimilarCount = 0;
  let savedRule = null;

  try {
    await client.query('BEGIN');

    const rowRes = await client.query(
      `SELECT er.*, sf.status AS stmt_status
       FROM extracted_rows er
       INNER JOIN statement_files sf
         ON sf.id = er.statement_file_id AND sf.user_id = er.user_id
       WHERE er.id = $1 AND er.statement_file_id = $2 AND er.user_id = $3;`,
      [validRowId, validStmtId, userId]
    );
    if (rowRes.rows.length === 0) {
      throw new StatementClassificationError('ROW_NOT_FOUND', 'Extracted row not found.', 404);
    }
    const row = rowRes.rows[0];
    if (row.stmt_status === 'confirmed' || row.stmt_status === 'posted') {
      throw new StatementClassificationError(
        'STATEMENT_ALREADY_CONFIRMED',
        'Cannot edit rows on a statement that has already been confirmed or posted.',
        409
      );
    }
    if (row.posted_segregation_id !== null) {
      throw new StatementClassificationError(
        'ROW_ALREADY_POSTED',
        'Cannot edit classification after transaction has been posted.',
        409
      );
    }

    if (payload.isSkipped === true) {
      await client.query(
        `UPDATE extracted_rows
         SET is_skipped = TRUE,
             skipped_at = NOW(),
             is_included = FALSE,
             needs_review = TRUE,
             updated_at = NOW()
         WHERE id = $1 AND statement_file_id = $2 AND user_id = $3;`,
        [validRowId, validStmtId, userId]
      );
      await client.query('COMMIT');
      const { getStatementPreviewForUser } = require('./statementExtraction.service');
      const preview = await getStatementPreviewForUser(userId, validStmtId);
      return { preview, updatedSimilarCount: 0, savedRule: null };
    }

    const effectiveSuggestedType =
      payload.suggestedType || payload.suggestedFlowType ? payload.suggestedType : row.suggested_type;
    const effectiveFlowType =
      payload.suggestedType || payload.suggestedFlowType ? payload.suggestedFlowType : row.suggested_flow_type;
    const effectiveFlowNature =
      payload.suggestedType || payload.suggestedFlowType || payload.suggestedFlowNature
        ? payload.suggestedFlowNature
        : row.suggested_flow_nature;

    const nextFlow = resolveFlowTuple({
      suggestedType: effectiveSuggestedType,
      flowType: effectiveFlowType,
      flowNature: effectiveFlowNature,
      direction: row.direction,
    });

    let nextCategory =
      typeof payload.suggestedCategory === 'string' && payload.suggestedCategory.trim()
        ? payload.suggestedCategory.trim().slice(0, 100)
        : row.suggested_category || 'General';

    if (
      (row.detected_channel === 'ATM' || SPECIAL_FLOW_PATTERNS.cashWithdrawalRegex.test(row.raw_description || '')) &&
      (nextCategory === 'General' || nextCategory === 'Uncategorised')
    ) {
      nextCategory = 'Cash Withdrawal';
    }

    const unskippingOnly =
      payload.isSkipped === false &&
      !payload.confirmRow &&
      !payload.suggestedType &&
      !payload.suggestedFlowType &&
      !payload.suggestedCategory;

    const hasExplicitTypeEdit = Boolean(
      payload.suggestedType || payload.suggestedFlowType || payload.suggestedFlowNature
    );
    const hasExplicitCategoryEdit =
      typeof payload.suggestedCategory === 'string' && payload.suggestedCategory.trim().length > 0;
    const typeChanged = hasExplicitTypeEdit && nextFlow.suggestedType !== row.suggested_type;
    const categoryChanged =
      hasExplicitCategoryEdit && nextCategory !== (row.suggested_category || 'General');
    const isUserClassificationEdit = payload.confirmRow
      ? typeChanged || categoryChanged
      : hasExplicitTypeEdit || hasExplicitCategoryEdit;

    const nextIncluded =
      typeof payload.isIncluded === 'boolean'
        ? payload.isIncluded
        : payload.isSkipped === false || payload.confirmRow
        ? row.duplicate_status !== 'exact_statement_duplicate'
        : Boolean(row.is_included);
    const nextNeedsReview =
      typeof payload.needsReview === 'boolean'
        ? payload.needsReview
        : unskippingOnly
        ? Boolean(row.needs_review)
        : false;
    const nextIsUserEdited = unskippingOnly
      ? Boolean(row.is_user_edited)
      : isUserClassificationEdit
      ? true
      : Boolean(row.is_user_edited);
    const nextReason = unskippingOnly
      ? row.classification_reason
      : payload.confirmRow && !isUserClassificationEdit
      ? 'Confirmed by user during review'
      : 'Edited by user during review';

    const cpInfo = extractAndNormalizeCounterparty(
      row.raw_description,
      row.clean_merchant,
      row.detected_channel || detectChannel(row.raw_description)
    );
    const effectiveCounterparty = row.normalized_counterparty || cpInfo.normalizedCounterparty;
    const effectiveDisplay = row.counterparty_display || cpInfo.counterpartyDisplay;
    const effectiveKey = row.counterparty_key || cpInfo.counterpartyKey;
    const effectiveVpaHandle = row.vpa_handle || cpInfo.vpaHandle;

    const applyToSimilar = Boolean(payload.applyToSimilar);
    const confirmSaveRule = Boolean(payload.confirmSaveRule);

    if (applyToSimilar && !confirmSaveRule) {
      throw new StatementClassificationError(
        'RULE_CONFIRMATION_REQUIRED',
        'Explicit user confirmation (confirmSaveRule: true) is required before saving a category rule and applying to similar rows.',
        400
      );
    }

    await client.query(
      `UPDATE extracted_rows
       SET suggested_type = $4,
           suggested_flow_type = $5,
           suggested_flow_nature = $6,
           suggested_category = $7,
           classification_source = CASE WHEN $11 THEN 'user_edited' ELSE classification_source END,
           classification_confidence = CASE WHEN $11 THEN 1.000 ELSE classification_confidence END,
           classification_reason = $12,
           is_user_edited = $11,
           is_skipped = FALSE,
           skipped_at = NULL,
           is_included = $8,
           needs_review = $9,
           normalized_counterparty = COALESCE(normalized_counterparty, $10),
           counterparty_display = COALESCE(counterparty_display, $13),
           counterparty_key = COALESCE(counterparty_key, $14),
           vpa_handle = COALESCE(vpa_handle, $15),
           applied_rule_id = CASE WHEN $11 THEN NULL ELSE applied_rule_id END,
           updated_at = NOW()
       WHERE id = $1 AND statement_file_id = $2 AND user_id = $3;`,
      [
        validRowId,
        validStmtId,
        userId,
        nextFlow.suggestedType,
        nextFlow.suggestedFlowType,
        nextFlow.suggestedFlowNature,
        nextCategory,
        nextIncluded,
        nextNeedsReview,
        effectiveCounterparty,
        nextIsUserEdited,
        nextReason,
        effectiveDisplay,
        effectiveKey,
        effectiveVpaHandle,
      ]
    );

    const affectedStmtIds = new Set([validStmtId]);

    // Optional group bulk apply within the same statement (without creating a rule when applyToSimilar is false)
    if (Array.isArray(payload.applyToRowIds) && payload.applyToRowIds.length > 0 && !applyToSimilar) {
      const validExtraIds = payload.applyToRowIds
        .filter((id) => typeof id === 'string' && UUID_REGEX.test(id.trim()) && id.trim() !== validRowId)
        .map((id) => id.trim());
      if (validExtraIds.length > 0) {
        const bulkRes = await client.query(
          `UPDATE extracted_rows
           SET suggested_type = $4,
               suggested_flow_type = $5,
               suggested_flow_nature = $6,
               suggested_category = $7,
               classification_source = 'user_edited',
               classification_confidence = 1.000,
               classification_reason = 'Edited as payee group during review',
               is_user_edited = TRUE,
               is_skipped = FALSE,
               skipped_at = NULL,
               needs_review = FALSE,
               applied_rule_id = NULL,
               updated_at = NOW()
           WHERE user_id = $1
             AND statement_file_id = $2
             AND id = ANY($3::uuid[])
             AND posted_segregation_id IS NULL;`,
          [
            userId,
            validStmtId,
            validExtraIds,
            nextFlow.suggestedType,
            nextFlow.suggestedFlowType,
            nextFlow.suggestedFlowNature,
            nextCategory,
          ]
        );
        updatedSimilarCount += bulkRes.rowCount;
      }
    }

    if (applyToSimilar && confirmSaveRule) {
      const validPatternTypes = new Set([
        'exact_merchant',
        'token_contains',
        'regex_safe',
        'counterparty_key',
        'vpa_handle',
      ]);
      let patternType;
      let patternValue;
      if (validPatternTypes.has(payload.rulePatternType) && typeof payload.rulePatternValue === 'string' && payload.rulePatternValue.trim()) {
        patternType = payload.rulePatternType;
        patternValue = payload.rulePatternValue.trim().slice(0, 200);
      } else if (cpInfo.isPhonePayee) {
        patternType = 'counterparty_key';
        patternValue = effectiveKey.slice(0, 200);
      } else if (!cpInfo.hasNamedPayee && effectiveVpaHandle) {
        patternType = 'vpa_handle';
        patternValue = effectiveVpaHandle.slice(0, 200);
      } else {
        patternType = 'counterparty_key';
        patternValue = effectiveKey.slice(0, 200);
      }

      const displayLabel =
        typeof payload.displayLabel === 'string' && payload.displayLabel.trim()
          ? payload.displayLabel.trim().slice(0, 160)
          : effectiveDisplay.slice(0, 160);

      const ruleDirection = ['credit', 'debit', 'both'].includes(payload.ruleDirection)
        ? payload.ruleDirection
        : row.direction || 'both';

      const ruleRes = await client.query(
        `INSERT INTO category_rules (
           user_id, pattern_type, pattern_value, display_label, direction,
           assigned_category, assigned_type, hit_count, is_active
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, 1, TRUE)
         ON CONFLICT (user_id, pattern_type, LOWER(pattern_value), direction)
         DO UPDATE SET
           display_label = COALESCE(NULLIF(EXCLUDED.display_label, ''), category_rules.display_label),
           assigned_category = EXCLUDED.assigned_category,
           assigned_type = EXCLUDED.assigned_type,
           hit_count = category_rules.hit_count + 1,
           is_active = TRUE,
           updated_at = NOW()
         RETURNING *;`,
        [userId, patternType, patternValue, displayLabel, ruleDirection, nextCategory, nextFlow.suggestedType]
      );
      savedRule = ruleRes.rows[0];

      // Apply immediately to ALL unposted, non-user-edited similar rows across ALL statements of this user
      const simRowsRes = await client.query(
        `SELECT id, statement_file_id, raw_description, clean_merchant, detected_channel,
                normalized_counterparty, counterparty_display, counterparty_key, vpa_handle, direction
         FROM extracted_rows
         WHERE user_id = $1
           AND id <> $2
           AND posted_segregation_id IS NULL
           AND is_user_edited = FALSE;`,
        [userId, validRowId]
      );

      for (const sr of simRowsRes.rows) {
        const srChannel = sr.detected_channel || detectChannel(sr.raw_description);
        const srCp = extractAndNormalizeCounterparty(sr.raw_description, sr.clean_merchant, srChannel);
        const srNorm = sr.normalized_counterparty || srCp.normalizedCounterparty;
        const srDisplay = sr.counterparty_display || srCp.counterpartyDisplay;
        const srKey = sr.counterparty_key || srCp.counterpartyKey;
        const srVpa = sr.vpa_handle || srCp.vpaHandle;

        const simRowObj = {
          normalizedCounterparty: srNorm,
          counterpartyKey: srKey,
          vpaHandle: srVpa,
          cleanMerchant: sr.clean_merchant,
          rawDescription: sr.raw_description,
          direction: sr.direction,
        };
        if (matchUserCategoryRule(simRowObj, [savedRule])) {
          await client.query(
            `UPDATE extracted_rows
             SET suggested_type = $3,
                 suggested_flow_type = $4,
                 suggested_flow_nature = $5,
                 suggested_category = $6,
                 classification_source = 'category_rule',
                 classification_confidence = $7,
                 classification_reason = $8,
                 applied_rule_id = $9,
                 normalized_counterparty = COALESCE(normalized_counterparty, $10),
                 counterparty_display = COALESCE(counterparty_display, $11),
                 counterparty_key = COALESCE(counterparty_key, $12),
                 vpa_handle = COALESCE(vpa_handle, $13),
                 needs_review = FALSE,
                 updated_at = NOW()
             WHERE id = $1 AND user_id = $2;`,
            [
              sr.id,
              userId,
              nextFlow.suggestedType,
              nextFlow.suggestedFlowType,
              nextFlow.suggestedFlowNature,
              nextCategory,
              CLASSIFICATION_THRESHOLDS.confidence.categoryRule.toFixed(3),
              clampReason(`Applied confirmed rule "${displayLabel}" -> ${nextCategory}`),
              savedRule.id,
              srNorm,
              srDisplay,
              srKey,
              srVpa,
            ]
          );
          affectedStmtIds.add(sr.statement_file_id);
          updatedSimilarCount++;
        }
      }
    }

    // Refresh classification_summary on all affected statements
    for (const sid of affectedStmtIds) {
      await refreshStatementClassificationSummary(client, userId, sid);
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  const { getStatementPreviewForUser } = require('./statementExtraction.service');
  const preview = await getStatementPreviewForUser(userId, validStmtId);
  return {
    preview,
    updatedSimilarCount,
    savedRule: savedRule ? formatCategoryRuleForApi(savedRule) : null,
  };
}

/**
 * Bulk confirm or skip unposted extracted rows for a statement in a single SQL UPDATE.
 * Supports optional rowIds array to scope the bulk action to currently filtered rows.
 */
async function bulkUpdateExtractedRowsForUser(userId, statementId, { action, rowIds } = {}) {
  const validStmtId = assertUuid(statementId, 'statement ID');
  const normalizedAction = String(action || '').trim().toLowerCase();
  if (normalizedAction !== 'confirm' && normalizedAction !== 'skip') {
    throw new StatementClassificationError(
      'INVALID_ACTION',
      'Bulk action must be "confirm" or "skip".',
      400
    );
  }

  let scopedRowIds = null;
  if (Array.isArray(rowIds)) {
    if (rowIds.length === 0) {
      const { getStatementPreviewForUser } = require('./statementExtraction.service');
      const preview = await getStatementPreviewForUser(userId, validStmtId);
      return { action: normalizedAction, updatedCount: 0, preview };
    }
    scopedRowIds = rowIds
      .filter((id) => typeof id === 'string' && UUID_REGEX.test(id.trim()))
      .map((id) => id.trim());
    if (scopedRowIds.length === 0) {
      throw new StatementClassificationError('INVALID_ROW_IDS', 'No valid row IDs provided.', 400);
    }
  }

  const client = await pool.connect();
  let updatedCount = 0;

  try {
    await client.query('BEGIN');

    const stmtRes = await client.query(
      `SELECT id, status
       FROM statement_files
       WHERE id = $1 AND user_id = $2;`,
      [validStmtId, userId]
    );
    if (stmtRes.rows.length === 0) {
      throw new StatementClassificationError('STATEMENT_NOT_FOUND', 'Statement not found.', 404);
    }
    if (stmtRes.rows[0].status === 'confirmed' || stmtRes.rows[0].status === 'posted') {
      throw new StatementClassificationError(
        'STATEMENT_ALREADY_CONFIRMED',
        'Cannot modify rows on a statement that has already been confirmed or posted.',
        409
      );
    }

    const scopeClause = scopedRowIds ? ' AND id = ANY($3::uuid[])' : '';
    const params = scopedRowIds ? [validStmtId, userId, scopedRowIds] : [validStmtId, userId];

    if (normalizedAction === 'confirm') {
      const updRes = await client.query(
        `UPDATE extracted_rows
         SET is_skipped = FALSE,
             skipped_at = NULL,
             is_included = CASE
               WHEN duplicate_status = 'exact_statement_duplicate' THEN FALSE
               ELSE TRUE
             END,
             needs_review = FALSE,
             accuracy_status = CASE
               WHEN txn_date IS NOT NULL
                AND amount_paise IS NOT NULL
                AND direction IN ('credit', 'debit')
                 THEN 'passed'
               ELSE accuracy_status
             END,
             classification_reason = CASE
               WHEN classification_reason IS NULL
                 OR classification_reason = ''
                 OR needs_review = TRUE
                 OR is_skipped = TRUE
                 THEN 'Confirmed by user during bulk review'
               ELSE classification_reason
             END,
             updated_at = NOW()
         WHERE statement_file_id = $1
           AND user_id = $2
           AND posted_segregation_id IS NULL${scopeClause};`,
        params
      );
      updatedCount = updRes.rowCount || 0;
    } else {
      const updRes = await client.query(
        `UPDATE extracted_rows
         SET is_skipped = TRUE,
             skipped_at = NOW(),
             is_included = FALSE,
             needs_review = TRUE,
             updated_at = NOW()
         WHERE statement_file_id = $1
           AND user_id = $2
           AND posted_segregation_id IS NULL${scopeClause};`,
        params
      );
      updatedCount = updRes.rowCount || 0;
    }

    await refreshStatementClassificationSummary(client, userId, validStmtId);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  const { getStatementPreviewForUser } = require('./statementExtraction.service');
  const preview = await getStatementPreviewForUser(userId, validStmtId);
  return {
    action: normalizedAction,
    updatedCount,
    preview,
  };
}

/**
 * Confirms or rejects a detected / needs_confirmation recurring_series for the user.
 * Updates unposted, non-user-edited extracted_rows linked to this series.
 */
async function respondToRecurringSeriesForUser(userId, seriesId, action) {
  const validSeriesId = assertUuid(seriesId, 'recurring series ID');
  const normalizedAction = String(action || '').toLowerCase();
  if (normalizedAction !== 'confirm' && normalizedAction !== 'reject') {
    throw new StatementClassificationError('INVALID_ACTION', 'Action must be "confirm" or "reject".', 400);
  }

  const client = await pool.connect();
  let updatedSeries;
  let affectedRowsCount = 0;

  try {
    await client.query('BEGIN');

    const seriesRes = await client.query(
      `SELECT *
       FROM recurring_series
       WHERE id = $1 AND user_id = $2;`,
      [validSeriesId, userId]
    );
    if (seriesRes.rows.length === 0) {
      throw new StatementClassificationError('SERIES_NOT_FOUND', 'Recurring series not found.', 404);
    }
    const series = seriesRes.rows[0];

    if (normalizedAction === 'confirm') {
      const upd = await client.query(
        `UPDATE recurring_series
         SET review_status = 'confirmed',
             is_user_confirmed = TRUE,
             is_active = TRUE,
             updated_at = NOW()
         WHERE id = $1 AND user_id = $2
         RETURNING *;`,
        [validSeriesId, userId]
      );
      updatedSeries = upd.rows[0];

      const targetType =
        series.series_kind === 'fixed_income'
          ? 'fixed_income'
          : series.amount_variability === 'variable_amount'
          ? 'bill'
          : 'fixed_expense';
      const flow = deriveFlowTupleFromType(targetType);

      const updRows = await client.query(
        `UPDATE extracted_rows
         SET suggested_type = $3,
             suggested_flow_type = $4,
             suggested_flow_nature = $5,
             suggested_category = $6,
             classification_source = 'recurring_series',
             classification_confidence = 0.960,
             classification_reason = $7,
             needs_review = CASE WHEN duplicate_status = 'potential_manual_duplicate' THEN TRUE ELSE FALSE END,
             updated_at = NOW()
         WHERE user_id = $1
           AND recurring_series_id = $2
           AND posted_segregation_id IS NULL
           AND is_user_edited = FALSE;`,
        [
          userId,
          validSeriesId,
          flow.suggestedType,
          flow.suggestedFlowType,
          flow.suggestedFlowNature,
          series.category,
          clampReason(`Confirmed ${series.series_kind.replace('_', ' ')} series (${series.cadence})`),
        ]
      );
      affectedRowsCount = updRows.rowCount;
    } else {
      const upd = await client.query(
        `UPDATE recurring_series
         SET review_status = 'rejected',
             is_user_confirmed = FALSE,
             is_active = FALSE,
             updated_at = NOW()
         WHERE id = $1 AND user_id = $2
         RETURNING *;`,
        [validSeriesId, userId]
      );
      updatedSeries = upd.rows[0];

      const fallbackType = series.series_kind === 'fixed_income' ? 'additional_income' : 'additional_expense';
      const flow = deriveFlowTupleFromType(fallbackType);

      const updRows = await client.query(
        `UPDATE extracted_rows
         SET suggested_type = $3,
             suggested_flow_type = $4,
             suggested_flow_nature = $5,
             classification_source = 'regex_rule',
             classification_confidence = 0.800,
             classification_reason = 'Recurring series rejected by user — kept as additional',
             recurring_series_id = NULL,
             needs_review = FALSE,
             updated_at = NOW()
         WHERE user_id = $1
           AND recurring_series_id = $2
           AND posted_segregation_id IS NULL
           AND is_user_edited = FALSE;`,
        [userId, validSeriesId, flow.suggestedType, flow.suggestedFlowType, flow.suggestedFlowNature]
      );
      affectedRowsCount = updRows.rowCount;
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  return {
    series: formatRecurringSeriesForPreview(updatedSeries),
    affectedRowsCount,
  };
}

function formatRecurringSeriesForPreview(s) {
  const meta = s.metadata && typeof s.metadata === 'object' ? s.metadata : {};
  return {
    id: s.id,
    bankAccountId: s.bank_account_id || null,
    seriesKind: s.series_kind,
    normalizedMerchant: s.normalized_merchant,
    displayName: s.display_name,
    category: s.category,
    expectedAmount: s.expected_amount !== null && s.expected_amount !== undefined ? String(s.expected_amount) : '0.00',
    cadence: s.cadence,
    expectedDayOfMonth: s.expected_day_of_month !== null ? Number(s.expected_day_of_month) : null,
    occurrenceCount: Number(s.occurrence_count || 0),
    monthsSeen: Array.isArray(s.months_seen) ? s.months_seen : [],
    confidenceScore: s.confidence_score !== null ? String(s.confidence_score) : '0.000',
    isUserConfirmed: Boolean(s.is_user_confirmed),
    reviewStatus: s.review_status || 'detected',
    amountVariability: s.amount_variability || 'stable',
    variabilityLabel: s.amount_variability === 'variable_amount' ? 'Fixed, variable amount' : 'Fixed',
    lastSeenDate: formatPgDate(s.last_seen_date),
    metadata: meta,
  };
}

function formatCategoryRuleForApi(r) {
  return {
    id: r.id,
    patternType: r.pattern_type,
    patternValue: r.pattern_value,
    displayLabel:
      r.display_label ||
      (r.pattern_type === 'counterparty_key' && /^[6-9]\d{9}$|^91[6-9]\d{9}$/.test(r.pattern_value)
        ? `Phone ${r.pattern_value}`
        : r.pattern_type === 'vpa_handle'
        ? r.pattern_value
        : formatCounterpartyTitleCase(r.pattern_value)),
    direction: r.direction,
    assignedCategory: r.assigned_category,
    assignedType: r.assigned_type,
    hitCount: Number(r.hit_count || 1),
    appliedRowCount: r.applied_row_count !== undefined ? Number(r.applied_row_count) : undefined,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

async function refreshStatementClassificationSummary(clientOrPool, userId, statementId) {
  const rowsRes = await clientOrPool.query(
    `SELECT suggested_type, suggested_category, needs_review
     FROM extracted_rows
     WHERE statement_file_id = $1 AND user_id = $2;`,
    [statementId, userId]
  );
  const summary = buildStatementClassificationSummary(
    rowsRes.rows.map((r) => ({
      suggestedType: r.suggested_type,
      suggestedCategory: r.suggested_category,
      needsReview: Boolean(r.needs_review),
    }))
  );
  await clientOrPool.query(
    `UPDATE statement_files
     SET classification_summary = $3::jsonb,
         updated_at = NOW()
     WHERE id = $1 AND user_id = $2;`,
    [statementId, userId, JSON.stringify(summary)]
  );
  return summary;
}

async function listUserCategoryRules(userId, clientOrPool = pool) {
  const res = await clientOrPool.query(
    `SELECT cr.*,
            COUNT(er.id) FILTER (
              WHERE er.posted_segregation_id IS NULL
                AND er.classification_source = 'category_rule'
                AND er.is_user_edited = FALSE
            )::int AS applied_row_count
     FROM category_rules cr
     LEFT JOIN extracted_rows er
       ON er.applied_rule_id = cr.id AND er.user_id = cr.user_id
     WHERE cr.user_id = $1 AND cr.is_active = TRUE
     GROUP BY cr.id
     ORDER BY cr.created_at DESC;`,
    [userId]
  );
  return res.rows.map(formatCategoryRuleForApi);
}

async function deleteUserCategoryRule(userId, ruleId) {
  const validRuleId = assertUuid(ruleId, 'rule ID');
  const client = await pool.connect();
  let revertedRowCount = 0;

  try {
    await client.query('BEGIN');

    const ruleRes = await client.query(
      `SELECT id
       FROM category_rules
       WHERE id = $1 AND user_id = $2;`,
      [validRuleId, userId]
    );
    if (ruleRes.rows.length === 0) {
      throw new StatementClassificationError('RULE_NOT_FOUND', 'Category rule not found.', 404);
    }

    const affectedRes = await client.query(
      `UPDATE extracted_rows
       SET suggested_type = CASE WHEN direction = 'credit' THEN 'additional_income' ELSE 'additional_expense' END,
           suggested_flow_type = CASE WHEN direction = 'credit' THEN 'income' ELSE 'expense' END,
           suggested_flow_nature = 'additional',
           suggested_category = 'Uncategorised',
           classification_source = 'uncategorised',
           classification_confidence = 0.300,
           classification_reason = 'Category rule deleted — returned to Uncategorised for review',
           applied_rule_id = NULL,
           needs_review = TRUE,
           updated_at = NOW()
       WHERE user_id = $1
         AND applied_rule_id = $2
         AND posted_segregation_id IS NULL
         AND is_user_edited = FALSE
         AND classification_source = 'category_rule'
       RETURNING statement_file_id;`,
      [userId, validRuleId]
    );
    revertedRowCount = affectedRes.rowCount;

    await client.query(
      `DELETE FROM category_rules WHERE id = $1 AND user_id = $2;`,
      [validRuleId, userId]
    );

    const affectedStmtIds = Array.from(new Set(affectedRes.rows.map((r) => r.statement_file_id)));
    for (const sid of affectedStmtIds) {
      await refreshStatementClassificationSummary(client, userId, sid);
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  return {
    deletedRuleId: validRuleId,
    revertedRowCount,
  };
}

function buildUncategorisedPayeeGroups(formattedRows) {
  const buckets = new Map();
  for (const r of formattedRows) {
    if (r.isSkipped || r.postedSegregationId !== null) continue;
    if (r.suggestedCategory !== 'Uncategorised') continue;

    const groupKey =
      r.counterpartyKey ||
      (r.vpaHandle ? String(r.vpaHandle).toLowerCase() : null) ||
      buildCounterpartyMatchKey(r.normalizedCounterparty || r.cleanMerchant || 'UNKNOWN');

    if (!buckets.has(groupKey)) {
      buckets.set(groupKey, {
        groupKey,
        displayName: r.counterpartyDisplay || r.normalizedCounterparty || r.cleanMerchant || 'Unknown Transaction',
        vpaHandle: r.vpaHandle || null,
        isPhonePayee: Boolean(r.isPhonePayee),
        directions: new Set(),
        rowCount: 0,
        totalPaise: 0n,
        rowIds: [],
        sampleRowId: r.id,
      });
    }
    const b = buckets.get(groupKey);
    b.rowCount++;
    b.rowIds.push(r.id);
    if (r.direction) b.directions.add(r.direction);
    if (!b.vpaHandle && r.vpaHandle) b.vpaHandle = r.vpaHandle;
    if (r.amountPaise !== null && r.amountPaise !== undefined) {
      b.totalPaise += BigInt(r.amountPaise);
    }
  }

  return Array.from(buckets.values())
    .sort((a, b) => {
      if (b.totalPaise > a.totalPaise) return 1;
      if (b.totalPaise < a.totalPaise) return -1;
      if (b.rowCount !== a.rowCount) return b.rowCount - a.rowCount;
      return a.displayName.localeCompare(b.displayName);
    })
    .map((b) => ({
      groupKey: b.groupKey,
      displayName: b.displayName,
      vpaHandle: b.vpaHandle,
      isPhonePayee: b.isPhonePayee,
      direction: b.directions.size === 1 ? Array.from(b.directions)[0] : 'mixed',
      rowCount: b.rowCount,
      totalAmount: paiseToDecimalString(b.totalPaise),
      rowIds: b.rowIds,
      sampleRowId: b.sampleRowId,
    }));
}

async function getClassificationPreviewContext(clientOrPool, userId, stmtRow, formattedRows) {
  const bankAccountId = stmtRow.bank_account_id || null;

  // Compute account-wide covered months across all non-deleted statements of same bank_account_id
  const [stmtsRes, seriesRes, creditCardState, categoryRules] = await Promise.all([
    clientOrPool.query(
      `SELECT statement_months
       FROM statement_files
       WHERE user_id = $1
         AND COALESCE(bank_account_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE($2::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
         AND status IN ('ready_for_review', 'partially_confirmed', 'confirmed');`,
      [userId, bankAccountId]
    ),
    clientOrPool.query(
      `SELECT *
       FROM recurring_series
       WHERE user_id = $1
         AND COALESCE(bank_account_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE($2::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
       ORDER BY series_kind ASC, expected_amount DESC;`,
      [userId, bankAccountId]
    ),
    loadCreditCardState(clientOrPool, userId),
    listUserCategoryRules(userId, clientOrPool),
  ]);

  const monthSet = new Set();
  for (const st of stmtsRes.rows) {
    for (const m of st.statement_months || []) {
      if (m) monthSet.add(m);
    }
  }
  for (const r of formattedRows) {
    if (r.statementMonth) monthSet.add(r.statementMonth);
  }
  const coveredMonths = Array.from(monthSet).sort();
  const minRequired = CLASSIFICATION_THRESHOLDS.fixedIncome.minMonthsRequired;
  const canDetermineFixedIncome = coveredMonths.length >= minRequired;

  const formattedSeries = seriesRes.rows.map(formatRecurringSeriesForPreview);

  const ccBuckets = new Map();
  for (const r of formattedRows) {
    const isCcRow =
      r.direction === 'debit' &&
      (SPECIAL_FLOW_PATTERNS.ccBillPaymentRegex.test(r.rawDescription || '') ||
        r.suggestedType === 'cc_bill_payment' ||
        r.suggestedCategory === 'Credit Card Bill');
    if (!isCcRow) continue;

    const ccId = extractCreditCardIdentity(r.rawDescription, r.cleanMerchant, null);
    if (!ccBuckets.has(ccId.cardKey)) {
      const flag = creditCardState.flagsByCardKey.get(ccId.cardKey);
      const statementsUploaded = flag
        ? flag.statementsUploaded
        : creditCardState.autoUploadedCardKeys.has(ccId.cardKey);
      ccBuckets.set(ccId.cardKey, {
        cardKey: ccId.cardKey,
        cardLabel: flag?.cardLabel || ccId.cardLabel,
        statementsUploaded,
        rowCount: 0,
        totalPaise: 0n,
      });
    }
    const b = ccBuckets.get(ccId.cardKey);
    b.rowCount++;
    if (r.amountPaise !== null && r.amountPaise !== undefined) {
      b.totalPaise += BigInt(r.amountPaise);
    }
  }

  const creditCards = Array.from(ccBuckets.values())
    .sort((a, b) => a.cardLabel.localeCompare(b.cardLabel))
    .map((b) => ({
      cardKey: b.cardKey,
      cardLabel: b.cardLabel,
      statementsUploaded: b.statementsUploaded,
      rowCount: b.rowCount,
      totalAmount: paiseToDecimalString(b.totalPaise),
    }));

  const uncategorisedGroups = buildUncategorisedPayeeGroups(formattedRows);

  return {
    classificationAvailable: Boolean(stmtRow.classified_at),
    classifiedAt: stmtRow.classified_at || null,
    classificationSummary: stmtRow.classification_summary || buildStatementClassificationSummary(formattedRows),
    canonicalCategories: CANONICAL_CATEGORIES,
    monthCoverage: {
      bankAccountId,
      coveredMonths,
      coveredMonthsCount: coveredMonths.length,
      minMonthsForFixedIncome: minRequired,
    },
    fixedIncomeStatus: {
      canDetermine: canDetermineFixedIncome,
      coveredMonthsCount: coveredMonths.length,
      minMonthsRequired: minRequired,
      message: canDetermineFixedIncome
        ? `Fixed income analysis active across ${coveredMonths.length} covered month(s).`
        : `Only ${coveredMonths.length} month(s) uploaded for this account. At least ${minRequired} months are needed before fixed income can be determined automatically.`,
    },
    recurringSeries: {
      fixedIncome: formattedSeries.filter((s) => s.seriesKind === 'fixed_income'),
      fixedExpenses: formattedSeries.filter((s) => s.seriesKind === 'fixed_expense'),
    },
    creditCards,
    uncategorisedGroups,
    categoryRules,
  };
}

/**
 * Toggles whether the user also uploads credit card statements for a given cardKey.
 * Persists in credit_card_statement_flags (migration 010) and reclassifies the statement
 * deterministically without altering is_user_edited rows or writing to segregation.
 */
async function toggleCreditCardStatementsUploadedForUser(
  userId,
  statementId,
  cardKey,
  { statementsUploaded, cardLabel } = {}
) {
  const validStmtId = assertUuid(statementId, 'statement ID');
  const normalizedCardKey = String(cardKey || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);

  if (!normalizedCardKey) {
    throw new StatementClassificationError('INVALID_CARD_KEY', 'Invalid credit card identifier.', 400);
  }
  if (typeof statementsUploaded !== 'boolean') {
    throw new StatementClassificationError(
      'INVALID_TOGGLE_VALUE',
      'statementsUploaded must be a boolean.',
      400
    );
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const stmtRes = await client.query(
      `SELECT id, status, row_count_confirmed
       FROM statement_files
       WHERE id = $1 AND user_id = $2;`,
      [validStmtId, userId]
    );
    if (stmtRes.rows.length === 0) {
      throw new StatementClassificationError('STATEMENT_NOT_FOUND', 'Statement not found.', 404);
    }
    const stmt = stmtRes.rows[0];
    if (
      Number(stmt.row_count_confirmed || 0) > 0 ||
      stmt.status === 'confirmed' ||
      stmt.status === 'partially_confirmed'
    ) {
      throw new StatementClassificationError(
        'STATEMENT_ALREADY_CONFIRMED',
        'Undo the import to change this, then post again.',
        409
      );
    }

    const tblCheck = await client.query(
      `SELECT to_regclass('public.credit_card_statement_flags') AS tbl;`
    );
    if (!tblCheck.rows[0]?.tbl) {
      throw new StatementClassificationError(
        'MIGRATION_REQUIRED',
        'Credit card statement flag table is not migrated yet.',
        503
      );
    }

    const safeLabel =
      typeof cardLabel === 'string' && cardLabel.trim()
        ? cardLabel.trim().slice(0, 160)
        : normalizedCardKey.replace(/_/g, ' ');

    await client.query(
      `INSERT INTO credit_card_statement_flags (
         user_id, card_key, card_label, statements_uploaded
       )
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, card_key)
       DO UPDATE SET
         statements_uploaded = EXCLUDED.statements_uploaded,
         card_label = COALESCE(NULLIF(EXCLUDED.card_label, ''), credit_card_statement_flags.card_label),
         updated_at = NOW();`,
      [userId, normalizedCardKey, safeLabel, statementsUploaded]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  const preview = await classifyStatementForUser(userId, validStmtId);
  const card =
    (preview.creditCards || []).find((c) => c.cardKey === normalizedCardKey) || {
      cardKey: normalizedCardKey,
      cardLabel: typeof cardLabel === 'string' && cardLabel.trim() ? cardLabel.trim() : normalizedCardKey,
      statementsUploaded,
      rowCount: 0,
      totalAmount: '0.00',
    };

  return { preview, card };
}

module.exports = {
  StatementClassificationError,
  classifyStatementForUser,
  updateExtractedRowClassificationForUser,
  bulkUpdateExtractedRowsForUser,
  respondToRecurringSeriesForUser,
  getClassificationPreviewContext,
  toggleCreditCardStatementsUploadedForUser,
  listUserCategoryRules,
  deleteUserCategoryRule,
  formatRecurringSeriesForPreview,
  deriveFlowTupleFromType,
};
