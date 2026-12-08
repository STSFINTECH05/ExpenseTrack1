/**
 * STS FINTECH PRIVATE LIMITED
 * Phase 4A/4C Deterministic Classification Configuration
 *
 * Centralizes all thresholds, tolerances, cadence ranges, channel rules,
 * counterparty normalization patterns, and loads the merchant dictionary
 * from config/merchantDictionary.json.
 * Zero hardcoded magic thresholds inside classification logic.
 */

const fs = require('fs');
const path = require('path');

const CANONICAL_CATEGORIES = Object.freeze([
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
  'Uncategorised',
]);

const CLASSIFICATION_THRESHOLDS = Object.freeze({
  fixedIncome: {
    minMonthsRequired: 3,
    minOccurrences: 3,
    minMonthPresenceRatio: 0.70,
    dayOfMonthToleranceDays: 5,
    weekendHolidayExtraDays: 3,
    maxLateOutliersPer12Months: 1,
    lateOutlierMinSeriesLength: 6,
    amountToleranceRatio: 0.15,
    stepChangeMinMonthsBefore: 2,
    stepChangeMinMonthsAfter: 2,
    stepChangeMinDeltaRatio: 0.06,
    stepChangePlateauToleranceRatio: 0.06,
    largestCreditTopN: 2,
    minFractionOfLargestMonthlyCredit: 0.40,
    minLargestCreditMatchRatio: 0.70,
    minFixedIncomeAmountPaise: 100000n, // ₹1,000.00 minimum floor
    needsConfirmationMinOccurrences: 2,
    needsConfirmationMinPresenceRatio: 0.35,
  },
  fixedExpense: {
    minOccurrencesMonthly: 2,
    minOccurrencesQuarterly: 2,
    minOccurrencesYearly: 2,
    mandateChannels: ['NACH', 'ECS', 'EMI'],
    monthlyIntervalMinDays: 23,
    monthlyIntervalMaxDays: 39,
    quarterlyIntervalMinDays: 75,
    quarterlyIntervalMaxDays: 108,
    yearlyIntervalMinDays: 345,
    yearlyIntervalMaxDays: 385,
    dayOfMonthToleranceDays: 6,
    stableAmountToleranceRatio: 0.12,
    stepChangeMinMonthsBefore: 2,
    stepChangeMinMonthsAfter: 2,
    stepChangeMinDeltaRatio: 0.05,
    stepChangePlateauToleranceRatio: 0.05,
    variableAmountMinSpreadRatio: 0.08,
  },
  transferAndRefund: {
    selfTransferSameDayMaxDays: 0,
    refundMaxLookbackDays: 60,
  },
  confidence: {
    userEdited: 1.0,
    categoryRule: 0.96,
    selfTransferPair: 0.96,
    selfTransferAccountMatch: 0.94,
    refundLinked: 0.94,
    refundKeywordOnly: 0.82,
    ccBillPayment: 0.93,
    investmentSip: 0.93,
    cashWithdrawal: 0.95,
    fixedIncomeExact: 0.93,
    fixedIncomeWithVarianceOrRaise: 0.90,
    fixedExpenseStable: 0.91,
    fixedExpenseMandate: 0.92,
    fixedExpenseVariableBill: 0.89,
    needsConfirmation: 0.62,
    merchantDictionary: 0.88,
    regexRule: 0.84,
    uncategorised: 0.30,
  },
});

