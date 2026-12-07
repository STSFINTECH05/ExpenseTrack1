/**
 * STS FINTECH PRIVATE LIMITED
 * Phase 4A Deterministic Description Cleaning, Channel Detection & Counterparty Normalization
 *
 * Pure deterministic transformations; never logs raw descriptions or PII.
 */

const {
  CHANNEL_PATTERNS,
  COUNTERPARTY_NOISE,
} = require('../config/classificationConfig');

const TRANSACTION_PURPOSE_NOISE = new Set([
  'SALARY', 'SAL', 'PAYROLL', 'BONUS', 'ANNUAL', 'INCENTIVE', 'ARREARS',
  'REIMBURSEMENT', 'REFUND', 'REVERSAL', 'CHARGEBACK', 'RETURN',
  'SUBSCRIPTION', 'SUB', 'MONTHLY', 'QUARTERLY', 'YEARLY',
  'BILL', 'INVOICE', 'INV', 'ORD', 'ORDER', 'CA', 'ACCT', 'AC', 'A', 'C',
  'SIP', 'AUTOPAY', 'MANDATE', 'EMI', 'LOAN', 'INSTALLMENT',
  'CR', 'DR', 'TO', 'FROM', 'BY', 'FOR', 'THE', 'AND', 'OF', 'AT', 'IN',
  'YESB', 'UTIB', 'HDFC0', 'SBIN', 'ICIC', 'KKBK', 'AXIS',
  'OKAXIS', 'OKICICI', 'OKSBI', 'OKHDFCBANK', 'YBL', 'IBL', 'AXL', 'PAYTM',
  'P2P', 'P2M', 'UPIPAY', 'IMPS', 'NEFT', 'RTGS', 'NACH', 'ECS', 'ACH',
]);

function detectChannel(rawDescription) {
  const text = String(rawDescription || '').trim();
  if (!text) return 'OTHER';

  for (const rule of CHANNEL_PATTERNS) {
    if (rule.regex.test(text)) {
      return rule.channel;
    }
  }
  return 'OTHER';
}

