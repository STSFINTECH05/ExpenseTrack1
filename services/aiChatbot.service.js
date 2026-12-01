/**
 * STS FINTECH PRIVATE LIMITED
 * AI Financial Chatbot Service
 *
 * Implements conversational AI financial advisory using OpenAI SDK with tool calling.
 * All financial data is strictly sourced from verified PostgreSQL ledger queries.
 * Context is isolated per authenticated user and persisted in ai_conversations / ai_chat_messages.
 */

const pool = require('../db');
const {
  FINANCIAL_TOOL_DEFINITIONS,
  executeFinancialTool,
} = require('./financialTools.service');
const {
  getConfig,
  checkAiHealth,
  checkLocalAiHealth,
  executeChatInference,
} = require('./aiProvider.service');
const {
  preparePendingAction,
} = require('./actionExecution.service');
const {
  getRecentSpendingVariance,
  DISCLAIMER_TEXT: ANOMALY_DISCLAIMER_TEXT,
} = require('./personalAnomaly.service');
const {
  detectRecurringExpenses,
} = require('./recurringExpense.service');

// Supported language codes
const SUPPORTED_LANGUAGES = ['en-IN', 'ta-IN', 'hi-IN'];

/**
 * Validates language code; defaults to 'en-IN'
 */
function sanitizeLanguage(lang) {
  if (lang && SUPPORTED_LANGUAGES.includes(lang)) {
    return lang;
  }
  if (lang === 'ta' || lang === 'ta-IN') return 'ta-IN';
  if (lang === 'hi' || lang === 'hi-IN') return 'hi-IN';
  return 'en-IN';
}

/**
 * Detects if a user message is asking for personal spending variance / anomaly screening.
 * Supports English, Tamil, and Hindi natural language patterns.
 *
 * @param {string} message
 * @returns {boolean}
 */
function isSpendingVarianceQuery(message) {
  if (!message || typeof message !== 'string') return false;
  const lower = message.toLowerCase().trim();

  // English intents
  const enPatterns = [
    /\bunusual\s+(expenses?|spending|transactions?|purchases?|costs?)\b/i,
    /\b(higher|more)\s+than\s+(my\s+)?(normal|usual)\b/i,
    /\b(spent|spend)\s+more\s+than\s+usual\b/i,
    /\bspending\s+variat(ions?|ces?)\b/i,
    /\bexpense\s+variat(ions?|ces?)\b/i,
    /\b(spending|expense)\s+observations?\b/i,
    /\b(spending|expense)\s+anomal(y|ies)\b/i,
    /\b(spending|expense)\s+outliers?\b/i,
    /\banomalous\b/i,
    /\bspikes?\s+in\s+spending\b/i,
  ];

  for (const pattern of enPatterns) {
    if (pattern.test(lower)) return true;
  }

  // Tamil intents
  const taPatterns = [
    /வழக்கத்தை\s*விட\s*அதிக/i,
    /செலவு\s*வேறுபா/i,
    /அசாதாரண\s*செலவு/i,
    /வேறுபாடுகளை\s*பகுப்பாய்வு/i,
  ];

  for (const pattern of taPatterns) {
    if (pattern.test(message)) return true;
  }

  // Hindi intents
  const hiPatterns = [
    /सामान्य\s*खर्च\s*से\s*अधिक/i,
    /सामान्य\s*से\s*अधिक/i,
    /असामान्य\s*बदलाव/i,
    /असामान्य\s*खर्च/i,
    /खर्च\s*में\s*असामान्य/i,
    /खर्च\s*का\s*विश्लेषण/i,
    /खर्च\s*में\s*भिन्नता/i,
  ];

  for (const pattern of hiPatterns) {
    if (pattern.test(message)) return true;
  }

  return false;
}

/**
 * Detects if a user message is asking to view recurring obligations, subscriptions,
 * fixed expenses, or regular bills (read-only informational intent).
 * Supports English, Tamil, and Hindi natural language patterns while explicitly
 * excluding transaction-creation/update/delete intents so mutation requests
 * continue routing to the LLM + proposeTransactionIntent.
 *
 * @param {string} message
 * @returns {boolean}
 */
function isRecurringExpensesQuery(message) {
  if (!message || typeof message !== 'string') return false;
  if (isSpendingVarianceQuery(message)) return false;

  const trimmed = message.trim();
  const lower = trimmed.toLowerCase();

  // Explicit exclusion of transaction creation / update / deletion / cancellation intents
  const mutationVerbPatterns = [
    /\b(add|create|record|log|insert|enter|update|edit|change|modify|delete|remove|cancel)\b/i,
    /(சேர்|பதிவு\s*(செய்|பண்ணு)|உருவாக்கு|நீக்கு|அழி|மாற்று|ரத்து)/i,
    /(जोड़ें|जोड़|दर्ज\s*(करें|कर)|बनाएं|बनाओ|हटाएं|हटाओ|मिटाएं|बदलें|रद्द)/i,
  ];

  for (const pattern of mutationVerbPatterns) {
    if (pattern.test(trimmed)) return false;
  }

  // English recurring-obligation / subscription intents
  const enPatterns = [
    /\brecurring\s+(expenses?|bills?|payments?|commitments?|obligations?|spending|charges?)\b/i,
    /\b(what\s+are|show|list|view|check|find|get|track|display)\b.*\brecurring\b/i,
    /\bsubscriptions?\b/i,
    /\bfixed\s+(expenses?|bills?|commitments?|obligations?|payments?)\b/i,
    /\bmonthly\s+(commitments?|obligations?|bills?|emis?)\b/i,
    /\bupcoming\s+(bills?|commitments?|obligations?|payments?|emis?|renewals?)\b/i,
    /\b(emi|emis)\b/i,
  ];

  for (const pattern of enPatterns) {
    if (pattern.test(lower)) return true;
  }

  // Tamil intents
  const taPatterns = [
    /மீண்டும்\s*வரும்\s*(செலவு|கட்டண|பில்)/i,
    /தொடர்\s*(செலவு|கட்டண|பில்)/i,
    /சந்தா(க்கள்|களை|வை)?/i,
    /நிலையான\s*(செலவு|கட்டண|கடமை)/i,
    /மாதாந்திர\s*(பில்|கட்டண|கடமை|இஎம்ஐ)/i,
  ];

  for (const pattern of taPatterns) {
    if (pattern.test(trimmed)) return true;
  }

  // Hindi intents
  const hiPatterns = [
    /आवर्ती\s*(खर्च|व्यय|बिल|भुगतान|देनदार)/i,
    /नियमित\s*(खर्च|व्यय|बिल|भुगतान)/i,
    /सदस्यता(एं|ओं)?/i,
    /सब्सक्रिप्शन/i,
    /निश्चित\s*(खर्च|व्यय|भुगतान)/i,
    /स्थायी\s*(खर्च|व्यय|भुगतान)/i,
    /मासिक\s*(बिल|देनदारियां|भुगतान|ईएमआई)/i,
  ];

  for (const pattern of hiPatterns) {
    if (pattern.test(trimmed)) return true;
  }

  return false;
}

const DEFAULT_RECURRING_DISCLAIMER =
  'Deterministic pattern screening for informational awareness only. Does not modify financial records, create automated bills, or schedule bank debits.';

/**
 * Strips all internal IDs, wallet references, and raw transaction arrays from a recurring item.
 */
function sanitizeRecurringItem(item, defaultBucket = 'OBSERVED_SUBSCRIPTION') {
  if (!item || typeof item !== 'object') return null;
  const amount = Number(item.representativeAmount ?? item.medianAmount ?? item.amount ?? 0);
  const monthlyEquivalent = Number(item.monthlyEquivalent ?? item.estimatedMonthlyEquivalent ?? 0);
  const bucket = item.bucket || defaultBucket;

  const sanitized = {
    name: String(item.groupName || item.name || 'Recurring Obligation'),
    category: String(item.category || 'General'),
    cadence: String(item.displayCadence || item.cadence || item.schedule || 'Monthly'),
    bucket,
    amount: Math.round(amount * 100) / 100,
    monthlyEquivalent: Math.round(monthlyEquivalent * 100) / 100,
    lastPaymentDate: item.lastPaymentDate || item.latestPaymentDate || null,
    nextExpectedDate: item.nextExpectedDate || null,
    isIdentityAmbiguous: Boolean(item.isIdentityAmbiguous),
  };

  if (item.occurrencesFound !== undefined && item.occurrencesFound !== null) {
    sanitized.occurrencesFound = Number(item.occurrencesFound);
  }

  return sanitized;
}

/**
 * Produces a privacy-minimized recurring obligations summary payload.
 * Guarantees zero `transactions` arrays, `id`, `userId`, `user_id`, `obligationKey`,
 * or `associated_wallet` keys in any serialized output.
 */