const CHANNEL_PATTERNS = Object.freeze([
  { channel: 'UPI', regex: /(?:^|[\s/_\-*])(?:UPI|UPIAR|UPIAB|UPIM|BHIM|GPAY|PHONEPE|PAYTMQR)(?:$|[\s/_\-*:])/i },
  { channel: 'NEFT', regex: /(?:^|[\s/_\-*])NEFT(?:$|[\s/_\-*:])/i },
  { channel: 'IMPS', regex: /(?:^|[\s/_\-*])(?:IMPS|MMT)(?:$|[\s/_\-*:])/i },
  { channel: 'RTGS', regex: /(?:^|[\s/_\-*])RTGS(?:$|[\s/_\-*:])/i },
  { channel: 'NACH', regex: /(?:^|[\s/_\-*])(?:NACH|ACH)(?:$|[\s/_\-*:])/i },
  { channel: 'ECS', regex: /(?:^|[\s/_\-*])ECS(?:$|[\s/_\-*:])/i },
  { channel: 'EMI', regex: /(?:^|[\s/_\-*])EMI(?:$|[\s/_\-*:])/i },
  { channel: 'ATM', regex: /(?:^|[\s/_\-*])(?:ATM|ATW|NWD|CASH\s*WDL|CASH\s*WITHDRAWAL|NFS\s*CASH)(?:$|[\s/_\-*:])/i },
  { channel: 'POS', regex: /(?:^|[\s/_\-*])(?:POS|ECOM|PURCHASE\s+POS|VPS|VIN)(?:$|[\s/_\-*:])/i },
  { channel: 'CARD', regex: /(?:^|[\s/_\-*])(?:VISA|MASTERCARD|RUPAY|DEBIT\s*CARD|CREDIT\s*CARD|CARD\s*AUTO[\s-]*DEBIT|CARD\s*BILL|DC\s*POS|CC\s*PAY)(?:$|[\s/_\-*:])/i },
  { channel: 'CHEQUE', regex: /(?:^|[\s/_\-*])(?:CHQ|CHEQUE|CLG|CLEARING)(?:$|[\s/_\-*:])/i },
  { channel: 'INTEREST', regex: /(?:^|[\s/_\-*])(?:INT\.?\s*PD|INTEREST\s*(?:PAID|CREDIT|CR)|CREDIT\s*INTEREST|SB\s*INT)(?:$|[\s/_\-*:])/i },
  { channel: 'CHARGES', regex: /(?:^|[\s/_\-*])(?:CHG|CHARGES|MIN\s*BAL|SMS\s*ALERT|ANNUAL\s*FEE|MAINT\s*CHG|PENALTY)(?:$|[\s/_\-*:])/i },
]);

const COUNTERPARTY_NOISE = Object.freeze({
  leadingChannelTokens: new Set([
    'UPI', 'UPIAR', 'UPIAB', 'UPIM', 'NEFT', 'IMPS', 'RTGS', 'NACH', 'ACH', 'ECS',
    'EMI', 'ATM', 'ATW', 'NWD', 'WDL', 'POS', 'ECOM', 'PUR', 'PURCHASE', 'SI', 'DC', 'CARD',
    'BIL', 'BILLPAY', 'BBPS', 'MMT', 'VIN', 'VPS', 'INB', 'TPT', 'MB',
    'IPS', 'CHQ', 'CHEQUE', 'CLG', 'CLEARING', 'REV', 'CR', 'DR', 'DEBIT', 'CREDIT', 'TRF',
    'TRANSFER', 'PAYMENT', 'PAY', 'BILLDK', 'BILLDESK', 'RAZORPAY', 'PAYU',
    'CASHFREE', 'REF', 'TXN', 'ORDER', 'COLL', 'COLLECT', 'P2M', 'P2P', 'P2A', 'ONL', 'INTL',
  ]),
  companySuffixTokens: new Set([
    'PVT', 'LTD', 'LIMITED', 'CO', 'PRIVATE', 'LLP',
  ]),
  trailingLocationTokens: new Set([
    'BANGALORE', 'BENGALURU', 'MUMBAI', 'DELHI', 'NEWDELHI', 'CHENNAI',
    'HYDERABAD', 'PUNE', 'KOLKATA', 'GURGAON', 'GURUGRAM', 'NOIDA',
    'AHMEDABAD', 'JAIPUR', 'KOCHI', 'CHANDIGARH', 'LUCKNOW', 'SURAT',
    'INDORE', 'THANE', 'NAVI', 'VADODARA', 'COIMBATORE', 'NAGPUR',
  ]),
  trailingNoiseTokens: new Set([
    'BANGALORE', 'BENGALURU', 'MUMBAI', 'DELHI', 'NEWDELHI', 'CHENNAI',
    'HYDERABAD', 'PUNE', 'KOLKATA', 'GURGAON', 'GURUGRAM', 'NOIDA',
    'AHMEDABAD', 'JAIPUR', 'KOCHI', 'CHANDIGARH', 'LUCKNOW', 'SURAT',
    'INDORE', 'THANE',
    'JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'SEPT',
    'OCT', 'NOV', 'DEC',
  ]),
  ifscRegex: /\b[A-Z]{4}0[A-Z0-9]{6}\b/gi,
  upiHandleRegex: /[A-Za-z0-9._+]+@[A-Za-z0-9.]+/gi,
  maskedCardOrAcctRegex: /\b(?:\d{2,6}[Xx*]{2,10}\d{2,4}|[Xx*]{4,}\d{4})\b/g,
  dateTokenRegex: /\b(?:\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?|\d{4}[/-]\d{1,2}[/-]\d{1,2}|(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|SEPT|OCT|NOV|DEC)[-/\s]?\d{2,4})\b/gi,
  longNumericIdRegex: /\b[A-Z0-9]*\d{5,}[A-Z0-9]*\b/gi,
  pureNumberRegex: /\b\d+\b/g,
  bankShortCodeRegex: /\b(?:HDFC0\w+|SBIN0\w+|ICIC0\w+|AXIS0\w+|KKBK0\w+|YESB0\w+|UTIB0\w+|PUNB0\w+|CNRB0\w+|IDFB0\w+)\b/gi,
});