function extractBankReference(rawDescription, existingRef = null) {
  if (existingRef && String(existingRef).trim()) {
    return String(existingRef).trim().slice(0, 120);
  }
  const text = String(rawDescription || '').trim();
  if (!text) return null;

  // Explicit UTR / REF / CHQ prefixes
  const explicitMatch =
    /\b(?:UTR|RRN|REF(?:\s*NO)?|CHQ(?:\s*NO)?|TXN(?:\s*ID)?)\s*[:#/-]?\s*([A-Z0-9]{6,30})\b/i.exec(text);
  if (explicitMatch && /\d{4,}/.test(explicitMatch[1])) {
    return explicitMatch[1].toUpperCase().slice(0, 120);
  }

  // Standard 12-digit UPI RRN or 10-22 char alphanumeric bank reference between delimiters
  const rrnMatch = /(?:^|[\s/-])(\d{10,16})(?:$|[\s/-])/.exec(text);
  if (rrnMatch) {
    return rrnMatch[1].slice(0, 120);
  }

  // Long alphanumeric reference (e.g., HDFCN20260401123456)
  const alphaRef = /\b([A-Z]{2,6}\d{8,20})\b/i.exec(text);
  if (alphaRef) {
    return alphaRef[1].toUpperCase().slice(0, 120);
  }

  return null;
}

function cleanSegmentTokens(segment) {
  let s = String(segment || '').toUpperCase();
  s = s.replace(COUNTERPARTY_NOISE.upiHandleRegex, ' ');
  s = s.replace(COUNTERPARTY_NOISE.ifscRegex, ' ');
  s = s.replace(COUNTERPARTY_NOISE.bankShortCodeRegex, ' ');
  s = s.replace(COUNTERPARTY_NOISE.maskedCardOrAcctRegex, ' ');
  s = s.replace(COUNTERPARTY_NOISE.dateTokenRegex, ' ');
  s = s.replace(COUNTERPARTY_NOISE.longNumericIdRegex, ' ');
  s = s.replace(/[^A-Z0-9\s]/g, ' ');
  s = s.replace(COUNTERPARTY_NOISE.pureNumberRegex, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return [];
  return s.split(' ').filter(Boolean);
}

function stripNoiseTokens(tokens, { stripPurposeWords = true } = {}) {
  const filtered = [];
  for (const tok of tokens) {
    if (tok.length <= 1) continue;
    if (COUNTERPARTY_NOISE.leadingChannelTokens.has(tok)) continue;
    if (COUNTERPARTY_NOISE.trailingNoiseTokens.has(tok)) continue;
    if (stripPurposeWords && TRANSACTION_PURPOSE_NOISE.has(tok)) continue;
    filtered.push(tok);
  }
  return filtered;
}

function extractAndNormalizeCounterparty(rawDescription, cleanMerchant = '', detectedChannel = 'OTHER') {
  const raw = String(rawDescription || '').trim();
  const clean = String(cleanMerchant || '').trim();
  const sourceText = raw || clean;

  if (!sourceText) {
    return {
      counterpartyDisplay: 'Unknown Transaction',
      normalizedCounterparty: 'UNKNOWN',
    };
  }

  // Split structured bank narrations (slash or hyphen separated segments)
  const segments = sourceText
    .split(/[\/|]+|(?:\s+-\s+|\s*-\s*(?=[A-Z0-9]{2,}))/)
    .map((seg) => seg.trim())
    .filter(Boolean);

  let bestTokens = [];

  if (segments.length > 1) {
    const candidateGroups = [];
    for (const seg of segments) {
      const segUpper = seg.toUpperCase();
      // Skip pure UPI handles or pure numeric/IFSC segments when structured segments exist
      if (/^[A-Z0-9._+-]+@[A-Z0-9.-]+$/i.test(segUpper)) continue;
      if (/^[A-Z]{4}0[A-Z0-9]{6}$/i.test(segUpper)) continue;
      if (/^\d+$/.test(segUpper)) continue;

      const rawTokens = cleanSegmentTokens(seg);
      const meaningful = stripNoiseTokens(rawTokens, { stripPurposeWords: true });
      if (meaningful.length > 0) {
        candidateGroups.push(meaningful);
      }
    }

    if (candidateGroups.length > 0) {
      // For structured bank strings (UPI/CR/1234/MERCHANT/..., NEFT/IFSC/EMPLOYER/SAL),
      // the first meaningful non-channel, non-purpose segment is typically the payee/employer.
      bestTokens = candidateGroups[0];
      // If the first segment is only 1 generic token like "HDFC" and second has "HOME LOAN", combine carefully
      if (
        bestTokens.length === 1 &&
        candidateGroups.length > 1 &&
        ['HDFC', 'ICICI', 'SBI', 'AXIS', 'KOTAK', 'TATA', 'BAJAJ'].includes(bestTokens[0]) &&
        candidateGroups[1].length <= 3
      ) {
        bestTokens = [...bestTokens, ...candidateGroups[1]].slice(0, 4);
      }
    }
  }

  // Fallback to full-string tokenization when single-segment or structured pass yielded nothing
  if (bestTokens.length === 0) {
    const fullTokens = cleanSegmentTokens(sourceText);
    bestTokens = stripNoiseTokens(fullTokens, { stripPurposeWords: true });
    if (bestTokens.length === 0) {
      bestTokens = stripNoiseTokens(fullTokens, { stripPurposeWords: false });
    }
  }

  // Preserve distinctive core tokens if everything was stripped (e.g. "ATM CASH WITHDRAWAL" or "RENT")
  if (bestTokens.length === 0) {
    const fallbackTokens = cleanSegmentTokens(clean || sourceText).filter((t) => t.length > 1);
    bestTokens = fallbackTokens.length > 0 ? fallbackTokens : [detectedChannel || 'UNKNOWN'];
  }

  const normalizedCounterparty = bestTokens.slice(0, 5).join(' ').slice(0, 160) || 'UNKNOWN';
  const counterpartyDisplay = normalizedCounterparty
    .split(' ')
    .map((w) => (w.length <= 3 ? w : w.charAt(0) + w.slice(1).toLowerCase()))
    .join(' ');

  return {
    counterpartyDisplay,
    normalizedCounterparty,
  };
}

/**
 * Produces a word-order-independent deduplicated token key for matching
 * counterparty identities (e.g. "SURESH LANDLORD" == "LANDLORD SURESH"),
 * while keeping `normalizedCounterparty` in natural display order.
 */
function buildCounterpartyMatchKey(normalizedCounterparty) {
  const raw = String(normalizedCounterparty || '')
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return 'UNKNOWN';
  const uniqueTokens = Array.from(new Set(raw.split(' ').filter(Boolean))).sort();
  return uniqueTokens.join(' ') || 'UNKNOWN';
}

module.exports = {
  detectChannel,
  extractBankReference,
  extractAndNormalizeCounterparty,
  buildCounterpartyMatchKey,
};
