/**
 * STS FINTECH PRIVATE LIMITED
 * Phase 4A/4C Deterministic Description Cleaning, Channel Detection & Counterparty Normalization
 *
 * Pure deterministic transformations; never logs raw descriptions, phone numbers, or PII.
 */

const {
  CHANNEL_PATTERNS,
  COUNTERPARTY_NOISE,
} = require('../config/classificationConfig');

const UPPERCASE_ACRONYMS = new Set([
  'UPI', 'ATM', 'EMI', 'LIC', 'SIP', 'HP', 'HDFC', 'ICICI', 'SBI', 'AXIS',
  'KOTAK', 'RBL', 'BSNL', 'BESCOM', 'TNPDCL', 'TNEB', 'MSEDCL', 'BWSSB',
  'DJB', 'IGL', 'MGL', 'UPPCL', 'CESC', 'DHBVN', 'PSPCL', 'AWS', 'GCP',
  'IRCTC', 'DMART', 'ICCL', 'NPCI', 'NSDL', 'CDSL', 'PPFAS', 'IDFC', 'HSBC',
  'CRED', 'HPCL', 'BPCL', 'IOCL', 'KFC', 'BBPS', 'DTH', 'MF', 'NPS',
  'PPF', 'GST', 'IIFL', 'PVR', 'ACT', 'SBI', 'YES', 'SB', 'FD', 'RD', 'OD',
]);

// Standalone 4-char UPI/NEFT bank short codes when appearing as an isolated bank slot
const BANK_SLOT_CODES = new Set([
  'YESB', 'UTIB', 'HDFC', 'SBIN', 'ICIC', 'KKBK', 'AXIS', 'PUNB', 'CNRB',
  'IDFB', 'BARB', 'BKID', 'FDRL', 'RATN', 'INDB', 'AIRP', 'PYTM', 'IOBA',
  'UBIN', 'UCBA', 'MAHB', 'CBIN', 'JAKA', 'KARB', 'KVBL', 'TMBL', 'SIBL',
  'OKAXIS', 'OKICICI', 'OKSBI', 'OKHDFCBANK', 'YBL', 'IBL', 'AXL', 'PAYTM',
]);

// Edge-only action/connector words (never stripped from inside multi-word names)
const EDGE_ACTION_NOISE = new Set([
  'CR', 'DR', 'TO', 'FROM', 'BY', 'FOR', 'VIA', 'AT',
  'SALARY', 'SAL', 'PAYROLL', 'BONUS', 'INCENTIVE', 'ARREARS',
  'REIMBURSEMENT', 'REFUND', 'REVERSAL', 'CHARGEBACK', 'RETURN',
  'AUTOPAY', 'MANDATE', 'PAID', 'COLL', 'P2P', 'P2M', 'P2A',
  'UPIPAY', 'COM', 'WWW', 'HTTP', 'HTTPS',
]);

// Note/tag segments that indicate trailing free-text notes in structured bank strings
const PURE_NOTE_SEGMENTS = new Set([
  'UPI', 'NA', 'NONE', 'NIL', 'PAYMENT', 'PAY', 'TRANSFER', 'TXN',
  'PAYMENT FROM PHONE', 'SENT USING PAYTM', 'SENT FROM PHONEPE',
  'BILL', 'BILL PAYMENT', 'BILL PAY', 'OTHERS', 'OTHER', 'MISC',
]);

const COMPANY_SUFFIX_WORDS = COUNTERPARTY_NOISE.companySuffixTokens || new Set(['PVT', 'LTD', 'LIMITED', 'CO']);

function formatCounterpartyTitleCase(str) {
  return String(str || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => {
      const upper = w.toUpperCase();
      if (UPPERCASE_ACRONYMS.has(upper)) return upper;
      return upper.charAt(0) + upper.slice(1).toLowerCase();
    })
    .join(' ');
}