const EXCLUSION_PATTERNS = Object.freeze({
  loanDisbursalRegex: /\b(?:LOAN\s*DISBURSAL|LOAN\s*DISBURSEMENT|DISBURSAL|LOAN\s*CREDIT|PERSONAL\s*LOAN\s*CR|OD\s*LIMIT|OVERDRAFT\s*CR)\b/i,
  bonusRegex: /\b(?:BONUS|INCENTIVE|VARIABLE\s*PAY|EX[\s-]*GRATIA|GRATUITY|ARREARS|REIMBURSEMENT|PERFORMANCE\s*AWARD|ANNUAL\s*BONUS|JOINING\s*BONUS|REFERRAL\s*BONUS|FESTIVAL\s*BONUS)\b/i,
  friendRepaymentRegex: /\b(?:FRIEND\s*REPAY(?:MENT)?|REPAY(?:MENT)?|SPLITWISE|SPLIT\s*BILL|DINNER\s*SPLIT|TRIP\s*SPLIT|LENT|BORROWED|IOU|SETTLE(?:MENT)?\s*(?:FRIEND|TRIP|DINNER))\b/i,
  personalUpiHandleRegex: /@(?:okaxis|okicici|oksbi|okhdfcbank|ybl|ibl|axl|paytm|apl|fbl)\b/i,
  businessOrSalaryMarkerRegex: /\b(?:SALARY|PAYROLL|SAL\s*CR|STIPEND|RETAINER|CONSULTING|CORP|COMPANY|TECH|SOLUTIONS|SERVICES|SYSTEMS|PVT|LTD|LLP|ENTERPRISES|AGENCY|STUDIO|INDUSTRIES|FOUNDATION|TRUST)\b/i,
});