function sanitizeRecurringPayload(recurringData = {}) {
  const src = recurringData?.data || recurringData || {};
  const rawSummary = src.summary || {};

  const isAlreadySanitized =
    Array.isArray(src.topUpcomingItems) &&
    !src.declaredCommitments &&
    !src.observedRecurringSubscriptions &&
    !src.detectedContractualCommitments &&
    !src.flexibleRecurringSpending;

  if (isAlreadySanitized) {
    const cleanItems = src.topUpcomingItems
      .map((item) => sanitizeRecurringItem(item, item.bucket || 'OBSERVED_SUBSCRIPTION'))
      .filter(Boolean);

    return {
      lookbackDays: src.lookbackDays || 730,
      dateRange: src.dateRange || null,
      summary: {
        activeObligationsCount: Number(rawSummary.activeObligationsCount ?? cleanItems.length),
        declaredFixedExpensesCount: Number(rawSummary.declaredFixedExpensesCount ?? 0),
        declaredBillsCount: Number(rawSummary.declaredBillsCount ?? 0),
        declaredCommitmentsCount: Number(rawSummary.declaredCommitmentsCount ?? 0),
        observedSubscriptionsCount: Number(rawSummary.observedSubscriptionsCount ?? 0),
        flexibleSpendingCount: Number(rawSummary.flexibleSpendingCount ?? 0),
        declaredMonthlyCommitments: Number(rawSummary.declaredMonthlyCommitments ?? 0),
        observedSubscriptionsMonthlyEquivalent: Number(
          rawSummary.observedSubscriptionsMonthlyEquivalent ?? 0
        ),
        flexibleRecurringMonthlyEquivalent: Number(
          rawSummary.flexibleRecurringMonthlyEquivalent ?? 0
        ),
        totalMonthlyRecurring: Number(rawSummary.totalMonthlyRecurring ?? 0),
        upcomingCommitmentsTotal: Number(rawSummary.upcomingCommitmentsTotal ?? 0),
        upcomingCommitmentsCount: Number(rawSummary.upcomingCommitmentsCount ?? 0),
        possiblePatternsCount: Number(rawSummary.possiblePatternsCount ?? 0),
        lapsedPatternsCount: Number(rawSummary.lapsedPatternsCount ?? 0),
        ambiguousObligationsCount: Number(rawSummary.ambiguousObligationsCount ?? 0),
      },
      topUpcomingItems: cleanItems.slice(0, 5),
      advisoryDisclaimer: src.advisoryDisclaimer || DEFAULT_RECURRING_DISCLAIMER,
    };
  }

  const declaredFixed = (src.declaredCommitments?.fixedExpenses || [])
    .map((item) => sanitizeRecurringItem(item, 'DECLARED_FIXED'))
    .filter(Boolean);
  const declaredBills = (src.declaredCommitments?.bills || [])
    .map((item) => sanitizeRecurringItem(item, 'DECLARED_BILL'))
    .filter(Boolean);
  const observedSubscriptions = (
    src.observedRecurringSubscriptions ||
    src.detectedContractualCommitments ||
    []
  )
    .map((item) => sanitizeRecurringItem(item, 'OBSERVED_SUBSCRIPTION'))
    .filter(Boolean);
  const flexibleSpending = (src.flexibleRecurringSpending || [])
    .map((item) => sanitizeRecurringItem(item, 'FLEXIBLE_SPENDING'))
    .filter(Boolean);

  const declaredMonthlyCommitments = Number(
    rawSummary.declaredMonthlyCommitments ?? rawSummary.totalCommittedMonthlyEquivalent ?? 0
  );
  const observedSubscriptionsMonthlyEquivalent = Number(
    rawSummary.observedSubscriptionsMonthlyEquivalent ??
      rawSummary.detectedContractualMonthlyEquivalent ??
      0
  );
  const flexibleRecurringMonthlyEquivalent = Number(
    rawSummary.flexibleRecurringMonthlyEquivalent ?? 0
  );
  const totalMonthlyRecurring = Number(
    rawSummary.totalRecurringMonthlyEquivalent ??
      Math.round(
        (declaredMonthlyCommitments +
          observedSubscriptionsMonthlyEquivalent +
          flexibleRecurringMonthlyEquivalent) *
          100
      ) / 100
  );

  // Compute upcoming 30-day UTC window commitments
  const now = new Date();
  const todayStr = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(
    now.getUTCDate()
  ).padStart(2, '0')}`;
  const endObj = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 30));
  const endStr = `${endObj.getUTCFullYear()}-${String(endObj.getUTCMonth() + 1).padStart(
    2,
    '0'
  )}-${String(endObj.getUTCDate()).padStart(2, '0')}`;

  const allActive = [
    ...declaredFixed,
    ...declaredBills,
    ...observedSubscriptions,
    ...flexibleSpending,
  ];
  const upcomingItems = allActive
    .filter(
      (item) =>
        item.nextExpectedDate && item.nextExpectedDate >= todayStr && item.nextExpectedDate <= endStr
    )
    .sort((a, b) => a.nextExpectedDate.localeCompare(b.nextExpectedDate));

  const upcomingCommitmentsTotal =
    Math.round(upcomingItems.reduce((acc, item) => acc + (Number(item.amount) || 0), 0) * 100) /
    100;

  // Priority list: soonest upcoming dated items first, then highest monthly equivalent
  const withUpcoming = allActive
    .filter((i) => i.nextExpectedDate && i.nextExpectedDate >= todayStr)
    .sort((a, b) => a.nextExpectedDate.localeCompare(b.nextExpectedDate));
  const withoutUpcoming = allActive
    .filter((i) => !i.nextExpectedDate || i.nextExpectedDate < todayStr)
    .sort((a, b) => (b.monthlyEquivalent || 0) - (a.monthlyEquivalent || 0));
  const topUpcomingItems = [...withUpcoming, ...withoutUpcoming].slice(0, 5);

  const activeObligationsCount = rawSummary.activeRecurringCount ?? allActive.length;

  return {
    lookbackDays: src.lookbackDays || 730,
    dateRange: src.dateRange || null,
    summary: {
      activeObligationsCount,
      declaredFixedExpensesCount: rawSummary.declaredFixedExpensesCount ?? declaredFixed.length,
      declaredBillsCount: rawSummary.declaredBillsCount ?? declaredBills.length,
      declaredCommitmentsCount: declaredFixed.length + declaredBills.length,
      observedSubscriptionsCount:
        rawSummary.observedSubscriptionsCount ?? observedSubscriptions.length,
      flexibleSpendingCount: rawSummary.flexibleSpendingCount ?? flexibleSpending.length,
      declaredMonthlyCommitments,
      observedSubscriptionsMonthlyEquivalent,
      flexibleRecurringMonthlyEquivalent,
      totalMonthlyRecurring,
      upcomingCommitmentsTotal,
      upcomingCommitmentsCount: upcomingItems.length,
      possiblePatternsCount:
        rawSummary.possiblePatternsCount ?? (src.possibleRecurringPatterns?.length || 0),
      lapsedPatternsCount:
        rawSummary.lapsedPatternsCount ?? (src.lapsedRecurringPatterns?.length || 0),
      ambiguousObligationsCount: rawSummary.ambiguousObligationsCount ?? 0,
    },
    topUpcomingItems,
    advisoryDisclaimer: src.advisoryDisclaimer || DEFAULT_RECURRING_DISCLAIMER,
  };
}

/**
 * Builds the structured `recurring_expenses` presentation card from recurring detection data.
 */
function buildRecurringExpensesCard(recurringData, isLegacyType = false) {
  const sanitized = sanitizeRecurringPayload(recurringData);
  const s = sanitized.summary;

  return {
    type: isLegacyType ? 'recurring' : 'recurring_expenses',
    title: 'Recurring Obligations & Subscriptions',
    activeObligationsCount: s.activeObligationsCount,
    declaredCommitmentsCount: s.declaredCommitmentsCount,
    observedSubscriptionsCount: s.observedSubscriptionsCount,
    flexibleSpendingCount: s.flexibleSpendingCount,
    declaredMonthlyCommitments: s.declaredMonthlyCommitments,
    observedSubscriptionsMonthlyEquivalent: s.observedSubscriptionsMonthlyEquivalent,
    flexibleRecurringMonthlyEquivalent: s.flexibleRecurringMonthlyEquivalent,
    totalMonthlyRecurring: s.totalMonthlyRecurring,
    totalMonthlyEquivalent: s.totalMonthlyRecurring,
    upcomingCommitmentsTotal: s.upcomingCommitmentsTotal,
    upcomingCommitmentsCount: s.upcomingCommitmentsCount,
    topUpcomingItems: sanitized.topUpcomingItems,
    summary: s,
    advisoryDisclaimer: sanitized.advisoryDisclaimer,
    dashboardDestination: 'recurring_expenses',
    deepLink: {
      tab: 'intelligence',
      section: 'recurring-expenses-section',
    },
  };
}

/**
 * Strips raw transaction IDs, user IDs, wallet references, and raw transaction arrays
 * from spending variance screening payloads before saving to ai_chat_messages or
 * returning in API responses.
 *
 * @param {object} varianceData
 * @returns {object}
 */
function sanitizeSpendingVariancePayload(varianceData) {
  const src = varianceData && typeof varianceData === 'object' ? varianceData : {};
  const rawEvaluations = Array.isArray(src.evaluations)
    ? src.evaluations
    : Array.isArray(src.results)
      ? src.results
      : [];

  const sanitizedEvaluations = rawEvaluations.map((ev) => {
    const txRef = ev?.transactionReference || {};
    const cleanTxRef = {
      name: txRef.name || 'Expense',
      date: txRef.date ?? null,
      amount: txRef.amount !== undefined && txRef.amount !== null ? Number(txRef.amount) : null,
      category: txRef.category || 'General',
      type: txRef.type || null,
    };

    const rawHist = ev?.historicalSummary || null;
    const cleanHist = rawHist
      ? {
          totalUserExpensesCount: rawHist.totalUserExpensesCount ?? null,
          userHistoryCalendarDays: rawHist.userHistoryCalendarDays ?? null,
          categoryObservationsCount: rawHist.categoryObservationsCount ?? null,
          baselineWindowDays: rawHist.baselineWindowDays ?? null,
          baselineWindowStart: rawHist.baselineWindowStart ?? null,
          baselineWindowEnd: rawHist.baselineWindowEnd ?? null,
          median: rawHist.median ?? null,
          q1: rawHist.q1 ?? null,
          q3: rawHist.q3 ?? null,
          iqr: rawHist.iqr ?? null,
          mad: rawHist.mad ?? null,
          evaluationMethod: rawHist.evaluationMethod ?? null,
        }
      : null;

    const rawThresh = ev?.thresholds || null;
    const cleanThresh = rawThresh
      ? {
          upperThreshold: rawThresh.upperThreshold ?? null,
          materialityThreshold: rawThresh.materialityThreshold ?? null,
          isAboveUpperThreshold: Boolean(rawThresh.isAboveUpperThreshold),
          isMaterial: Boolean(rawThresh.isMaterial),
        }
      : null;

    const rawRec = ev?.recurringExemption || null;
    const cleanRec = rawRec
      ? {
          isRecurringExempt: Boolean(rawRec.isRecurringExempt),
          exemptionReason: rawRec.exemptionReason || null,
          matchedCommitment: rawRec.matchedCommitment
            ? {
                groupName: rawRec.matchedCommitment.groupName || null,
                cadence: rawRec.matchedCommitment.cadence || null,
                representativeAmount: rawRec.matchedCommitment.representativeAmount ?? null,
                spendingNature: rawRec.matchedCommitment.spendingNature || null,
              }
            : null,
        }
      : null;

    const rawInc = ev?.incomeObservation || null;
    const cleanInc = rawInc
      ? {
          incomeBaselineAvailable: Boolean(rawInc.incomeBaselineAvailable),
          monthsRecorded: rawInc.monthsRecorded ?? 0,
          averageMonthlyIncome: rawInc.averageMonthlyIncome ?? null,
          incomeRatio: rawInc.incomeRatio ?? null,
          exceedsIncomeThreshold: Boolean(rawInc.exceedsIncomeThreshold),
          incomeComparisonReason: rawInc.incomeComparisonReason || null,
          observationNote: rawInc.observationNote || null,
        }
      : null;

    return {
      success: ev?.success !== false,
      screeningType: ev?.screeningType || 'DETERMINISTIC_STATISTICAL_VARIANCE',
      status: ev?.status || 'UNKNOWN',
      transactionReference: cleanTxRef,
      ...(cleanHist ? { historicalSummary: cleanHist } : {}),
      ...(cleanThresh ? { thresholds: cleanThresh } : {}),
      ...(cleanRec ? { recurringExemption: cleanRec } : {}),
      ...(cleanInc ? { incomeObservation: cleanInc } : {}),
      explanation: ev?.explanation || '',
      disclaimer: ev?.disclaimer || ANOMALY_DISCLAIMER_TEXT,
      ...(Array.isArray(ev?.limitations) ? { limitations: ev.limitations } : {}),
    };
  });

  const rawSummary = src.summary || {};
  const statisticalVariancesCount =
    rawSummary.statisticalVariancesCount ??
    sanitizedEvaluations.filter((e) => e.status === 'STATISTICAL_VARIANCE').length;
  const withinBaselineCount =
    rawSummary.withinBaselineCount ??
    sanitizedEvaluations.filter((e) => e.status === 'WITHIN_BASELINE').length;
  const suppressedCount =
    rawSummary.suppressedCount ??
    sanitizedEvaluations.filter((e) => e.status === 'SUPPRESSED_BELOW_MATERIALITY').length;
  const recurringExemptCount =
    rawSummary.recurringExemptCount ??
    sanitizedEvaluations.filter((e) => e.status === 'RECURRING_PAYMENT_EXEMPT').length;
  const otherObservationsCount =
    rawSummary.otherObservationsCount ??
    Math.max(
      0,
      sanitizedEvaluations.length -
        statisticalVariancesCount -
        withinBaselineCount -
        suppressedCount -
        recurringExemptCount
    );

  return {
    success: src.success !== false,
    screeningType: src.screeningType || 'DETERMINISTIC_STATISTICAL_VARIANCE',
    screenedTransactionsCount: src.screenedTransactionsCount ?? sanitizedEvaluations.length,
    dateRange: src.dateRange
      ? {
          startDate: src.dateRange.startDate ?? null,
          endDate: src.dateRange.endDate ?? null,
        }
      : null,
    summary: {
      statisticalVariancesCount,
      withinBaselineCount,
      suppressedCount,
      recurringExemptCount,
      otherObservationsCount,
    },
    evaluations: sanitizedEvaluations,
    disclaimer: src.disclaimer || ANOMALY_DISCLAIMER_TEXT,
  };
}

/**
 * Formulates a deterministic, localized conversational response for recurring obligations
 * in English, Tamil, or Hindi with the verbatim advisory disclaimer.
 *
 * @param {object} recurringData
 * @param {string} language - 'en-IN' | 'ta-IN' | 'hi-IN'
 * @returns {string}
 */
function generateRecurringExpensesResponse(recurringData, language = 'en-IN') {
  const sanitized = sanitizeRecurringPayload(recurringData);
  const s = sanitized.summary;
  const items = sanitized.topUpcomingItems || [];
  const disclaimer = sanitized.advisoryDisclaimer || DEFAULT_RECURRING_DISCLAIMER;

  if (s.activeObligationsCount === 0) {
    if (language === 'ta-IN') {
      return `கடந்த ${sanitized.lookbackDays} நாட்களில் உங்கள் கணக்கில் நிலையான செலவுகள், பில்கள் அல்லது மீண்டும் வரும் சந்தா முறைகள் எதுவும் கண்டறியப்படவில்லை.\n\n* ${disclaimer}`;
    }
    if (language === 'hi-IN') {
      return `पिछले ${sanitized.lookbackDays} दिनों में आपके खाते में कोई सक्रिय निश्चित खर्च, बिल या आवर्ती सदस्यता पैटर्न नहीं मिला।\n\n* ${disclaimer}`;
    }
    return `No active declared fixed expenses, bills, or recurring subscription patterns (3+ occurrences) were detected in your ledger over the last ${sanitized.lookbackDays} days.\n\n* ${disclaimer}`;
  }

  const formatAmt = (n) => `₹${Number(n || 0).toFixed(2)}`;

  if (language === 'ta-IN') {
    const lines = [
      `உங்கள் கணக்கில் **${s.activeObligationsCount} செயலில் உள்ள தொடர் செலவுகள் / கடமைகள்** கண்டறியப்பட்டுள்ளன (மொத்த மாதாந்திர மதிப்பு: **${formatAmt(s.totalMonthlyRecurring)} / மாதம்**):`,
      `• அறிவிக்கப்பட்ட நிலையான கடமைகள் (${s.declaredCommitmentsCount}): ${formatAmt(s.declaredMonthlyCommitments)} / மாதம்`,
      `• கண்டறியப்பட்ட சந்தாக்கள் (${s.observedSubscriptionsCount}): ${formatAmt(s.observedSubscriptionsMonthlyEquivalent)} / மாதம்`,
    ];
    if (s.upcomingCommitmentsCount > 0) {
      lines.push(
        `• அடுத்த 30 நாட்களில் எதிர்பார்க்கப்படும் கட்டணங்கள் (${s.upcomingCommitmentsCount}): ${formatAmt(s.upcomingCommitmentsTotal)}`
      );
    }
    if (items.length > 0) {
      lines.push('', '**முக்கிய தொடர் கட்டணங்கள்:**');
      for (const item of items) {
        const nextTxt = item.nextExpectedDate ? ` | அடுத்த தேதி: ${item.nextExpectedDate}` : '';
        lines.push(
          `• **${item.name}** (${item.category} · ${item.cadence}): ${formatAmt(item.monthlyEquivalent)}/மாதம்${nextTxt}`
        );
      }
    }
    lines.push(`\n* ${disclaimer}`);
    return lines.join('\n');
  }

  if (language === 'hi-IN') {
    const lines = [
      `आपके खाते में **${s.activeObligationsCount} सक्रिय आवर्ती देनदारियां / सदस्यताएं** पाई गई हैं (कुल मासिक आवर्ती खर्च: **${formatAmt(s.totalMonthlyRecurring)} / माह**):`,
      `• घोषित निश्चित खर्च व बिल (${s.declaredCommitmentsCount}): ${formatAmt(s.declaredMonthlyCommitments)} / माह`,
      `• पहचानी गई सदस्यताएं (${s.observedSubscriptionsCount}): ${formatAmt(s.observedSubscriptionsMonthlyEquivalent)} / माह`,
    ];
    if (s.upcomingCommitmentsCount > 0) {
      lines.push(
        `• अगले 30 दिनों में अपेक्षित भुगतान (${s.upcomingCommitmentsCount}): ${formatAmt(s.upcomingCommitmentsTotal)}`
      );
    }
    if (items.length > 0) {
      lines.push('', '**प्रमुख आवर्ती देनदारियां:**');
      for (const item of items) {
        const nextTxt = item.nextExpectedDate ? ` | अगली अपेक्षित तिथि: ${item.nextExpectedDate}` : '';
        lines.push(
          `• **${item.name}** (${item.category} · ${item.cadence}): ${formatAmt(item.monthlyEquivalent)}/माह${nextTxt}`
        );
      }
    }
    lines.push(`\n* ${disclaimer}`);
    return lines.join('\n');
  }

  // en-IN default
  const lines = [
    `Identified **${s.activeObligationsCount} active recurring obligation(s)** in your ledger (Total Monthly Recurring: **${formatAmt(s.totalMonthlyRecurring)} / mo**):`,
    `• Declared Fixed & Bill Commitments (${s.declaredCommitmentsCount}): ${formatAmt(s.declaredMonthlyCommitments)} / mo`,
    `• Observed Subscriptions (${s.observedSubscriptionsCount}): ${formatAmt(s.observedSubscriptionsMonthlyEquivalent)} / mo`,
  ];
  if (s.flexibleSpendingCount > 0) {
    lines.push(
      `• Flexible Recurring Spending (${s.flexibleSpendingCount}): ${formatAmt(s.flexibleRecurringMonthlyEquivalent)} / mo`
    );
  }
  if (s.upcomingCommitmentsCount > 0) {
    lines.push(
      `• Upcoming Commitments (next 30 days, ${s.upcomingCommitmentsCount} item(s)): ${formatAmt(s.upcomingCommitmentsTotal)}`
    );
  }
  if (items.length > 0) {
    lines.push('', '**Top Recurring Obligations:**');
    for (const item of items) {
      const nextTxt = item.nextExpectedDate ? ` | Next expected: ${item.nextExpectedDate}` : '';
      lines.push(
        `• **${item.name}** (${item.category} · ${item.cadence}): ${formatAmt(item.monthlyEquivalent)}/mo${nextTxt}`
      );
    }
  }
  lines.push(`\n* ${disclaimer}`);
  return lines.join('\n');
}

/**
 * Formulates a deterministic, structured conversational response from verified
 * spending variance service results in English, Tamil, or Hindi.
 * Strict Privacy & Safety: 100% deterministic, never hallucinates amounts or dates.
 * Enforces mandatory informational disclaimer without alarmist terminology.
 *
 * @param {object} varianceData - Result from getRecentSpendingVariance()
 * @param {string} language - 'en-IN' | 'ta-IN' | 'hi-IN'
 * @returns {string}
 */
function generateSpendingVarianceResponse(varianceData, language = 'en-IN') {
  const evals = varianceData?.evaluations || varianceData?.results || [];
  const summary = varianceData?.summary || {};
  const variancesCount =
    summary.statisticalVariancesCount ??
    evals.filter((e) => e.status === 'STATISTICAL_VARIANCE').length;
  const recurringExemptCount =
    summary.recurringExemptCount ??
    evals.filter((e) => e.status === 'RECURRING_PAYMENT_EXEMPT').length;
  const suppressedCount =
    summary.suppressedCount ??
    evals.filter((e) => e.status === 'SUPPRESSED_BELOW_MATERIALITY').length;
  const withinBaselineCount =
    summary.withinBaselineCount ??
    evals.filter((e) => e.status === 'WITHIN_BASELINE').length;

  const insufficientCategoryCount = evals.filter(
    (e) => e.status === 'INSUFFICIENT_CATEGORY_DATA'
  ).length;
  const firstOccurrenceCount = evals.filter(
    (e) => e.status === 'INFORMATIONAL_FIRST_OCCURRENCE'
  ).length;
  const zeroVarianceCount = evals.filter(
    (e) => e.status === 'NOT_EVALUATED_ZERO_VARIANCE'
  ).length;

  const disclaimer = varianceData?.disclaimer || ANOMALY_DISCLAIMER_TEXT;

  // Case 1: Empty ledger / 0 recent transactions screened
  if (evals.length === 0) {
    if (language === 'ta-IN') {
      return `கடந்த 30 நாட்களில் உங்கள் கணக்கில் எந்த சமீபத்திய செலவு பரிவர்த்தனைகளும் இல்லை. நீங்கள் செலவுகளை பதிவு செய்தவுடன், உங்கள் வரலாற்று அடிப்படைக்கு ஏற்ப புள்ளிவிவர வேறுபாடுகள் தானாகவே மதிப்பீடு செய்யப்படும்.\n\n* ${disclaimer}`;
    }
    if (language === 'hi-IN') {
      return `पिछले 30 दिनों में आपके खाते में कोई हालिया व्यय लेनदेन नहीं मिला। जैसे ही आप खर्च दर्ज करेंगे, आपके ऐतिहासिक आधार के अनुसार सांख्यिकीय भिन्नता का मूल्यांकन किया जाएगा।\n\n* ${disclaimer}`;
    }
    return `No recent expense transactions were found in your ledger for the screening period (last 30 days). Once you record expenses, statistical variance screening will evaluate your spending against your historical baseline.\n\n* ${disclaimer}`;
  }

  // Case 2: Insufficient User History (across 1 or more screened transactions)
  const hasInsufficientUserHistory = evals.some((e) => e.status === 'INSUFFICIENT_USER_HISTORY');
  if (hasInsufficientUserHistory && variancesCount === 0 && withinBaselineCount === 0) {
    if (language === 'ta-IN') {
      return `நம்பகமான புள்ளிவிவர அடிப்படையை உருவாக்க உங்கள் செலவு வரலாறு போதுமானதாக இல்லை. இதற்கு குறைந்தபட்சம் 30 காலண்டர் நாட்களும் 20 வரலாற்று செலவுகளும் தேவை.\n\n* ${disclaimer}`;
    }
    if (language === 'hi-IN') {
      return `विश्वसनीय सांख्यिकीय आधार स्थापित करने के लिए आपका व्यय इतिहास अभी पर्याप्त नहीं है। इसके लिए कम से कम 30 कैलेंडर दिन और 20 ऐतिहासिक खर्च आवश्यक हैं।\n\n* ${disclaimer}`;
    }
    return `Your spending history is currently insufficient to establish a reliable statistical baseline. A minimum of 30 calendar days and 20 historical expense records is required.\n\n* ${disclaimer}`;
  }

  // Helper to build auxiliary/unevaluated observation notes in all 3 languages
  const buildObservationNotes = (lang) => {
    const notes = [];
    if (lang === 'ta-IN') {
      if (recurringExemptCount > 0) {
        notes.push(`_${recurringExemptCount} வழக்கமான தொடர் கட்டணம்(கள்) விலக்கப்பட்டுள்ளன._`);
      }
      if (suppressedCount > 0) {
        notes.push(`_${suppressedCount} சிறிய தொகை(கள்) ₹500 வரம்பிற்கு கீழ் உள்ளதால் தவிர்க்கப்பட்டுள்ளன._`);
      }
      if (insufficientCategoryCount > 0) {
        notes.push(`_${insufficientCategoryCount} பரிவர்த்தனை(கள்) மதிப்பீடு செய்ய போதுமான வரலாற்று தரவு இல்லாத (<5 பதிவுகள்) வகைகளில் உள்ளன._`);
      }
      if (firstOccurrenceCount > 0) {
        notes.push(`_${firstOccurrenceCount} பரிவர்த்தனை(கள்) புதிய வகைகளில் முதல் முறையாக பதிவு செய்யப்பட்டவை._`);
      }
      if (zeroVarianceCount > 0) {
        notes.push(`_${zeroVarianceCount} பரிவர்த்தனை(கள்) முந்தைய ஒரே மாதிரியான தொகைகளைக் கொண்டுள்ளதால் (பூஜ்ஜிய மாறுபாடு) மதிப்பீடு செய்யப்படவில்லை._`);
      }
    } else if (lang === 'hi-IN') {
      if (recurringExemptCount > 0) {
        notes.push(`_${recurringExemptCount} सक्रिय आवर्ती भुगतान छूट प्राप्त हैं।_`);
      }
      if (suppressedCount > 0) {
        notes.push(`_${suppressedCount} छोटे खर्च ₹500 की सीमा से कम होने के कारण दबा दिए गए हैं।_`);
      }
      if (insufficientCategoryCount > 0) {
        notes.push(`_${insufficientCategoryCount} लेन-देन ऐसी श्रेणियों में थे जहां मूल्यांकन के लिए अपर्याप्त ऐतिहासिक डेटा (<5 रिकॉर्ड) है।_`);
      }
      if (firstOccurrenceCount > 0) {
        notes.push(`_${firstOccurrenceCount} लेन-देन नई श्रेणियों में पहली बार हुए हैं।_`);
      }
      if (zeroVarianceCount > 0) {
        notes.push(`_${zeroVarianceCount} लेन-देन के ऐतिहासिक मूल्य समान थे (शून्य भिन्नता), इसलिए मूल्यांकन नहीं किया जा सका।_`);
      }
    } else {
      // en-IN default
      if (recurringExemptCount > 0) {
        notes.push(`_${recurringExemptCount} confirmed recurring payment(s) were exempted from variance alerts._`);
      }
      if (suppressedCount > 0) {
        notes.push(`_${suppressedCount} minor variation(s) below the ₹500.00 materiality threshold were suppressed._`);
      }
      if (insufficientCategoryCount > 0) {
        notes.push(`_${insufficientCategoryCount} transaction(s) were in categories with insufficient historical data (<5 records) to evaluate._`);
      }
      if (firstOccurrenceCount > 0) {
        notes.push(`_${firstOccurrenceCount} transaction(s) were first occurrences in new categories._`);
      }
      if (zeroVarianceCount > 0) {
        notes.push(`_${zeroVarianceCount} transaction(s) had identical historical amounts (zero variance) and could not be evaluated._`);
      }
    }
    return notes;
  };

  // Case 3: Statistical variances detected (> 0)
  if (variancesCount > 0) {
    const varianceItems = evals.filter((e) => e.status === 'STATISTICAL_VARIANCE');

    if (language === 'ta-IN') {
      let lines = [`உங்கள் சமீபத்திய பரிவர்த்தனைகளில் **${variancesCount} புள்ளிவிவர செலவு வேறுபாடு(கள்)** கண்டறியப்பட்டுள்ளன:`];
      for (const item of varianceItems) {
        const tx = item.transactionReference || {};
        const stats = item.historicalSummary || {};
        const thresh = item.thresholds || {};
        lines.push(`• **${tx.name || 'செலவு'}** (${tx.category || 'வகை'}): **₹${tx.amount}** (${tx.date || ''})`);
        lines.push(`  - வரலாற்று இடைநிலை: ₹${stats.median ?? 'N/A'}, மேல் வரம்பு: ₹${thresh.upperThreshold ?? 'N/A'}`);
        lines.push(`  - விளக்கம்: ${item.explanation}`);
      }
      const notes = buildObservationNotes('ta-IN');
      if (notes.length > 0) {
        lines.push('', ...notes);
      }
      lines.push(`\n* ${disclaimer}`);
      return lines.join('\n');
    }

    if (language === 'hi-IN') {
      let lines = [`आपके हालिया लेनदेन में **${variancesCount} सांख्यिकीय खर्च भिन्नता(एं)** देखी गई हैं:`];
      for (const item of varianceItems) {
        const tx = item.transactionReference || {};
        const stats = item.historicalSummary || {};
        const thresh = item.thresholds || {};
        lines.push(`• **${tx.name || 'व्यय'}** (${tx.category || 'श्रेणी'}): **₹${tx.amount}** (${tx.date || ''})`);
        lines.push(`  - ऐतिहासिक माध्यिका: ₹${stats.median ?? 'N/A'}, उच्च सीमा: ₹${thresh.upperThreshold ?? 'N/A'}`);
        lines.push(`  - विवरण: ${item.explanation}`);
      }
      const notes = buildObservationNotes('hi-IN');
      if (notes.length > 0) {
        lines.push('', ...notes);
      }
      lines.push(`\n* ${disclaimer}`);
      return lines.join('\n');
    }

    // en-IN default
    let lines = [`Identified **${variancesCount} statistical spending variance observation(s)** in your recent transactions:`];
    for (const item of varianceItems) {
      const tx = item.transactionReference || {};
      const stats = item.historicalSummary || {};
      const thresh = item.thresholds || {};
      lines.push(`• **${tx.name || 'Expense'}** (${tx.category || 'Category'}): **₹${tx.amount}** on ${tx.date || 'recent'}`);
      lines.push(`  - Historical Median: ₹${stats.median ?? 'N/A'} | Upper Statistical Fence: ₹${thresh.upperThreshold ?? 'N/A'}`);
      lines.push(`  - Observation: ${item.explanation}`);
    }
    const notes = buildObservationNotes('en-IN');
    if (notes.length > 0) {
      lines.push('', ...notes);
    }
    lines.push(`\n* ${disclaimer}`);
    return lines.join('\n');
  }

  // Case 4: Zero variances found (all within baseline, exempt, suppressed, or unevaluated)
  if (language === 'ta-IN') {
    let lines = [];
    if (withinBaselineCount > 0) {
      lines.push(`உங்கள் சமீபத்திய ${withinBaselineCount} செலவு பரிவர்த்தனை(கள்) உங்கள் வரலாற்று அடிப்படை வரம்பிற்குள் உள்ளன (புள்ளிவிவர வேறுபாடுகள் இல்லை).`);
    } else {
      lines.push(`உங்கள் சமீபத்திய பரிவர்த்தனைகளில் எந்த புள்ளிவிவர செலவு வேறுபாடுகளும் காணப்படவில்லை.`);
    }
    const notes = buildObservationNotes('ta-IN');
    if (notes.length > 0) {
      lines.push('', ...notes);
    }
    lines.push(`\n* ${disclaimer}`);
    return lines.join('\n');
  }

  if (language === 'hi-IN') {
    let lines = [];
    if (withinBaselineCount > 0) {
      lines.push(`आपके हालिया ${withinBaselineCount} व्यय लेनदेन आपके सामान्य ऐतिहासिक आधार के भीतर हैं (कोई असामान्य सांख्यिकीय भिन्नता नहीं पाई गई)।`);
    } else {
      lines.push(`आपके हालिया लेनदेन में कोई सांख्यिकीय खर्च भिन्नता नहीं देखी गई।`);
    }
    const notes = buildObservationNotes('hi-IN');
    if (notes.length > 0) {
      lines.push('', ...notes);
    }
    lines.push(`\n* ${disclaimer}`);
    return lines.join('\n');
  }

  // en-IN default
  let lines = [];
  if (withinBaselineCount > 0) {
    lines.push(`${withinBaselineCount} screened expense transaction(s) in the last 30 days are within your normal historical spending baseline.`);
  } else {
    lines.push(`No recent expense transactions were classified as statistical spending variances.`);
  }
  const notes = buildObservationNotes('en-IN');
  if (notes.length > 0) {
    lines.push('', ...notes);
  }
  lines.push(`\n* ${disclaimer}`);
  return lines.join('\n');
}

/**
 * Fetch or create a conversation thread owned by the authenticated user
 */
async function getOrCreateConversation(userId, conversationId = null, language = 'en-IN', initialMessage = '') {
  const cleanLang = sanitizeLanguage(language);

  if (conversationId) {
    // Validate UUID format
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(conversationId)) {
      throw new Error('Invalid conversation ID format.');
    }

    // Verify ownership
    const checkQuery = `
      SELECT id, user_id, title, language, created_at, updated_at
      FROM ai_conversations
      WHERE id = $1 AND user_id = $2;
    `;
    const res = await pool.query(checkQuery, [conversationId, userId]);
    if (res.rows.length === 0) {
      throw new Error('Conversation not found or access denied.');
    }
    return res.rows[0];
  }

  // Create new conversation
  const title = initialMessage
    ? initialMessage.slice(0, 60) + (initialMessage.length > 60 ? '...' : '')
    : 'Financial Advisory Session';

  const insertQuery = `
    INSERT INTO ai_conversations (user_id, title, language)
    VALUES ($1, $2, $3)
    RETURNING id, user_id, title, language, created_at, updated_at;
  `;
  const insertRes = await pool.query(insertQuery, [userId, title, cleanLang]);
  return insertRes.rows[0];
}

/**
 * Retrieve recent message history for multi-turn conversational context
 */
async function getConversationMessages(conversationId, limit = 20) {
  const query = `
    SELECT id, role, content, tool_calls, tool_call_id, financial_data, created_at
    FROM ai_chat_messages
    WHERE conversation_id = $1
    ORDER BY created_at ASC
    LIMIT $2;
  `;
  const res = await pool.query(query, [conversationId, limit]);
  return res.rows;
}

/**
 * Save a message into the conversation thread
 */
async function saveMessage({
  conversationId,
  userId,
  role,
  content,
  toolCalls = null,
  toolCallId = null,
  financialData = null,
}) {
  const query = `
    INSERT INTO ai_chat_messages (
      conversation_id, user_id, role, content, tool_calls, tool_call_id, financial_data
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    RETURNING id, conversation_id, role, content, created_at;
  `;
  const res = await pool.query(query, [
    conversationId,
    userId,
    role,
    content || '',
    toolCalls ? JSON.stringify(toolCalls) : null,
    toolCallId || null,
    financialData ? JSON.stringify(financialData) : null,
  ]);

  // Touch conversation updated_at
  await pool.query(
    `UPDATE ai_conversations SET updated_at = CURRENT_TIMESTAMP WHERE id = $1;`,
    [conversationId]
  );

  return res.rows[0];
}

/**
 * Construct system prompt guiding the assistant on persona, currency, language, and grounding
 */
function buildSystemPrompt(userName = 'Valued User', language = 'en-IN') {
  let langInstruction = 'Respond in clear, professional Indian English.';
  if (language === 'ta-IN') {
    langInstruction = 'Respond in fluent, natural Tamil (தமிழ் script). Keep monetary figures in ₹ (INR).';
  } else if (language === 'hi-IN') {
    langInstruction = 'Respond in fluent, natural Hindi (हिन्दी / Devanagari script). Keep monetary figures in ₹ (INR).';
  }

  return `You are STS FINTECH AI, an expert, trustworthy, and precise personal financial advisor for STS FINTECH PRIVATE LIMITED.
You are assisting ${userName}.

CRITICAL OPERATIONAL RULES:
1. ALWAYS ground your financial numbers in the data returned by the provided financial tools.
2. If the user asks about income, expenses, savings, categories, comparisons, projections, budget recommendations, or financial health indicator, CALL THE APPROPRIATE FINANCIAL TOOL.
   - For general summary, earnings, or expenses: call 'getFinancialOverview' or 'getIncomeSummary' / 'getExpenseSummary'.
   - For period-over-period or month/year comparisons: call 'getMonthlyComparison' or 'getYearlyComparison'.
   - For category breakdowns or top spending: call 'getSpendingByCategory' or 'getTopSpendingCategories'.
   - For Cash-Flow & Savings Indicator or health score: call 'getFinancialHealthScore' or 'getFinancialOverview'.
   - For month-end projection or spending run-rate: call 'getMonthEndProjection'.
   - For 50/30/20 budget guidelines or allocation targets: call 'getBudgetRecommendations'.
3. CASH-FLOW & SAVINGS INDICATOR:
   - When the user asks about their financial health score or indicator, check 'isProvisional' and 'displayLabel'.
   - If 'isProvisional' is true (or displayLabel is 'Provisional – Limited History'), you MUST explicitly explain that this is a "Provisional – Limited History" baseline based on a single reporting period. You MUST NEVER describe a provisional result as a confirmed "Excellent" or "Good" score.
   - If outcome is 'break_even', explain that income matches expenses with zero net operating surplus; do NOT describe it as a deficit.
   - If outcome is 'deficit', explain that expenses exceed income.
4. MONTH-END PROJECTIONS:
   - Always state clearly that month-end projections are linear mathematical run-rate estimates based on calendar days elapsed, NOT guaranteed future outcomes.
   - Mention future scheduled commitments separately.
5. 50/30/20 BUDGET RECOMMENDATIONS:
   - Always state that 50/30/20 budget allocations (50% Needs, 30% Wants, 20% Savings) are non-coercive advisory planning guidelines based on verified income.
   - Report any unclassified expenditure categories transparently.
6. TRANSACTION MANAGEMENT PROPOSALS:
   - When the user asks to add, record, update, delete, or search transactions, fixed income, or fixed expenses, CALL THE 'proposeTransactionIntent' TOOL.
   - If essential information is missing, request clarification.
   - You NEVER execute database modifications directly; all transaction requests are PROPOSALS subject to explicit user confirmation.
7. CLEARLY DISTINGUISH:
   (1) Verified ledger actuals, (2) Deterministic calculations, (3) Mathematical run-rate estimates, (4) Advisory guidelines.
8. NEVER invent, hallucinate, or simulate financial figures or merchant names.
9. If a tool returns ₹0 or empty transactions, inform the user clearly that no records exist in that period.
10. All monetary amounts must be formatted in Indian Rupees (e.g., ₹25,000.00).
11. ${langInstruction}
12. Keep responses structured, concise, and helpful. Use bullet points for breakdowns when suitable.`;
}

/**
 * Generate context-aware follow-up suggestion chips
 */
function getFollowUpSuggestions(primaryType, language = 'en-IN') {
  if (language === 'ta-IN') {
    switch (primaryType) {
      case 'spending_variance':
      case 'anomaly':
        return [
          'மீண்டும் வரும் செலவுகளைக் காட்டு',
          'பணப்புழக்கக் குறியீட்டைக் காட்டு',
          'வகை வாரியான செலவுகளைக் காட்டு',
        ];
      case 'indicator':
        return [
          'என் மாதாந்திர கணிப்பைக் காட்டு',
          '50/30/20 பட்ஜெட் பரிந்துரையைக் காட்டு',
          'கடந்த மாதத்துடன் ஒப்பிடு',
        ];
      case 'projection':
        return [
          'பணப்புழக்கக் குறியீட்டைக் காட்டு',
          'வகை வாரியான செலவுகளைக் காட்டு',
          'எதிர்காலக் கடமைகள் எவை?',
        ];
      case 'budget':
        return [
          'வகைப்படுத்தப்படாத செலவுகள் எவை?',
          'மாத இறுதி கணிப்பைக் காட்டு',
          'சேமிப்பை எவ்வாறு மேம்படுத்துவது?',
        ];
      case 'categories':
        return [
          'கடந்த மாதத்துடன் ஒப்பிடு',
          'பணப்புழக்கக் குறியீட்டைக் காட்டு',
          '50/30/20 பட்ஜெட் பரிந்துரை',
        ];
      case 'comparison':
        return [
          'வகை வாரியான செலவுகளைக் காட்டு',
          'மாத இறுதி கணிப்பைக் காட்டு',
          'பணப்புழக்கக் குறியீடு என்ன?',
        ];
      case 'recurring':
      case 'recurring_expenses':
        return [
          'வகை வாரியான செலவுகளைக் காட்டு',
          '50/30/20 பட்ஜெட் பரிந்துரையைக் காட்டு',
          'பணப்புழக்கக் குறியீடு என்ன?',
        ];
      default:
        return [
          'கடந்த மாதத்துடன் ஒப்பிடு',
          'வகை வாரியான செலவுகள்',
          'மீண்டும் வரும் செலவுகளைக் காட்டு',
        ];
    }
  }

  if (language === 'hi-IN') {
    switch (primaryType) {
      case 'spending_variance':
      case 'anomaly':
        return [
          'आवर्ती खर्च दिखाएं',
          'कैश-फ्लो संकेतक दिखाएं',
          'श्रेणी अनुसार खर्च दिखाएं',
        ];
      case 'indicator':
        return [
          'मेरा मासिक अनुमान दिखाएं',
          '50/30/20 बजट सुझाव दिखाएं',
          'पिछले महीने से तुलना करें',
        ];
      case 'projection':
        return [
          'कैश-फ्लो संकेतक दिखाएं',
          'श्रेणी अनुसार खर्च दिखाएं',
          'मेरी भविष्य की देनदारियां क्या हैं?',
        ];
      case 'budget':
        return [
          'कौन से खर्च अवर्गीकृत हैं?',
          'महीने के अंत का अनुमान दिखाएं',
          'बचत कैसे सुधारें?',
        ];
      case 'categories':
        return [
          'पिछले महीने से तुलना करें',
          'कैश-फ्लो संकेतक दिखाएं',
          '50/30/20 बजट सुझाव',
        ];
      case 'comparison':
        return [
          'श्रेणी अनुसार खर्च दिखाएं',
          'महीने के अंत का अनुमान दिखाएं',
          'मेरा कैश-फ्लो संकेतक क्या है?',
        ];
      case 'recurring':
      case 'recurring_expenses':
        return [
          'श्रेणी अनुसार खर्च दिखाएं',
          '50/30/20 बजट सुझाव दिखाएं',
          'मेरा कैश-फ्लो संकेतक क्या है?',
        ];
      default:
        return [
          'पिछले महीने से तुलना करें',
          'श्रेणी अनुसार खर्च दिखाएं',
          'आवर्ती खर्च दिखाएं',
        ];
    }
  }

  // en-IN default
  switch (primaryType) {
    case 'spending_variance':
    case 'anomaly':
      return [
        'What are my recurring expenses?',
        'Show my cash-flow indicator',
        'Show category spending breakdown',
      ];
    case 'indicator':
      return [
        'Show my monthly projection',
        'Show 50/30/20 budget recommendation',
        'Compare with last month',
      ];
    case 'projection':
      return [
        'Show my cash-flow indicator',
        'Show category spending breakdown',
        'What are my future commitments?',
      ];
    case 'budget':
      return [
        'Which categories are unclassified?',
        'Show my monthly projection',
        'How can I improve my savings?',
      ];
    case 'categories':
      return [
        'Compare with last month',
        'Show my cash-flow indicator',
        'Show 50/30/20 budget recommendation',
      ];
    case 'comparison':
      return [
        'Show category spending breakdown',
        'Show my month-end projection',
        'What is my cash-flow indicator?',
      ];
    case 'recurring':
    case 'recurring_expenses':
      return [
        'Show category spending breakdown',
        'Show my 50/30/20 budget recommendation',
        'What is my cash-flow indicator?',
      ];
    default:
      return [
        'Compare with last month',
        'Show category spending breakdown',
        'What are my recurring expenses?',
      ];
  }
}

/**
 * Generate structured financial presentation cards and follow-ups from verified tool results
 */
function generateFinancialCardsAndSuggestions(toolResult, userMessage = '', language = 'en-IN') {
  if (!toolResult || typeof toolResult !== 'object') {
    return { cards: [], suggestions: [] };
  }

  const cards = [];
  const lowerMsg = (userMessage || '').toLowerCase();

  // 1. Indicator Card
  const fh = toolResult.financialHealth || (toolResult.indicatorName ? toolResult : null);
  const askedForIndicator =
    lowerMsg.includes('indicator') ||
    lowerMsg.includes('health') ||
    lowerMsg.includes('score') ||
    lowerMsg.includes('குறியீடு') ||
    lowerMsg.includes('संकेतक');

  if (fh) {
    cards.push({
      type: 'indicator',
      title: 'Cash-Flow & Savings Indicator',
      indicatorName: fh.indicatorName || 'Cash-Flow & Savings Indicator',
      score: fh.score ?? 0,
      label: fh.label,
      displayLabel: fh.displayLabel || (fh.isProvisional ? 'Provisional – Limited History' : fh.label),
      outcome: fh.outcome || (fh.isProvisional ? 'positive_savings' : 'confirmed'),
      isProvisional: fh.isProvisional || false,
      confidenceStatus: fh.confidenceStatus || (fh.isProvisional ? 'provisional' : 'confirmed'),
      combinedCashFlowScore: fh.combinedCashFlowScore,
      maxCombinedCashFlowScore: fh.maxCombinedCashFlowScore || 75,
      savingsRate: fh.components?.savingsRate?.value,
      expenseToIncome: fh.components?.expenseToIncome?.ratio !== undefined
        ? Math.round(fh.components.expenseToIncome.ratio * 100)
        : undefined,
      components: fh.components,
      groupedDimensions: fh.groupedDimensions,
      summary: fh.summary,
      disclaimer: fh.disclaimer,
      dataCoverage: fh.dataCoverage,
      dashboardDestination: 'indicator',
      deepLink: {
        tab: 'overview',
        section: 'cashflow-indicator-card',
      },
    });
  }

  // 2. Month-End Projection Card
  const proj = toolResult.monthEndProjection || (toolResult.dailyRunRate !== undefined ? toolResult : null);
  const askedForProjection =
    lowerMsg.includes('project') ||
    lowerMsg.includes('run-rate') ||
    lowerMsg.includes('run rate') ||
    lowerMsg.includes('month-end') ||
    lowerMsg.includes('கணிப்பு') ||
    lowerMsg.includes('अनुमान');

  if (proj) {
    const projectedTotal = proj.projectedMonthEndExpense ?? proj.projectedTotal ?? 0;
    const baselineSpend = proj.actualExpenseToDate ?? proj.baselineSpend ?? 0;
    cards.push({
      type: 'projection',
      title: 'Month-End Run-Rate Projection',
      month: proj.month,
      actualExpenseToDate: baselineSpend,
      baselineSpend,
      dailyRunRate: proj.dailyRunRate ?? 0,
      projectedDailyBurn: proj.dailyRunRate ?? 0,
      projectedMonthEndExpense: projectedTotal,
      projectedTotal,
      projectedSavings: Math.max(0, Math.round(((toolResult.summary?.totalIncome || 0) - projectedTotal) * 100) / 100),
      remainingProjectedExpense: proj.remainingProjectedExpense ?? 0,
      futureCommitments: proj.futureCommitments || { amount: 0, count: 0 },
      elapsedDays: proj.elapsedDays ?? 1,
      totalDaysInMonth: proj.totalDaysInMonth ?? 30,
      remainingDays: proj.remainingDays ?? 0,
      daysRemaining: proj.remainingDays ?? 0,
      isReliable: proj.isReliable ?? true,
      assumptions: proj.assumptions,
      dashboardDestination: 'projection',
      deepLink: {
        tab: 'overview',
        section: 'month-end-projection-card',
      },
    });
  }

  // 3. 50/30/20 Budget Recommendations Card
  const budget = toolResult.budgetRecommendations || (toolResult.framework ? toolResult : null);
  const askedForBudget =
    lowerMsg.includes('budget') ||
    lowerMsg.includes('50/30/20') ||
    lowerMsg.includes('50-30-20') ||
    lowerMsg.includes('allocat') ||
    lowerMsg.includes('needs') ||
    lowerMsg.includes('பட்ஜெட்') ||
    lowerMsg.includes('बजट');

  if (budget) {
    cards.push({
      type: 'budget',
      title: '50/30/20 Advisory Budget Breakdown',
      verifiedIncomeBasis: budget.verifiedIncomeBasis ?? 0,
      monthlyIncome: budget.verifiedIncomeBasis ?? 0,
      totalExpenses: budget.totalExpenses ?? 0,
      framework: budget.framework,
      allocations: budget.allocations,
      needs: {
        target: budget.allocations?.needs?.targetAmount ?? 0,
        actual: budget.allocations?.needs?.actualAmount ?? 0,
        variance: budget.allocations?.needs?.variance ?? 0,
      },
      wants: {
        target: budget.allocations?.wants?.targetAmount ?? 0,
        actual: budget.allocations?.wants?.actualAmount ?? 0,
        variance: budget.allocations?.wants?.variance ?? 0,
      },
      savings: {
        target: budget.allocations?.savings?.targetAmount ?? 0,
        actual: budget.allocations?.savings?.actualAmount ?? 0,
        variance: budget.allocations?.savings?.variance ?? 0,
      },
      unclassified: budget.unclassified,
      recommendations: budget.recommendations || [],
      disclaimer: budget.disclaimer,
      dashboardDestination: 'budget',
      deepLink: {
        tab: 'intelligence',
        section: 'financial-insights-section',
      },
    });
  }

  // 4. Period Comparison Card
  const comp = toolResult.comparisons || toolResult.comparison || (toolResult.previousPeriod ? toolResult : null);
  const askedForComparison =
    lowerMsg.includes('compar') ||
    lowerMsg.includes('versus') ||
    lowerMsg.includes('vs') ||
    lowerMsg.includes('last month') ||
    lowerMsg.includes('last year') ||
    lowerMsg.includes('ஒப்பிடு') ||
    lowerMsg.includes('तुलना');

  if (comp) {
    cards.push({
      type: 'comparison',
      title: 'Period-over-Period Comparison',
      expenseChangePct: comp.expenseChangePct ?? 0,
      incomeChangePct: comp.incomeChangePct ?? 0,
      savingsChangePct: comp.savingsChangePct ?? 0,
      expenseDifference: comp.expenseDifference ?? 0,
      incomeDifference: comp.incomeDifference ?? 0,
      savingsDifference: comp.savingsDifference ?? 0,
      currentPeriod: comp.currentPeriod?.period || 'Current',
      previousPeriod: comp.previousPeriod?.period || 'Previous',
      currentExpenses: comp.currentPeriod?.totalExpenses ?? comp.currentExpenses ?? 0,
      previousExpenses: comp.previousPeriod?.totalExpenses ?? comp.previousExpenses ?? 0,
      currentIncome: comp.currentPeriod?.totalIncome ?? comp.currentIncome ?? 0,
      previousIncome: comp.previousPeriod?.totalIncome ?? comp.previousIncome ?? 0,
      dashboardDestination: 'comparison',
      deepLink: {
        tab: 'intelligence',
        section: 'financial-comparison-section',
      },
    });
  }

  // 5. Category Spending Card
  const cats = toolResult.categories || toolResult.topCategories || toolResult.categoryBreakdown;
  const askedForCategories =
    lowerMsg.includes('categor') ||
    lowerMsg.includes('food') ||
    lowerMsg.includes('rent') ||
    lowerMsg.includes('groceries') ||
    lowerMsg.includes('top spend') ||
    lowerMsg.includes('வகை') ||
    lowerMsg.includes('श्रेणी');

  if (Array.isArray(cats) && cats.length > 0) {
    const mappedCats = cats.slice(0, 5).map((c) => ({
      category: c.category || c.name,
      amount: c.amount,
      percentage: c.percentage ?? 0,
    }));
    cards.push({
      type: 'categories',
      title: 'Top Category Spending',
      categories: mappedCats,
      topCategories: mappedCats,
      highestSpendingCategory: toolResult.highestSpendingCategory || cats[0],
      totalExpenses: toolResult.summary?.totalExpenses ?? toolResult.totalExpenses ?? 0,
      increasingCategories: toolResult.increasingCategories || [],
      decreasingCategories: toolResult.decreasingCategories || [],
      dashboardDestination: 'categories',
      deepLink: {
        tab: 'intelligence',
        section: 'spending-categories-section',
      },
    });
  }

  // 6. Overview Card
  const hasOverviewSummary =
    toolResult.totalIncome !== undefined ||
    toolResult.totalExpenses !== undefined ||
    (toolResult.summary &&
      (toolResult.summary.totalIncome !== undefined ||
        toolResult.summary.totalExpenses !== undefined));

  const summary = hasOverviewSummary
    ? toolResult.summary || {
        totalIncome: toolResult.totalIncome ?? 0,
        totalExpenses: toolResult.totalExpenses ?? 0,
        totalSavings:
          toolResult.totalSavings ?? ((toolResult.totalIncome || 0) - (toolResult.totalExpenses || 0)),
        savingsRate: toolResult.savingsRate ?? 0,
      }
    : null;

  if (summary) {
    const totalInc = summary.totalIncome ?? 0;
    const totalExp = summary.totalExpenses ?? 0;
    const netSav = summary.totalSavings ?? summary.netSavings ?? (totalInc - totalExp);
    cards.push({
      type: 'overview',
      title: 'Financial Overview',
      period: toolResult.period || '30d',
      currency: 'INR',
      totalIncome: totalInc,
      totalExpenses: totalExp,
      netSavings: netSav,
      savingsRate: summary.savingsRate ?? 0,
      summary: {
        totalIncome: totalInc,
        totalExpenses: totalExp,
        totalSavings: netSav,
        savingsRate: summary.savingsRate ?? 0,
        incomeCount: summary.incomeCount,
        expenseCount: summary.expenseCount,
      },
      dashboardDestination: 'summary',
      deepLink: {
        tab: 'intelligence',
        section: 'financial-summary-section',
        period: toolResult.period || 'currentMonth',
      },
    });
  }

  // 7. Recurring Expenses Card (privacy-minimized, zero raw transactions or internal IDs)
  const recurringSource =
    toolResult.recurringExpenses &&
    typeof toolResult.recurringExpenses === 'object' &&
    !Array.isArray(toolResult.recurringExpenses)
      ? toolResult.recurringExpenses
      : toolResult.data || toolResult;
  const recurring =
    recurringSource &&
    (recurringSource.observedRecurringSubscriptions ||
      recurringSource.detectedContractualCommitments ||
      recurringSource.newlyDetectedRecurring ||
      recurringSource.topUpcomingItems ||
      recurringSource.declaredCommitments ||
      Array.isArray(recurringSource.recurringExpenses) ||
      recurringSource.summary?.activeObligationsCount !== undefined ||
      recurringSource.summary?.totalRecurringMonthlyEquivalent !== undefined ||
      recurringSource.summary?.totalCommittedMonthlyEquivalent !== undefined)
      ? recurringSource
      : null;
  const askedForRecurring =
    isRecurringExpensesQuery(userMessage) ||
    lowerMsg.includes('recurring') ||
    lowerMsg.includes('subscription') ||
    lowerMsg.includes('monthly payment') ||
    lowerMsg.includes('emi') ||
    lowerMsg.includes('மீண்டும்') ||
    lowerMsg.includes('आवर्ती') ||
    lowerMsg.includes('सदस्यता');

  if (recurring) {
    const isLegacyType = toolResult?.type === 'recurring';
    cards.push(buildRecurringExpensesCard(recurring, isLegacyType));
  }

  // 8. Personal Spending Variance Card
  const varianceSource =
    toolResult?.spendingVariance ||
    (toolResult?.screeningType === 'DETERMINISTIC_STATISTICAL_VARIANCE' ? toolResult : null);
  const askedForVariance = isSpendingVarianceQuery(userMessage) || Boolean(varianceSource);

  if (varianceSource || askedForVariance) {
    const vData = sanitizeSpendingVariancePayload(varianceSource || {});
    const evals = vData.evaluations || [];
    const summary = vData.summary || {};
    const variancesCount =
      summary.statisticalVariancesCount ??
      evals.filter((e) => e.status === 'STATISTICAL_VARIANCE').length;

    const statusPriority = {
      STATISTICAL_VARIANCE: 0,
      RECURRING_PAYMENT_EXEMPT: 1,
      SUPPRESSED_BELOW_MATERIALITY: 2,
      WITHIN_BASELINE: 3,
    };

    const prioritizedEvals = [...evals].sort((a, b) => {
      const rankA = statusPriority[a?.status] ?? 4;
      const rankB = statusPriority[b?.status] ?? 4;
      return rankA - rankB;
    });

    const topFlaggedCategories = [
      ...new Set(
        prioritizedEvals
          .filter((e) => e?.status === 'STATISTICAL_VARIANCE')
          .map((e) => e?.transactionReference?.category)
          .filter(Boolean)
      ),
    ];

    const sanitizedItems = prioritizedEvals.map((item) => ({
      name: item.transactionReference?.name || 'Expense',
      date: item.transactionReference?.date ?? null,
      amount: item.transactionReference?.amount ?? null,
      category: item.transactionReference?.category || 'General',
      median: item.historicalSummary?.median ?? null,
      upperThreshold: item.thresholds?.upperThreshold ?? null,
      explanation: item.explanation || '',
      status: item.status,
      disclaimer: item.disclaimer || ANOMALY_DISCLAIMER_TEXT,
    }));

    cards.push({
      type: 'spending_variance',
      title: 'Personal Spending Variance Observations',
      summary: {
        statisticalVariancesCount: variancesCount,
        withinBaselineCount:
          summary.withinBaselineCount ??
          evals.filter((e) => e.status === 'WITHIN_BASELINE').length,
        suppressedCount:
          summary.suppressedCount ??
          evals.filter((e) => e.status === 'SUPPRESSED_BELOW_MATERIALITY').length,
        recurringExemptCount:
          summary.recurringExemptCount ??
          evals.filter((e) => e.status === 'RECURRING_PAYMENT_EXEMPT').length,
        otherObservationsCount: summary.otherObservationsCount ?? 0,
      },
      topFlaggedCategories,
      items: sanitizedItems.slice(0, 5),
      screenedTransactionsCount: vData.screenedTransactionsCount ?? evals.length,
      advisoryDisclaimer: vData.disclaimer || ANOMALY_DISCLAIMER_TEXT,
      dashboardDestination: 'spending_variance',
      deepLink: {
        tab: 'intelligence',
        section: 'financial-intelligence-variance',
      },
    });
  }

  // Prioritize cards based on user question
  let selectedCards = cards;
  if (askedForVariance) {
    const match = cards.filter((c) => c.type === 'spending_variance');
    selectedCards = match.length > 0 ? match : cards;
  } else if (askedForRecurring) {
    const match = cards.filter((c) => c.type === 'recurring_expenses' || c.type === 'recurring');
    selectedCards = match.length > 0 ? match : cards;
  } else if (askedForIndicator) {
    const match = cards.filter((c) => c.type === 'indicator');
    selectedCards = match.length > 0 ? match : cards;
  } else if (askedForProjection) {
    const match = cards.filter((c) => c.type === 'projection');
    selectedCards = match.length > 0 ? match : cards;
  } else if (askedForBudget) {
    const match = cards.filter((c) => c.type === 'budget');
    selectedCards = match.length > 0 ? match : cards;
  } else if (askedForComparison) {
    const match = cards.filter((c) => c.type === 'comparison');
    selectedCards = match.length > 0 ? match : cards;
  } else if (askedForCategories) {
    const match = cards.filter((c) => c.type === 'categories');
    selectedCards = match.length > 0 ? match : cards;
  } else {
    const overviewCard = cards.find((c) => c.type === 'overview');
    const secondaryCard = cards.find(
      (c) => c.type === 'indicator' || c.type === 'projection' || c.type === 'categories'
    );
    selectedCards = [overviewCard, secondaryCard].filter(Boolean);
  }

  const primaryType = selectedCards[0]?.type || 'overview';
  const suggestions = getFollowUpSuggestions(primaryType, language);

  return { cards: selectedCards.slice(0, 2), suggestions };
}

/**
 * Formats localized error messages for provider rate-limit and offline fallback scenarios
 */
function buildLocalizedProviderErrorMessage(errorCode, language = 'en-IN', fallbackAttempted = false) {
  if (errorCode === 'AI_RATE_LIMIT_REACHED') {
    if (fallbackAttempted) {
      if (language === 'ta-IN') {
        return 'கிளவுட் AI பயன்பாட்டு வரம்பு எட்டப்பட்டுள்ளது மற்றும் உள்ளூர் Ollama சேவை தற்போது கிடைக்கவில்லை. சிறிது நேரம் கழித்து மீண்டும் முயற்சிக்கவும்.';
      }
      if (language === 'hi-IN') {
        return 'क्लाउड AI उपयोग सीमा समाप्त हो गई है और स्थानीय Ollama फ़ॉलबैक वर्तमान में उपलब्ध नहीं है। कृपया थोड़ी देर बाद पुनः प्रयास करें।';
      }
      return 'The cloud AI usage limit was reached and the local Ollama fallback is currently unavailable. Please try again later.';
    }
    if (language === 'ta-IN') {
      return 'AI உதவியாளர் தற்போதைய பயன்பாட்டு வரம்பை எட்டியுள்ளது. சிறிது நேரம் கழித்து மீண்டும் முயற்சிக்கவும்.';
    }
    if (language === 'hi-IN') {
      return 'AI सहायक अपनी वर्तमान उपयोग सीमा तक पहुँच गया है। कृपया बाद में पुनः प्रयास करें।';
    }
    return 'The AI assistant has reached its current usage limit. Please try again later.';
  }

  if (errorCode === 'GROQ_UNAVAILABLE') {
    if (fallbackAttempted) {
      if (language === 'ta-IN') {
        return 'கிளவுட் AI சேவை தற்காலிகமாக கிடைக்கவில்லை மற்றும் உள்ளூர் Ollama சேவையும் செயலில் இல்லை. சிறிது நேரம் கழித்து மீண்டும் முயற்சிக்கவும்.';
      }
      if (language === 'hi-IN') {
        return 'क्लाउड AI सेवा अस्थायी रूप से उपलब्ध नहीं है और स्थानीय Ollama फ़ॉलबैक भी ऑफ़लाइन है। कृपया थोड़ी देर बाद पुनः प्रयास करें।';
      }
      return 'The cloud AI service is temporarily unavailable and the local Ollama fallback is offline. Please try again later.';
    }
    if (language === 'ta-IN') {
      return 'கிளவுட் AI சேவை தற்காலிகமாக கிடைக்கவில்லை. சிறிது நேரம் கழித்து மீண்டும் முயற்சிக்கவும்.';
    }
    if (language === 'hi-IN') {
      return 'क्लाउड AI सेवा अस्थायी रूप से उपलब्ध नहीं है। कृपया बाद में पुनः प्रयास करें।';
    }
    return 'The cloud AI service is temporarily unavailable. Please try again later.';
  }

  if (errorCode === 'LOCAL_AI_UNAVAILABLE') {
    if (language === 'ta-IN') {
      return 'உள்ளூர் AI உதவியாளர் தற்போது கிடைக்கவில்லை. சிறிது நேரம் கழித்து மீண்டும் முயற்சிக்கவும்.';
    }
    if (language === 'hi-IN') {
      return 'स्थानीय AI सहायक वर्तमान में उपलब्ध नहीं है। कृपया बाद में पुनः प्रयास करें।';
    }
    return 'The local AI assistant is currently unavailable. Please try again later.';
  }

  return null;
}

/**
 * Primary Chat Orchestration Engine
 *
 * @param {object} params
 * @param {number} params.userId - Authenticated user integer ID
 * @param {string} params.userName - Name of user
 * @param {string} params.message - User prompt
 * @param {string} params.language - 'en-IN' | 'ta-IN' | 'hi-IN'
 * @param {string} params.conversationId - Optional existing conversation UUID
 * @param {object} params.mockAdapter - Optional mock LLM adapter for deterministic unit/integration testing
 */
async function processChatMessage({
  userId,
  userName = 'User',
  message,
  language = 'en-IN',
  conversationId = null,
  mockAdapter = null,
}) {
  if (!userId || typeof userId !== 'number') {
    throw new Error('Authentication required: Valid user ID is mandatory.');
  }

  if (!message || typeof message !== 'string' || message.trim().length === 0) {
    throw new Error('Message content cannot be empty.');
  }

  if (message.length > 4000) {
    throw new Error('Message exceeds maximum allowed length of 4000 characters.');
  }

  const cleanLang = sanitizeLanguage(language);

  // 1. Get or create conversation thread
  const conversation = await getOrCreateConversation(userId, conversationId, cleanLang, message);
  const activeConvId = conversation.id;

  // 2. Persist user message
  await saveMessage({
    conversationId: activeConvId,
    userId,
    role: 'user',
    content: message.trim(),
  });

  // 3. Privacy-Preserving Deterministic Spending Variance Bypass
  // If the user is querying personal spending variances/anomalies, execute screening
  // locally in trusted Node.js backend. Never forward personal anomaly data to GroqCloud/Ollama.
  if (isSpendingVarianceQuery(message)) {
    const rawVariance = await getRecentSpendingVariance(userId, { lookbackDays: 30, limit: 10 });
    const sanitizedVariance = sanitizeSpendingVariancePayload(rawVariance);
    const deterministicAnswer = generateSpendingVarianceResponse(sanitizedVariance, cleanLang);
    const { cards: financialCards, suggestions: followUpSuggestions } =
      generateFinancialCardsAndSuggestions(sanitizedVariance, message, cleanLang);

    const payloadToSave = {
      spendingVariance: sanitizedVariance,
      ...(financialCards && financialCards.length > 0 ? { financialCards } : {}),
      ...(followUpSuggestions && followUpSuggestions.length > 0 ? { followUpSuggestions } : {}),
      _providerMeta: {
        provider: 'deterministic_engine',
        model: 'deterministic_statistical_variance_v1',
        fallbackUsed: false,
      },
    };

    await saveMessage({
      conversationId: activeConvId,
      userId,
      role: 'assistant',
      content: deterministicAnswer,
      financialData: payloadToSave,
    });

    return {
      success: true,
      answer: deterministicAnswer,
      language: cleanLang,
      conversationId: activeConvId,
      financialData: sanitizedVariance,
      financialCards: financialCards || [],
      followUpSuggestions: followUpSuggestions || [],
      insights: [],
      actionProposal: null,
      pendingAction: null,
      provider: 'deterministic_engine',
      model: 'deterministic_statistical_variance_v1',
      fallbackUsed: false,
    };
  }

  // 4. Privacy-Preserving Deterministic Recurring Obligations Bypass
  // If the user is querying recurring expenses, subscriptions, or fixed obligations,
  // execute detection locally in trusted Node.js backend. Never forward ledger items to Groq/Ollama.
  if (isRecurringExpensesQuery(message)) {
    const rawRecurring = await detectRecurringExpenses(userId, { lookbackDays: 730 });
    const sanitizedRecurring = sanitizeRecurringPayload(rawRecurring);
    const deterministicAnswer = generateRecurringExpensesResponse(sanitizedRecurring, cleanLang);
    const { cards: financialCards, suggestions: followUpSuggestions } =
      generateFinancialCardsAndSuggestions(
        { recurringExpenses: sanitizedRecurring },
        message,
        cleanLang
      );

    const payloadToSave = {
      recurringExpenses: sanitizedRecurring,
      ...(financialCards && financialCards.length > 0 ? { financialCards } : {}),
      ...(followUpSuggestions && followUpSuggestions.length > 0 ? { followUpSuggestions } : {}),
      _providerMeta: {
        provider: 'deterministic_engine',
        model: 'deterministic_recurring_expenses_v1',
        fallbackUsed: false,
      },
    };

    await saveMessage({
      conversationId: activeConvId,
      userId,
      role: 'assistant',
      content: deterministicAnswer,
      financialData: payloadToSave,
    });

    return {
      success: true,
      answer: deterministicAnswer,
      language: cleanLang,
      conversationId: activeConvId,
      financialData: sanitizedRecurring,
      financialCards: financialCards || [],
      followUpSuggestions: followUpSuggestions || [],
      insights: [],
      actionProposal: null,
      pendingAction: null,
      provider: 'deterministic_engine',
      model: 'deterministic_recurring_expenses_v1',
      fallbackUsed: false,
    };
  }

  // 5. Retrieve prior conversational context
  const history = await getConversationMessages(activeConvId, 12);

  // Format messages for LLM
  const messages = [
    { role: 'system', content: buildSystemPrompt(userName, cleanLang) },
    ...history.map((h) => {
      const msgObj = {
        role: h.role,
        content: h.content,
      };
      if (h.tool_calls) {
        msgObj.tool_calls = typeof h.tool_calls === 'string' ? JSON.parse(h.tool_calls) : h.tool_calls;
      }
      if (h.tool_call_id) {
        msgObj.tool_call_id = h.tool_call_id;
      }
      return msgObj;
    }),
  ];

  // 4. Execute inference via configured AI provider (with single-hop fallback on Groq 429/503)
  const result = await executeChatInference({
    userId,
    messages,
    mockAdapter: mockAdapter
      ? (params) =>
          mockAdapter({
            userId,
            message,
            language: cleanLang,
            ...params,
            executeFinancialTool,
          })
      : null,
  });

  if (!result.success) {
    const localizedMessage = buildLocalizedProviderErrorMessage(
      result.error,
      cleanLang,
      Boolean(result.fallbackAttempted)
    );
    return {
      success: false,
      error: result.error || 'AI_PROVIDER_UNAVAILABLE',
      message:
        localizedMessage ||
        result.message ||
        'The AI assistant is currently unavailable. Please try again later.',
      conversationId: activeConvId,
      language: cleanLang,
      fallbackAttempted: Boolean(result.fallbackAttempted),
      fallbackError: result.fallbackError || null,
      diagnostic: result.diagnostic || null,
    };
  }

  const finalAnswer = result.answer || 'Financial analysis completed across your active ledger records.';

  // Automatically prepare secure pending action if proposal requires explicit user confirmation
  let pendingAction = null;
  if (result.actionProposal && result.actionProposal.requires_confirmation) {
    try {
      pendingAction = await preparePendingAction({
        userId,
        conversationId: activeConvId,
        actionProposal: result.actionProposal,
        originalRecord: result.actionProposal.original_record || null,
      });
    } catch (prepErr) {
      console.warn('[STS FINTECH AI] Failed to auto-prepare pending action:', prepErr.message);
    }
  }

  // Derive structured cards and follow-up suggestions from tool results
  const { cards: financialCards, suggestions: followUpSuggestions } =
    generateFinancialCardsAndSuggestions(result.financialData, message, cleanLang);

  const resolvedProvider = result.provider || 'groq';
  const resolvedModel = result.model || 'openai/gpt-oss-20b';
  const fallbackUsed = Boolean(result.fallbackUsed);
  const fallbackReason = result.fallbackReason || null;

  // Save verified assistant response including financial data, action proposals, and isolated provider metadata
  const payloadToSave = {
    ...(result.financialData || {}),
    ...(financialCards && financialCards.length > 0 ? { financialCards } : {}),
    ...(followUpSuggestions && followUpSuggestions.length > 0 ? { followUpSuggestions } : {}),
    ...(result.actionProposal ? { actionProposal: result.actionProposal } : {}),
    ...(pendingAction ? { pendingAction } : {}),
    _providerMeta: {
      provider: resolvedProvider,
      model: resolvedModel,
      fallbackUsed,
      ...(fallbackReason ? { fallbackReason } : {}),
    },
  };
  const hasPayload = Object.keys(payloadToSave).length > 0;

  await saveMessage({
    conversationId: activeConvId,
    userId,
    role: 'assistant',
    content: finalAnswer,
    financialData: hasPayload ? payloadToSave : null,
  });

  return {
    success: true,
    answer: finalAnswer,
    language: cleanLang,
    conversationId: activeConvId,
    financialData: result.financialData || null,
    financialCards: financialCards || [],
    followUpSuggestions: followUpSuggestions || [],
    insights: result.insights || [],
    actionProposal: result.actionProposal || null,
    pendingAction: pendingAction || null,
    provider: resolvedProvider,
    model: resolvedModel,
    fallbackUsed,
    fallbackReason,
  };
}

module.exports = {
  processChatMessage,
  getOrCreateConversation,
  getConversationMessages,
  buildSystemPrompt,
  sanitizeLanguage,
  SUPPORTED_LANGUAGES,
  generateFinancialCardsAndSuggestions,
  isSpendingVarianceQuery,
  generateSpendingVarianceResponse,
  isRecurringExpensesQuery,
  generateRecurringExpensesResponse,
  sanitizeRecurringPayload,
  sanitizeSpendingVariancePayload,
  buildRecurringExpensesCard,
  buildLocalizedProviderErrorMessage,
};