function detectChannel(rawDescription) {
  const text = String(rawDescription || '').replace(/\r?\n+/g, ' ').trim();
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
  const text = String(rawDescription || '').replace(/\r?\n+/g, ' ').trim();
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

function extractVpaDetails(text) {
  const regex = /(?:^|[\s/|,-])([A-Za-z0-9._+]{2,})@([A-Za-z0-9.]{2,})(?=$|[\s/|,-])/g;
  const match = regex.exec(String(text || ''));
  if (!match) {
    return { vpaHandle: null, vpaLocal: null };
  }
  return {
    vpaHandle: `${match[1]}@${match[2]}`.toLowerCase().slice(0, 160),
    vpaLocal: match[1].toLowerCase().slice(0, 120),
  };
}

function extractPhoneDigits(str) {
  const cleaned = String(str || '')
    .trim()
    .replace(/^[\s+/.-]+|[\s+/.-]+$/g, '');
  const m = /^(?:\+)?((?:91)?[6-9]\d{9})$/.exec(cleaned);
  return m ? m[1] : null;
}

function splitStructuredSegments(sourceText) {
  const text = String(sourceText || '').trim();
  // Mask full dates (e.g. 01-01-2026, 2026-04-01) so hyphens inside dates don't split segments
  const dateMasked = text.replace(/\b(?:\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|\d{4}[-/]\d{1,2}[-/]\d{1,2})\b/g, ' ');

  const hasSlashOrPipe = /[\/|*]/.test(dateMasked);
  const hyphenCount = (dateMasked.match(/-/g) || []).length;
  const startsWithChannelHyphen =
    /^(?:UPI|UPIAR|UPIAB|UPIM|NEFT|IMPS|RTGS|NACH|ACH|ECS|EMI|ATM|ATW|NWD|POS(?:\s+SI)?|ECOM(?:\s+PUR)?|DC(?:\s+POS)?|VPS|VIN|BIL|BILLPAY|BBPS|CHQ(?:\s+PAID)?|CLG|MMT|INB|TPT|MB)\b[^-]*-/i.test(
      dateMasked
    );

  if (!hasSlashOrPipe && hyphenCount < 2 && !startsWithChannelHyphen) {
    return [text];
  }

  // Split on /, |, *, or - (including tight hyphens in bank strings like POS SI-NETFLIX or UPI-NAME-VPA)
  return dateMasked
    .split(/[\/|*]+|(?:\s+-\s+|\s*-\s*)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function cleanSegmentToTokens(segment, { isPosOrCard = false } = {}) {
  let s = String(segment || '').toUpperCase();

  // Strip domain extensions like .COM / .CO.IN / .IN before removing dots
  s = s.replace(/\.(?:CO\.IN|COM|IN|NET|ORG|IO)\b/g, ' ');

  // Strip VPAs, IFSCs, bank codes, masked cards/accounts
  s = s.replace(COUNTERPARTY_NOISE.upiHandleRegex, ' ');
  s = s.replace(COUNTERPARTY_NOISE.ifscRegex, ' ');
  s = s.replace(COUNTERPARTY_NOISE.bankShortCodeRegex, ' ');
  s = s.replace(COUNTERPARTY_NOISE.maskedCardOrAcctRegex, ' ');

  // Strip reference-label + numeric ID pairs (e.g., CONS 0912345, POL 881234, FOLIO 1122, LN998877, INV 889)
  s = s.replace(
    /\b(?:CONS(?:UMER)?|CA|ACCT|A\/C|POL(?:ICY)?|FOLIO|LN|LOAN|INV(?:OICE)?|ORD(?:ER)?|TXN|REF|UTR|RRN|CHQ|CUST(?:OMER)?|SUB(?:SCRIBER)?)\s*(?:NO|NUM|ID|#|:)?\s*[A-Z]{0,4}\d{3,}[A-Z0-9]*\b/gi,
    ' '
  );

  // Strip dates & numeric references
  s = s.replace(COUNTERPARTY_NOISE.dateTokenRegex, ' ');
  s = s.replace(COUNTERPARTY_NOISE.longNumericIdRegex, ' ');
  s = s.replace(/[^A-Z0-9\s]/g, ' ');
  s = s.replace(COUNTERPARTY_NOISE.pureNumberRegex, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return [];

  let tokens = s.split(' ').filter(Boolean);

  // Strip leading channel / action / direction markers (e.g., POS SI, ACH D, CHQ PAID, NEFT CR)
  while (tokens.length > 0) {
    const first = tokens[0];
    if (
      COUNTERPARTY_NOISE.leadingChannelTokens.has(first) ||
      EDGE_ACTION_NOISE.has(first) ||
      (first === 'D' || first === 'C') && tokens.length >= 1 && (tokens[0] === first)
    ) {
      // Only strip single-letter D/C when it was preceded by a channel token or is alone
      if ((first === 'D' || first === 'C') && tokens.length > 1 && !['D', 'C'].includes(first)) {
        break;
      }
      tokens.shift();
      continue;
    }
    break;
  }

  // Strip trailing noise tokens (city names, month tags, .com artifact, trailing IN country code)
  while (tokens.length > 1) {
    const last = tokens[tokens.length - 1];
    const prev = tokens[tokens.length - 2];

    if (last === 'IN' && (isPosOrCard || COUNTERPARTY_NOISE.trailingLocationTokens.has(prev) || prev === 'COM')) {
      tokens.pop();
      continue;
    }
    if (
      COUNTERPARTY_NOISE.trailingNoiseTokens.has(last) ||
      last === 'COM' ||
      last === 'TO' ||
      last === 'FROM' ||
      last === 'BY' ||
      last === 'FOR' ||
      last === 'VIA'
    ) {
      tokens.pop();
      continue;
    }
    break;
  }

  // Also strip isolated trailing 'IN' on single-word + 'IN' POS strings if needed, or trailing city if 2+ tokens
  if (tokens.length === 1 && (COUNTERPARTY_NOISE.leadingChannelTokens.has(tokens[0]) || tokens[0] === 'D' || tokens[0] === 'C')) {
    return [];
  }

  // Strip trailing 'COM' even if 2 tokens left (e.g. NETFLIX COM -> NETFLIX)
  if (tokens.length > 1 && tokens[tokens.length - 1] === 'COM') {
    tokens.pop();
  }

  // Strip trailing location if 2+ tokens remain after 'COM' removal
  while (tokens.length > 1 && COUNTERPARTY_NOISE.trailingNoiseTokens.has(tokens[tokens.length - 1])) {
    tokens.pop();
  }

  // Filter stray single-character tokens at edges unless meaningful (keep middle like 'R S TRADERS' or 'D MART')
  while (tokens.length > 0 && tokens[0].length === 1 && ['D', 'C', 'A'].includes(tokens[0])) {
    tokens.shift();
  }

  return tokens;
}

function cleanVpaLocalToDisplayTokens(vpaLocal) {
  const cleaned = String(vpaLocal || '')
    .replace(/\d{4,}/g, ' ')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim();
  if (!cleaned) return [];
  return cleaned.toUpperCase().split(/\s+/).filter((t) => t.length > 0);
}

/**
 * Produces a word-order-independent deduplicated token key for matching
 * counterparty identities (e.g. "RAMESH KUMAR" == "KUMAR RAMESH",
 * "VYAPAR TRDG CO" == "VYAPAR TRDG PVT LTD"), dropping ONLY company suffix words
 * (PVT, LTD, LIMITED, CO) for the key, NEVER for display.
 */
function buildCounterpartyMatchKey(normalizedCounterparty, { isPhonePayee = false, phoneNumber = null } = {}) {
  if (isPhonePayee && phoneNumber) {
    return String(phoneNumber).trim();
  }
  const phoneOnly = extractPhoneDigits(normalizedCounterparty);
  if (phoneOnly) {
    return phoneOnly;
  }
  const phonePrefixMatch = /^PHONE\s+([6-9]\d{9})$/i.exec(String(normalizedCounterparty || '').trim());
  if (phonePrefixMatch) {
    return phonePrefixMatch[1];
  }

  const raw = String(normalizedCounterparty || '')
    .toUpperCase()
    .replace(/\bP\.?\s*LTD\.?\b/g, 'PVT LTD')
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return 'UNKNOWN';

  const allTokens = raw.split(' ').filter(Boolean);
  const withoutCompanySuffix = allTokens.filter((t) => !COMPANY_SUFFIX_WORDS.has(t));
  let effectiveTokens = withoutCompanySuffix.length > 0 ? withoutCompanySuffix : allTokens;
  // Drop geographic qualifier 'INDIA' ONLY for matching when 2+ distinctive tokens remain (and not 'OF INDIA')
  if (effectiveTokens.length >= 3) {
    const filteredIndia = effectiveTokens.filter(
      (t, idx) => !(t === 'INDIA' && effectiveTokens[idx - 1] !== 'OF')
    );
    if (filteredIndia.length >= 2) {
      effectiveTokens = filteredIndia;
    }
  }
  const uniqueTokens = Array.from(new Set(effectiveTokens)).sort();
  return uniqueTokens.join(' ').slice(0, 160) || 'UNKNOWN';
}

function extractAndNormalizeCounterparty(rawDescription, cleanMerchant = '', detectedChannel = 'OTHER') {
  const raw = String(rawDescription || '').replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
  const clean = String(cleanMerchant || '').replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
  const sourceText = raw || clean;

  if (!sourceText) {
    return {
      counterpartyDisplay: 'Unknown Transaction',
      normalizedCounterparty: 'UNKNOWN',
      counterpartyKey: 'UNKNOWN',
      vpaHandle: null,
      vpaLocal: null,
      isPhonePayee: false,
      hasNamedPayee: false,
    };
  }

  const { vpaHandle, vpaLocal } = extractVpaDetails(sourceText);
  const vpaPhone = vpaLocal ? extractPhoneDigits(vpaLocal) : null;
  const isPosOrCard =
    detectedChannel === 'POS' ||
    detectedChannel === 'CARD' ||
    /^(?:POS|ECOM|VPS|VIN|DC)\b/i.test(sourceText);

  const segments = splitStructuredSegments(sourceText);

  let chosenNameTokens = [];
  let phonePayeeNumber = null;
  let seenVpa = false;

  if (segments.length > 1) {
    for (const seg of segments) {
      const segUpper = seg.toUpperCase().trim();

      // VPA segment: everything after VPA in structured UPI narrations is free-text note/metadata
      if (/^[A-Z0-9._+-]+@[A-Z0-9.-]+$/i.test(segUpper)) {
        seenVpa = true;
        if (chosenNameTokens.length > 0 || phonePayeeNumber || vpaPhone) {
          break;
        }
        // No named payee found before VPA; stop so note segments after VPA aren't picked
        break;
      }

      // Skip IFSC code; if payee already found, trailing segments after IFSC are notes
      if (/^[A-Z]{4}0[A-Z0-9]{6}$/i.test(segUpper)) {
        if (chosenNameTokens.length > 0 || phonePayeeNumber) break;
        continue;
      }

      // Skip isolated bank slot code (e.g. YESB, SBIN, HDFC in UPI/RRN/NAME/HDFC/vpa)
      if (BANK_SLOT_CODES.has(segUpper)) {
        if (chosenNameTokens.length > 0 || phonePayeeNumber) break;
        continue;
      }

      // Check phone payee segment (exact 10-digit or +91 mobile number)
      const segPhone = extractPhoneDigits(segUpper);
      if (segPhone) {
        if (!phonePayeeNumber && chosenNameTokens.length === 0) {
          phonePayeeNumber = segPhone;
        }
        continue;
      }

      // Skip pure numeric / RRN / ref segments
      if (/^\d+$/.test(segUpper) || /^[A-Z]{1,4}\d{5,}$/i.test(segUpper)) {
        if (chosenNameTokens.length > 0 && segUpper.length >= 10) break;
        continue;
      }

      // Skip explicit generic note segments if we already have a VPA or phone
      if (PURE_NOTE_SEGMENTS.has(segUpper) && (vpaHandle || phonePayeeNumber)) {
        continue;
      }

      const tokens = cleanSegmentToTokens(seg, { isPosOrCard });
      if (tokens.length === 0) continue;

      if (chosenNameTokens.length === 0) {
        chosenNameTokens = tokens;
        // If single generic bank token (e.g. "HDFC") and another segment follows, check next segment cautiously
        if (
          !(tokens.length === 1 && ['HDFC', 'ICICI', 'SBI', 'AXIS', 'KOTAK', 'TATA', 'BAJAJ'].includes(tokens[0]))
        ) {
          // Wait to see if VPA appears, or keep scanning only if needed to pick up VPA/phone,
          // stopping once we hit VPA/IFSC/RRN or a second non-bank-merged segment.
          continue;
        }
      } else if (
        chosenNameTokens.length === 1 &&
        ['HDFC', 'ICICI', 'SBI', 'AXIS', 'KOTAK', 'TATA', 'BAJAJ'].includes(chosenNameTokens[0]) &&
        tokens.length <= 3 &&
        !PURE_NOTE_SEGMENTS.has(tokens.join(' '))
      ) {
        chosenNameTokens = [...chosenNameTokens, ...tokens];
        break;
      } else {
        // Already have a full payee segment; do not append trailing note/purpose segments
        break;
      }
    }
  }

  // Phone payee wins if we detected a phone segment or phone VPA and NO named payee was found
  const effectivePhone = phonePayeeNumber || (chosenNameTokens.length === 0 ? vpaPhone : null);
  if (effectivePhone && chosenNameTokens.length === 0) {
    const display = `Phone ${effectivePhone}`;
    return {
      counterpartyDisplay: display,
      normalizedCounterparty: `PHONE ${effectivePhone}`,
      counterpartyKey: effectivePhone,
      vpaHandle,
      vpaLocal,
      isPhonePayee: true,
      hasNamedPayee: false,
    };
  }

  // No named payee before VPA and VPA is non-phone -> key on VPA handle
  if (chosenNameTokens.length === 0 && vpaHandle && seenVpa) {
    const vpaTokens = cleanVpaLocalToDisplayTokens(vpaLocal);
    const displayName = vpaTokens.length > 0 ? formatCounterpartyTitleCase(vpaTokens.join(' ')) : vpaHandle;
    const normUpper = (vpaTokens.length > 0 ? vpaTokens.join(' ') : vpaHandle.toUpperCase()).slice(0, 160);
    return {
      counterpartyDisplay: displayName.slice(0, 160),
      normalizedCounterparty: normUpper,
      counterpartyKey: vpaHandle.slice(0, 160),
      vpaHandle,
      vpaLocal,
      isPhonePayee: false,
      hasNamedPayee: false,
    };
  }

  // Single-segment fallback
  if (chosenNameTokens.length === 0) {
    // Handle interest strings like INT.PD:01-01-2026 TO 31-03-2026
    if (detectedChannel === 'INTEREST' || /\bINT\.?\s*PD\b/i.test(sourceText)) {
      chosenNameTokens = ['INTEREST', 'PAID'];
    } else {
      chosenNameTokens = cleanSegmentToTokens(sourceText, { isPosOrCard });
    }
  }

  // Ultimate fallback preserving core words
  if (chosenNameTokens.length === 0) {
    if (vpaHandle) {
      const vpaTokens = cleanVpaLocalToDisplayTokens(vpaLocal);
      const displayName = vpaTokens.length > 0 ? formatCounterpartyTitleCase(vpaTokens.join(' ')) : vpaHandle;
      return {
        counterpartyDisplay: displayName.slice(0, 160),
        normalizedCounterparty: (vpaTokens.length > 0 ? vpaTokens.join(' ') : vpaHandle.toUpperCase()).slice(0, 160),
        counterpartyKey: vpaHandle.slice(0, 160),
        vpaHandle,
        vpaLocal,
        isPhonePayee: false,
        hasNamedPayee: false,
      };
    }

    const fallbackRaw = (clean || sourceText)
      .toUpperCase()
      .replace(/[^A-Z0-9\s]/g, ' ')
      .replace(/\b\d+\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .split(' ')
      .filter((t) => t.length > 1);
    chosenNameTokens = fallbackRaw.length > 0 ? fallbackRaw : [detectedChannel || 'UNKNOWN'];
  }

  const normalizedCounterparty = chosenNameTokens.slice(0, 10).join(' ').slice(0, 160) || 'UNKNOWN';
  const counterpartyDisplay = formatCounterpartyTitleCase(normalizedCounterparty).slice(0, 160);
  const counterpartyKey = buildCounterpartyMatchKey(normalizedCounterparty);

  return {
    counterpartyDisplay,
    normalizedCounterparty,
    counterpartyKey,
    vpaHandle,
    vpaLocal,
    isPhonePayee: false,
    hasNamedPayee: true,
  };
}

module.exports = {
  detectChannel,
  extractBankReference,
  extractVpaDetails,
  extractPhoneDigits,
  extractAndNormalizeCounterparty,
  buildCounterpartyMatchKey,
  formatCounterpartyTitleCase,
};