const SPECIAL_FLOW_PATTERNS = Object.freeze({
  selfTransferKeywordRegex: /\b(?:SELF\s*TRANSFER|OWN\s*ACCOUNT|OWN\s*A\/?C|INTERNAL\s*TRANSFER|TRF\s*TO\s*SELF|TRANSFER\s*TO\s*SELF|SELF\s*TRF|SAVINGS\s*TO\s*CURRENT|CURRENT\s*TO\s*SAVINGS|SWEEP\s*TRF)\b/i,
  transferChannelOrKeywordRegex: /\b(?:NEFT|IMPS|RTGS|UPI|TRF|TRANSFER|SELF|OWN\s*A\/?C|OWN\s*ACCOUNT)\b/i,
  ccBillPaymentRegex: /\b(?:CRED\s*CLUB|CRED\.CLUB|CRED\s*PAY|CREDIT\s*CARD[^\n]*?AUTO[\s-]*DEBIT|CARD\s*AUTO[\s-]*DEBIT|AUTO[\s-]*DEBIT\s*(?:CC|CREDIT\s*CARD|CARD)|CREDIT\s*CARD\s*(?:BILL|PAY|PAYMENT|PMT|AUTOPAY)|CC\s*(?:BILL|PAY|PAYMENT|PMT)|CARD\s*(?:BILL\s*PAY|SERVICES)|SBI\s*CARD|HDFC\s*(?:BANK\s*)?CARD|ICICI\s*(?:BANK\s*)?CARD|AXIS\s*(?:BANK\s*)?CARD|AMEX\s*(?:BILL|CARD)|RBL\s*CARD|KOTAK\s*CARD|AUTOPAY\s*CC)\b/i,
  investmentRegex: /\b(?:ZERODHA\s*COIN|COIN\s*BY\s*ZERODHA|ZERODHA|GROWW|KUVERA|MFCENTRAL|CAMS|KFINTECH|MUTUAL\s*FUND|MF\s*SIP|SIP\s*DEBIT|PPFAS|PARAG\s*PARIKH|NIPPON\s*INDIA\s*MF|HDFC\s*MF|SBI\s*MF|ICICI\s*PRU\s*MF|AXIS\s*MF|MIRAE\s*ASSET|QUANT\s*MF|MOTILAL\s*OSWAL|SMALLCASE|INDMONEY|UPSTOX|ANGEL\s*ONE|NPS\s*CONTRIBUTION|PPF\s*DEPOSIT|SOVEREIGN\s*GOLD)\b/i,
  refundRegex: /\b(?:REFUND|REVERSAL|CHARGEBACK|CASHBACK\s*REV|FAILED\s*TXN\s*REV|AUTO\s*REV|REV\/|ORDER\s*RETURN|MERCHANT\s*REFUND)\b/i,
  cashWithdrawalRegex: /\b(?:ATM\s*WDL|ATM\s*WITHDRAWAL|ATW|CASH\s*WDL|CASH\s*WITHDRAWAL|CASH\s*DISPENSE|NWD|NFS\s*CASH|SELF\s*CASH\s*WDL)\b/i,
});

const EXPENSE_KIND_PATTERNS = Object.freeze({
  officeRentRegex: /\b(?:OFFICE\s*RENT|COMMERCIAL\s*RENT|COWORK|WEWORK|91SPRINGBOARD|AWFIS|WORKSPACE\s*RENT)\b/i,
  houseRentRegex: /\b(?:HOUSE\s*RENT|FLAT\s*RENT|HOME\s*RENT|APARTMENT\s*RENT|LANDLORD|NOBROKER|MYGATE\s*RENT|CRED\s*RENT|PG\s*RENT|HOSTEL\s*RENT|LEASE\s*RENT|RENT)\b/i,
  rentRegex: /\b(?:OFFICE\s*RENT|COMMERCIAL\s*RENT|COWORK|WEWORK|91SPRINGBOARD|AWFIS|WORKSPACE\s*RENT|HOUSE\s*RENT|FLAT\s*RENT|HOME\s*RENT|APARTMENT\s*RENT|LANDLORD|NOBROKER|MYGATE\s*RENT|CRED\s*RENT|PG\s*RENT|HOSTEL\s*RENT|LEASE\s*RENT|RENT)\b/i,
  emiRegex: /\b(?:EMI|HOME\s*LOAN|CAR\s*LOAN|AUTO\s*LOAN|PERSONAL\s*LOAN|EDUCATION\s*LOAN|BAJAJ\s*FINSERV|BAJAJ\s*FINANCE|HDFC\s*LTD|LIC\s*HOUSING|TATA\s*CAPITAL|LOAN\s*REPAYMENT)\b/i,
  insuranceRegex: /\b(?:LIC|HDFC\s*LIFE|ICICI\s*PRU|SBI\s*LIFE|MAX\s*LIFE|HDFC\s*ERGO|STAR\s*HEALTH|NIVA\s*BUPA|ACKO|DIGIT\s*INSURANCE|BAJAJ\s*ALLIANZ|INSURANCE|TERM\s*PLAN|HEALTH\s*POLICY)\b/i,
  subscriptionRegex: /\b(?:NETFLIX|SPOTIFY|AMAZON\s*PRIME|PRIME\s*VIDEO|HOTSTAR|DISNEY|YOUTUBE\s*PREMIUM|APPLE\.?COM|GOOGLE\s*ONE|ICLOUD|ADOBE|FIGMA|NOTION|CHATGPT|OPENAI|GITHUB|SLACK|ZOOM|MICROSOFT\s*365|CANVA|ZEE5|SONYLIV|SUBSCRIPTION|MEMBERSHIP)\b/i,
  utilityBillRegex: /\b(?:ELECTRICITY|BESCOM|TNPDCL|TNEB|TATA\s*POWER|ADANI\s*ELECTRICITY|MAHAVITARAN|MSEDCL|CESC|TORRENT\s*POWER|UPPCL|DHBVN|PSPCL|POWER\s*BILL|WATER\s*BILL|BWSSB|DJB|PIPED\s*GAS|IGL|MGL|ADANI\s*GAS|POSTPAID|AIRTEL|JIO\s*(?:FIBER|POSTPAID)?|VODAFONE|VI\s*POSTPAID|BSNL|ACT\s*FIBERNET|HATHWAY|BROADBAND|DTH|TATA\s*PLAY|UTILITY|BBPS)\b/i,
});

function escapeRegexLiteral(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildVpaLocalRegex(keywords = []) {
  const cleaned = (Array.isArray(keywords) ? keywords : [])
    .map((k) => String(k || '').trim().toLowerCase())
    .filter(Boolean);
  if (cleaned.length === 0) return null;
  const alts = cleaned.map(escapeRegexLiteral).join('|');
  return new RegExp(
    `(?:^|[._-])(?:${alts})(?:$|[._-\\d]|pay|upi|app|club|in|ind|india|web|shop|store|mart|order|orders|media|eats|cab|cabs|fiber|postpaid|recharge|rail|bill|card|money|coin|mf|wealth|health|life|ins|power|gas)`,
    'i'
  );
}

function loadMerchantDictionaryFromJson() {
  const dictPath = path.join(__dirname, 'merchantDictionary.json');
  const raw = fs.readFileSync(dictPath, 'utf8');
  const parsed = JSON.parse(raw);
  const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];

  return Object.freeze(
    entries.map((entry) =>
      Object.freeze({
        id: entry.id,
        category: entry.category,
        direction: entry.direction || 'debit',
        source: entry.source || 'merchant_dictionary',
        pattern: new RegExp(entry.patternRegex, 'i'),
        vpaLocalKeywords: Object.freeze(Array.isArray(entry.vpaLocalKeywords) ? entry.vpaLocalKeywords : []),
        vpaLocalRegex: buildVpaLocalRegex(entry.vpaLocalKeywords),
      })
    )
  );
}

const MERCHANT_DICTIONARY = loadMerchantDictionaryFromJson();

module.exports = {
  CANONICAL_CATEGORIES,
  CLASSIFICATION_THRESHOLDS,
  CHANNEL_PATTERNS,
  COUNTERPARTY_NOISE,
  EXCLUSION_PATTERNS,
  SPECIAL_FLOW_PATTERNS,
  EXPENSE_KIND_PATTERNS,
  MERCHANT_DICTIONARY,
  loadMerchantDictionaryFromJson,
};
