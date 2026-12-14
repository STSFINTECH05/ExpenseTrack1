'use strict';

const pool = require('../db');
const { formatCalendarDate } = require('../utils/istDate');
const { computeStatementWitnessKeys } = require('../utils/statementWitness');
const { paiseToDecimalString } = require('./statementAccuracyGate.service');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class StatementPostingError extends Error {
  constructor(code, message, status = 400, details = undefined) {
    super(message);
    this.name = 'StatementPostingError';
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

function isLedgerPostingEnabled() {
  return String(process.env.ENABLE_STATEMENT_LEDGER_POSTING || '').trim().toLowerCase() === 'true';
}

function assertLedgerPostingEnabled() {
  if (!isLedgerPostingEnabled()) {
    throw new StatementPostingError(
      'LEDGER_POSTING_DISABLED',
      'Ledger posting is currently disabled by server configuration.',
      403
    );
  }
}

function assertUuid(id, label = 'ID') {
  if (!id || typeof id !== 'string' || !UUID_REGEX.test(id.trim())) {
    throw new StatementPostingError('INVALID_ID', `Invalid ${label}.`, 400);
  }
  return id.trim();
}

function formatCounterpartyTitleCase(str) {
  const UPPER_KEEP = new Set([
    'UPI', 'ATM', 'EMI', 'LIC', 'SIP', 'HP', 'HDFC', 'ICICI', 'SBI', 'AXIS',
    'KOTAK', 'RBL', 'BSNL', 'BESCOM', 'TNPDCL', 'MSEDCL', 'AWS', 'GCP', 'IRCTC', 'DMART',
  ]);
  return String(str || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => (UPPER_KEEP.has(w.toUpperCase()) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
    .join(' ');
}

function sanitizeCleanLedgerName(row) {
  const display = row.counterparty_display ? String(row.counterparty_display).trim() : '';
  if (display && display.toUpperCase() !== 'UNKNOWN') {
    const cleanedDisplay = display
      .replace(/[A-Za-z0-9._-]+@[A-Za-z0-9._-]+/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleanedDisplay) return cleanedDisplay.slice(0, 255);
  }
  const norm = row.normalized_counterparty ? String(row.normalized_counterparty).trim() : '';
  const clean = row.clean_merchant ? String(row.clean_merchant).trim() : '';
  const isGenericClean =
    !clean ||
    /^(?:bank\s*transaction|unknown(?:\s*transaction)?|order|from\s*phone|payment\s*from\s*phone|pay|payment|food\s*order|online\s*order|ride|fuel|medicines)$/i.test(clean);
  const candidate =
    norm && norm.toUpperCase() !== 'UNKNOWN' && (isGenericClean || norm.length >= 2)
      ? formatCounterpartyTitleCase(norm)
      : clean || 'Bank Transaction';
  const cleaned = String(candidate)
    .replace(/[A-Za-z0-9._-]+@[A-Za-z0-9._-]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || 'Bank Transaction').slice(0, 255);
}

function buildCleanLedgerDescription(row, cleanName) {
  const category = String(row.suggested_category || 'General').trim() || 'General';
  const channel = row.detected_channel ? String(row.detected_channel).trim() : '';
  const parts = [category];
  if (channel && channel !== 'OTHER') {
    parts.push(`via ${channel}`);
  }
  if (cleanName && cleanName.toLowerCase() !== category.toLowerCase()) {
    parts.push(cleanName);
  }
  return parts.join(' • ').slice(0, 500);
}

function buildAccountWalletLabel(stmt, bankAccount) {
  if (bankAccount) {
    const bankName = bankAccount.bank_name || stmt.bank_name || 'Bank Account';
    const last4 = bankAccount.account_last4 || stmt.account_last4 || '';
    return last4 ? `${bankName} ••${last4}`.slice(0, 100) : String(bankName).slice(0, 100);
  }
  if (stmt.bank_name) {
    return (stmt.account_last4 ? `${stmt.bank_name} ••${stmt.account_last4}` : stmt.bank_name).slice(0, 100);
  }
  return 'Bank Statement';
}

function buildReconciliationBlockingMessage(stmt) {
  const status = stmt.reconciliation_status || 'unverified';
  const details = stmt.reconciliation_details && typeof stmt.reconciliation_details === 'object'
    ? stmt.reconciliation_details
    : null;
  if (details && details.summary) {
    return `Statement cannot be posted (${status}): ${details.summary}`;
  }
  if (stmt.error_message) {
    return `Statement cannot be posted (${status}): ${stmt.error_message}`;
  }
  return `Statement failed reconciliation checks (status: ${status}) and cannot be posted to the ledger.`;
}

function resolveEffectiveFlowTuple(row) {
  const suggestedType = row.suggested_type || (row.direction === 'credit' ? 'additional_income' : 'additional_expense');
  let flowType = row.suggested_flow_type;
  let flowNature = row.suggested_flow_nature;

  if (!flowType) {
    if (suggestedType === 'fixed_income' || suggestedType === 'additional_income') flowType = 'income';
    else if (suggestedType === 'fixed_expense' || suggestedType === 'additional_expense') flowType = 'expense';
    else flowType = suggestedType;
  }
  if (!flowNature) {
    if (['self_transfer', 'refund', 'investment', 'cc_bill_payment'].includes(flowType)) flowNature = 'neutral';
    else if (['fixed_income', 'fixed_expense', 'bill'].includes(suggestedType)) flowNature = 'fixed';
    else flowNature = 'additional';
  }
  return { suggestedType, flowType, flowNature };
}

async function analyzeStatementForPosting(clientOrPool, userId, statementId, { lockRows = false } = {}) {
  const validStmtId = assertUuid(statementId, 'statement ID');
  const forUpdateClause = lockRows ? ' FOR UPDATE' : '';

  const stmtRes = await clientOrPool.query(
    `SELECT *
     FROM statement_files
     WHERE id = $1 AND user_id = $2${forUpdateClause};`,
    [validStmtId, userId]
  );
  if (stmtRes.rows.length === 0) {
    throw new StatementPostingError('STATEMENT_NOT_FOUND', 'Statement not found.', 404);
  }
  const stmt = stmtRes.rows[0];

  let bankAccount = null;
  if (stmt.bank_account_id) {
    const acctRes = await clientOrPool.query(
      `SELECT id, bank_name, account_last4, account_label, account_type
       FROM bank_accounts
       WHERE id = $1 AND user_id = $2;`,
      [stmt.bank_account_id, userId]
    );
    bankAccount = acctRes.rows[0] || null;
  }

  const rowsRes = await clientOrPool.query(
    `SELECT *
     FROM extracted_rows
     WHERE statement_file_id = $1 AND user_id = $2
     ORDER BY txn_date ASC NULLS LAST, row_index ASC${forUpdateClause};`,
    [validStmtId, userId]
  );
  const rows = rowsRes.rows;
  const computedWitnessKeys = computeStatementWitnessKeys(userId, stmt.bank_account_id || null, rows);

  const nonNullWitnessKeys = Array.from(
    new Set(
      rows
        .map((r, i) => r.witness_key || computedWitnessKeys[i])
        .filter(Boolean)
    )
  );

  const witnessMatchMap = new Map();
  if (nonNullWitnessKeys.length > 0) {
    const wRes = await clientOrPool.query(
      `SELECT witness_key, segregation_id, statement_file_id
       FROM statement_transaction_witnesses
       WHERE user_id = $1
         AND witness_key = ANY($2::char(64)[])
       ORDER BY created_at ASC;`,
      [userId, nonNullWitnessKeys]
    );
    for (const w of wRes.rows) {
      if (!witnessMatchMap.has(w.witness_key)) {
        witnessMatchMap.set(w.witness_key, {
          segregationId: w.segregation_id,
          statementFileId: w.statement_file_id,
        });
      }
    }
  }

  // Secondary check by row_fingerprint against ALREADY-POSTED witnesses (never unposted statements)
  const nonNullFps = Array.from(new Set(rows.map((r) => r.row_fingerprint).filter(Boolean)));
  const postedFpMap = new Map();
  if (nonNullFps.length > 0) {
    const fpRes = await clientOrPool.query(
      `SELECT er.row_fingerprint, er.posted_segregation_id, er.statement_file_id
       FROM extracted_rows er
       WHERE er.user_id = $1
         AND er.posted_segregation_id IS NOT NULL
         AND er.row_fingerprint = ANY($2::char(64)[])
       ORDER BY er.created_at ASC;`,
      [userId, nonNullFps]
    );
    for (const m of fpRes.rows) {
      if (!postedFpMap.has(m.row_fingerprint)) {
        postedFpMap.set(m.row_fingerprint, {
          segregationId: m.posted_segregation_id,
          statementFileId: m.statement_file_id,
        });
      }
    }
  }

  // Also load refund original-purchase info for any refunds (within statement or prior statements)
  const refundTargetRowIds = Array.from(
    new Set(rows.map((r) => r.refund_of_extracted_row_id).filter(Boolean))
  );
  const refundTargetMap = new Map();
  for (const r of rows) {
    refundTargetMap.set(r.id, r);
  }
  const externalTargetIds = refundTargetRowIds.filter((id) => !refundTargetMap.has(id));
  if (externalTargetIds.length > 0) {
    const extRes = await clientOrPool.query(
      `SELECT id, amount_paise, suggested_category, suggested_flow_nature, posted_segregation_id
       FROM extracted_rows
       WHERE user_id = $1 AND id = ANY($2::uuid[]);`,
      [userId, externalTargetIds]
    );
    for (const er of extRes.rows) {
      refundTargetMap.set(er.id, er);
    }
  }

  const alreadyPosted = [];
  const duplicatesToSkip = [];
  const skippedReview = [];
  const unresolvedReview = [];
  const rowsToPost = [];
  const potentialManualDuplicates = [];

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const witnessKey = r.witness_key || computedWitnessKeys[i] || null;
    const item = {
      row: r,
      witnessKey,
      txnDate: formatCalendarDate(r.txn_date),
      statementMonth: r.statement_month || (formatCalendarDate(r.txn_date) ? formatCalendarDate(r.txn_date).slice(0, 7) : 'unassigned'),
      amountPaise: r.amount_paise !== null && r.amount_paise !== undefined ? BigInt(r.amount_paise) : 0n,
      flow: resolveEffectiveFlowTuple(r),
      existingWitness:
        (witnessKey && witnessMatchMap.get(witnessKey)) ||
        (r.row_fingerprint && postedFpMap.get(r.row_fingerprint)) ||
        null,
    };

    if (r.posted_segregation_id !== null) {
      alreadyPosted.push(item);
      continue;
    }

    if (item.existingWitness) {
      duplicatesToSkip.push(item);
      continue;
    }

    if (r.is_skipped) {
      skippedReview.push(item);
      continue;
    }

    // Check if an unposted statement was previously flagged as duplicate of another unposted statement
    // Only skip if it was actually witnessed/posted, OR explicitly excluded by user; if the other statement
    // isn't posted, allow preview/post unless user explicitly skipped it.
    if (r.duplicate_status === 'exact_statement_duplicate' && r.duplicate_of_segregation_id !== null) {
      duplicatesToSkip.push(item);
      continue;
    }

    if (r.accuracy_status !== 'passed' || r.needs_review) {
      unresolvedReview.push(item);
      continue;
    }

    if (r.duplicate_status === 'potential_manual_duplicate') {
      potentialManualDuplicates.push(item);
    }

    rowsToPost.push(item);
  }

  return {
    stmt,
    bankAccount,
    rows,
    refundTargetMap,
    alreadyPosted,
    duplicatesToSkip,
    skippedReview,
    unresolvedReview,
    rowsToPost,
    potentialManualDuplicates,
  };
}

function buildMonthlyPostingSummary(analysis) {
  const { rowsToPost, duplicatesToSkip, skippedReview, refundTargetMap } = analysis;
  const buckets = new Map();
  const claimedRefundPaiseByOrig = new Map();

  const ensureBucket = (month) => {
    if (!buckets.has(month)) {
      buckets.set(month, {
        month,
        rowsToPost: 0,
        incomePaise: 0n,
        fixedExpensePaise: 0n,
        additionalExpenseGrossPaise: 0n,
        refundsCreditedToAdditionalPaise: 0n,
        refundsCreditedToFixedPaise: 0n,
        refundsTotalPaise: 0n,
        neutralExcludedCount: 0,
        neutralExcludedPaise: 0n,
        duplicatesWillSkip: 0,
        skippedReview: 0,
        manualDuplicateWarnings: 0,
      });
    }
    return buckets.get(month);
  };

  for (const item of rowsToPost) {
    const b = ensureBucket(item.statementMonth);
    b.rowsToPost++;
    if (item.row.duplicate_status === 'potential_manual_duplicate') {
      b.manualDuplicateWarnings++;
    }

    const { flowType, flowNature } = item.flow;
    const amt = item.amountPaise;

    if (flowType === 'income') {
      b.incomePaise += amt;
    } else if (flowType === 'expense' || flowType === 'bill') {
      if (flowNature === 'fixed') {
        b.fixedExpensePaise += amt;
      } else {
        b.additionalExpenseGrossPaise += amt;
      }
    } else {
      b.neutralExcludedCount++;
      b.neutralExcludedPaise += amt;

      if (flowType === 'refund' && item.row.refund_of_extracted_row_id) {
        const orig = refundTargetMap.get(item.row.refund_of_extracted_row_id);
        if (orig && orig.amount_paise !== null && orig.amount_paise !== undefined) {
          const origAmt = BigInt(orig.amount_paise);
          const alreadyClaimed = claimedRefundPaiseByOrig.get(orig.id) || 0n;
          const remainingCap = origAmt > alreadyClaimed ? origAmt - alreadyClaimed : 0n;
          const effectiveRefund = amt <= remainingCap ? amt : remainingCap;
          claimedRefundPaiseByOrig.set(orig.id, alreadyClaimed + effectiveRefund);

          b.refundsTotalPaise += effectiveRefund;
          if (orig.suggested_flow_nature === 'fixed') {
            b.refundsCreditedToFixedPaise += effectiveRefund;
          } else {
            b.refundsCreditedToAdditionalPaise += effectiveRefund;
          }
        }
      }
    }
  }

  for (const d of duplicatesToSkip) {
    ensureBucket(d.statementMonth).duplicatesWillSkip++;
  }
  for (const s of skippedReview) {
    ensureBucket(s.statementMonth).skippedReview++;
  }

  let totalIncomePaise = 0n;
  let totalFixedExpensePaise = 0n;
  let totalAdditionalExpenseGrossPaise = 0n;
  let totalAdditionalExpenseNetPaise = 0n;
  let totalRefundsCreditedPaise = 0n;
  let totalNeutralExcludedPaise = 0n;

  const months = Array.from(buckets.values())
    .sort((a, b) => a.month.localeCompare(b.month))
    .map((b) => {
      const fixedExpenseNetPaise = b.fixedExpensePaise - b.refundsCreditedToFixedPaise;
      const additionalExpenseNetPaise =
        b.additionalExpenseGrossPaise - b.refundsCreditedToAdditionalPaise;
      const totalExpenseNetPaise = fixedExpenseNetPaise + additionalExpenseNetPaise;

      totalIncomePaise += b.incomePaise;
      totalFixedExpensePaise += fixedExpenseNetPaise;
      totalAdditionalExpenseGrossPaise += b.additionalExpenseGrossPaise;
      totalAdditionalExpenseNetPaise += additionalExpenseNetPaise;
      totalRefundsCreditedPaise += b.refundsTotalPaise;
      totalNeutralExcludedPaise += b.neutralExcludedPaise;

      return {
        month: b.month,
        rowsToPost: b.rowsToPost,
        income: paiseToDecimalString(b.incomePaise),
        fixedExpense: paiseToDecimalString(fixedExpenseNetPaise),
        additionalExpenseGross: paiseToDecimalString(b.additionalExpenseGrossPaise),
        refundsCredited: paiseToDecimalString(b.refundsTotalPaise),
        additionalExpense: paiseToDecimalString(additionalExpenseNetPaise),
        totalExpense: paiseToDecimalString(totalExpenseNetPaise),
        neutralExcludedCount: b.neutralExcludedCount,
        neutralExcludedAmount: paiseToDecimalString(b.neutralExcludedPaise),
        duplicatesWillSkip: b.duplicatesWillSkip,
        skippedReview: b.skippedReview,
        manualDuplicateWarnings: b.manualDuplicateWarnings,
      };
    });

  return {
    months,
    totals: {
      rowsToPost: rowsToPost.length,
      income: paiseToDecimalString(totalIncomePaise),
      fixedExpense: paiseToDecimalString(totalFixedExpensePaise),
      additionalExpenseGross: paiseToDecimalString(totalAdditionalExpenseGrossPaise),
      refundsCredited: paiseToDecimalString(totalRefundsCreditedPaise),
      additionalExpense: paiseToDecimalString(totalAdditionalExpenseNetPaise),
      totalExpense: paiseToDecimalString(totalFixedExpensePaise + totalAdditionalExpenseNetPaise),
      neutralExcludedAmount: paiseToDecimalString(totalNeutralExcludedPaise),
      duplicatesWillSkip: duplicatesToSkip.length,
      skippedReview: skippedReview.length,
      manualDuplicateWarnings: analysis.potentialManualDuplicates.length,
    },
  };
}

/**
 * Read-only dry-run posting preview (writes NOTHING to PostgreSQL).
 */
async function getPostingPreviewForUser(userId, statementId) {
  const analysis = await analyzeStatementForPosting(pool, userId, statementId, { lockRows: false });
  const { stmt, alreadyPosted, duplicatesToSkip, skippedReview, unresolvedReview, rowsToPost, potentialManualDuplicates } =
    analysis;

  const ledgerPostingEnabled = isLedgerPostingEnabled();
  const reconcStatus = stmt.reconciliation_status || 'unverified';
  const isVerified = reconcStatus === 'verified';
  const isChainVerified = reconcStatus === 'chain_verified';
  const isClassified = Boolean(stmt.classified_at);

  const blockingReasons = [];
  if (!ledgerPostingEnabled) {
    blockingReasons.push('Ledger posting is disabled by server configuration.');
  }
  if (!isVerified && !isChainVerified) {
    blockingReasons.push(buildReconciliationBlockingMessage(stmt));
  }
  if (!isClassified) {
    blockingReasons.push('Statement must be classified (Phase 4A) before posting.');
  }
  if (unresolvedReview.length > 0) {
    blockingReasons.push(
      `${unresolvedReview.length} row(s) still require review (resolve or skip them before posting).`
    );
  }

  const summary = buildMonthlyPostingSummary(analysis);

  return {
    dryRun: true,
    ledgerPostingEnabled,
    statementId: stmt.id,
    status: stmt.status,
    reconciliationStatus: reconcStatus,
    requiresChainAcknowledgement: isChainVerified,
    chainAcknowledgementLabel: isChainVerified ? 'I checked the last transaction' : null,
    openingSource: stmt.reconciliation_details?.openingSource || null,
    closingSource: stmt.reconciliation_details?.closingSource || null,
    tailIndependentlyVerified:
      stmt.reconciliation_details?.tailIndependentlyVerified ?? (isVerified ? true : null),
    tailVerificationNote:
      stmt.reconciliation_details?.tailVerificationNote ||
      (isChainVerified ? 'tail not independently verified' : null),
    openingVerificationNote: stmt.reconciliation_details?.openingVerificationNote || null,
    canPost: blockingReasons.length === 0,
    canPostWithMismatchOverride:
      reconcStatus === 'mismatch' &&
      ledgerPostingEnabled &&
      isClassified &&
      (rowsToPost.length > 0 || duplicatesToSkip.length > 0),
    blockingReasons,
    alreadyPostedCount: alreadyPosted.length,
    rowsToPostCount: rowsToPost.length,
    duplicatesWillSkipCount: duplicatesToSkip.length,
    skippedReviewCount: skippedReview.length,
    unresolvedReviewCount: unresolvedReview.length,
    unresolvedReviewRows: unresolvedReview.map((u) => ({
      id: u.row.id,
      rowIndex: Number(u.row.row_index),
      txnDate: u.txnDate,
      cleanMerchant: u.row.clean_merchant,
      amount: u.row.amount !== null ? String(u.row.amount) : null,
      direction: u.row.direction,
      accuracyStatus: u.row.accuracy_status,
      classificationReason: u.row.classification_reason || null,
      duplicateStatus: u.row.duplicate_status,
    })),
    potentialManualDuplicates: potentialManualDuplicates.map((m) => ({
      id: m.row.id,
      txnDate: m.txnDate,
      cleanMerchant: m.row.clean_merchant,
      amount: m.row.amount !== null ? String(m.row.amount) : null,
      direction: m.row.direction,
      duplicateOfSegregationId: m.row.duplicate_of_segregation_id,
    })),
    months: summary.months,
    totals: summary.totals,
    lastPostedImportJobId: stmt.last_posted_import_job_id || null,
  };
}

/**
 * Atomically posts a verified, reviewed statement into `segregation`.
 * All-or-nothing single PostgreSQL transaction.
 */
async function postStatementToLedgerForUser(
  userId,
  statementId,
  { injectFailureAtRowIndex = null, acknowledgeChainVerified = false, allowMismatch = false } = {}
) {
  assertLedgerPostingEnabled();
  const validStmtId = assertUuid(statementId, 'statement ID');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const analysis = await analyzeStatementForPosting(client, userId, validStmtId, {
      lockRows: true,
    });
    const {
      stmt,
      bankAccount,
      alreadyPosted,
      duplicatesToSkip,
      skippedReview,
      unresolvedReview,
      rowsToPost,
    } = analysis;

    const reconcStatus = stmt.reconciliation_status || 'unverified';
    const postedWithMismatch = reconcStatus === 'mismatch' && allowMismatch === true;
    if (reconcStatus === 'chain_verified') {
      if (acknowledgeChainVerified !== true) {
        throw new StatementPostingError(
          'CHAIN_ACKNOWLEDGEMENT_REQUIRED',
          'Running balance chain is continuous, but nothing printed confirms the end of the statement (tail not independently verified). Tick "I checked the last transaction" before posting.',
          409,
          {
            requiresChainAcknowledgement: true,
            acknowledgementLabel: 'I checked the last transaction',
          }
        );
      }
    } else if (reconcStatus !== 'verified' && !postedWithMismatch) {
      throw new StatementPostingError(
        'STATEMENT_NOT_VERIFIED',
        buildReconciliationBlockingMessage(stmt),
        409
      );
    }
    if (!stmt.classified_at) {
      throw new StatementPostingError(
        'STATEMENT_NOT_CLASSIFIED',
        'Run classification before posting this statement.',
        409
      );
    }
    if (unresolvedReview.length > 0) {
      if (postedWithMismatch && (rowsToPost.length > 0 || duplicatesToSkip.length > 0)) {
        // When explicitly posting a mismatch statement, allow confirmed rows to post
        // and leave unconfirmed review rows unposted (partially_confirmed).
        skippedReview.push(...unresolvedReview);
      } else {
        throw new StatementPostingError(
          'UNRESOLVED_REVIEW_ROWS',
          `${unresolvedReview.length} review item(s) must be confirmed, edited, or skipped before posting.`,
          409,
          {
            unresolvedReviewCount: unresolvedReview.length,
            unresolvedRowIds: unresolvedReview.map((u) => u.row.id),
          }
        );
      }
    }

    // Safe idempotent second click or 100% overlapping duplicate statement
    if (rowsToPost.length === 0) {
      for (const d of duplicatesToSkip) {
        if (d.existingWitness) {
          await client.query(
            `UPDATE extracted_rows
             SET duplicate_status = 'exact_statement_duplicate',
                 duplicate_of_segregation_id = $3,
                 is_included = FALSE,
                 witness_key = COALESCE(witness_key, $4),
                 updated_at = NOW()
             WHERE id = $1 AND user_id = $2;`,
            [d.row.id, userId, d.existingWitness.segregationId || null, d.witnessKey]
          );
        }
      }

      if (alreadyPosted.length === 0 && skippedReview.length === 0 && duplicatesToSkip.length > 0) {
        await client.query(
          `UPDATE statement_files
           SET status = 'confirmed',
               row_count_confirmed = 0,
               confirmed_at = COALESCE(confirmed_at, NOW()),
               updated_at = NOW()
           WHERE id = $1 AND user_id = $2;`,
          [validStmtId, userId]
        );
        await client.query(
          `INSERT INTO statement_import_audit (
             user_id, statement_file_id, import_job_id, action,
             rows_posted, rows_skipped_duplicate, rows_skipped_review, details
           )
           VALUES ($1, $2, NULL, 'post', 0, $3, 0, $4::jsonb);`,
          [
            userId,
            validStmtId,
            duplicatesToSkip.length,
            JSON.stringify({
              idempotentOrAllDuplicate: true,
              reconciliationStatus: reconcStatus,
              acknowledgedChainVerified: reconcStatus === 'chain_verified',
              posted_with_mismatch: postedWithMismatch,
              postedWithMismatch,
              ...(postedWithMismatch
                ? { note: 'Posted with user confirmation despite balance reconciliation mismatch.' }
                : {}),
            }),
          ]
        );
      }

      await client.query('COMMIT');
      return {
        alreadyPosted: alreadyPosted.length > 0,
        importJobId: stmt.last_posted_import_job_id || null,
        statementId: validStmtId,
        postedWithMismatch,
        posted_with_mismatch: postedWithMismatch,
        rowsPosted: 0,
        rowsSkippedDuplicate: duplicatesToSkip.length,
        rowsSkippedReview: skippedReview.length,
        totalConfirmedForStatement: alreadyPosted.length,
      };
    }

    // Create dedicated ledger_post import job for exact per-import Undo tracking
    const jobRes = await client.query(
      `INSERT INTO import_jobs (
         user_id, bank_account_id, job_kind, statement_file_id,
         status, total_statements, total_pages, total_bytes,
         processed_statements, failed_statements, started_at
       )
       VALUES ($1, $2, 'ledger_post', $3, 'confirmed', 1, $4, $5, 1, 0, NOW())
       RETURNING id;`,
      [
        userId,
        stmt.bank_account_id || null,
        validStmtId,
        Math.max(1, Math.min(120, Number(stmt.page_count || 1))),
        Math.max(1, Number(stmt.file_size_bytes || 1)),
      ]
    );
    const postJobId = jobRes.rows[0].id;

    const walletLabel = buildAccountWalletLabel(stmt, bankAccount);
    const postedSegIdByExtractedId = new Map();
    for (const ap of alreadyPosted) {
      postedSegIdByExtractedId.set(ap.row.id, ap.row.posted_segregation_id);
    }

    let postedCount = 0;

    for (let idx = 0; idx < rowsToPost.length; idx++) {
      if (typeof injectFailureAtRowIndex === 'number' && idx === injectFailureAtRowIndex) {
        throw new Error('INJECTED_MID_TRANSACTION_FAILURE');
      }

      const item = rowsToPost[idx];
      const r = item.row;
      const { suggestedType, flowType, flowNature } = item.flow;
      const cleanName = sanitizeCleanLedgerName(r);
      const cleanDesc = buildCleanLedgerDescription(r, cleanName);
      const schedule = flowNature === 'fixed' ? 'Monthly' : 'One-Time';
      const amountDecimal = paiseToDecimalString(item.amountPaise);
      const category = String(r.suggested_category || 'General').trim().slice(0, 100) || 'General';

      let refundOfSegId = null;
      if (flowType === 'refund' && r.refund_of_extracted_row_id) {
        if (postedSegIdByExtractedId.has(r.refund_of_extracted_row_id)) {
          refundOfSegId = postedSegIdByExtractedId.get(r.refund_of_extracted_row_id);
        } else {
          const origRes = await client.query(
            `SELECT posted_segregation_id
             FROM extracted_rows
             WHERE id = $1 AND user_id = $2;`,
            [r.refund_of_extracted_row_id, userId]
          );
          if (origRes.rows[0]?.posted_segregation_id) {
            refundOfSegId = origRes.rows[0].posted_segregation_id;
          }
        }
      }

      const segIns = await client.query(
        `INSERT INTO segregation (
           type, flow_type, flow_nature, category,
           name, description, date, time, schedule,
           associated_wallet, amount, user_id,
           source_type, source_statement_id, source_extracted_row_id,
           bank_account_id, import_job_id, refund_of_segregation_id
         )
         VALUES (
           $1, $2, $3, $4,
           $5, $6, $7::date, $8, $9,
           $10, $11::numeric, $12,
           'bank_statement', $13, $14,
           $15, $16, $17
         )
         RETURNING id;`,
        [
          suggestedType,
          flowType,
          flowNature,
          category,
          cleanName,
          cleanDesc,
          item.txnDate,
          r.txn_time ? String(r.txn_time).slice(0, 16) : null,
          schedule,
          walletLabel,
          amountDecimal,
          userId,
          validStmtId,
          r.id,
          stmt.bank_account_id || null,
          postJobId,
          refundOfSegId,
        ]
      );
      const segId = segIns.rows[0].id;
      postedSegIdByExtractedId.set(r.id, segId);

      await client.query(
        `UPDATE extracted_rows
         SET posted_segregation_id = $3,
             posted_at = NOW(),
             witness_key = COALESCE(witness_key, $4),
             updated_at = NOW()
         WHERE id = $1 AND user_id = $2;`,
        [r.id, userId, segId, item.witnessKey]
      );

      await client.query(
        `INSERT INTO statement_transaction_witnesses (
           user_id, statement_file_id, extracted_row_id, segregation_id,
           witness_key, row_fingerprint
         )
         VALUES ($1, $2, $3, $4, $5, $6);`,
        [userId, validStmtId, r.id, segId, item.witnessKey, r.row_fingerprint || null]
      );

      postedCount++;
    }

    // Stamp any newly-discovered duplicate rows so preview stays consistent
    for (const d of duplicatesToSkip) {
      if (d.existingWitness) {
        await client.query(
          `UPDATE extracted_rows
           SET duplicate_status = 'exact_statement_duplicate',
               duplicate_of_segregation_id = $3,
               is_included = FALSE,
               witness_key = COALESCE(witness_key, $4),
               updated_at = NOW()
           WHERE id = $1 AND user_id = $2;`,
          [d.row.id, userId, d.existingWitness.segregationId || null, d.witnessKey]
        );
      }
    }

    await client.query(
      `UPDATE import_jobs
       SET rows_posted = $2,
           rows_skipped_duplicate = $3,
           rows_skipped_review = $4,
           completed_at = NOW()
       WHERE id = $1;`,
      [postJobId, postedCount, duplicatesToSkip.length, skippedReview.length]
    );

    const totalConfirmed = alreadyPosted.length + postedCount;
    const nextStmtStatus = skippedReview.length > 0 ? 'partially_confirmed' : 'confirmed';

    await client.query(
      `UPDATE statement_files
       SET status = $3,
           row_count_confirmed = $4,
           confirmed_at = COALESCE(confirmed_at, NOW()),
           last_posted_import_job_id = $5,
           updated_at = NOW()
       WHERE id = $1 AND user_id = $2;`,
      [validStmtId, userId, nextStmtStatus, totalConfirmed, postJobId]
    );

    await client.query(
      `INSERT INTO statement_import_audit (
         user_id, statement_file_id, import_job_id, action,
         rows_posted, rows_skipped_duplicate, rows_skipped_review, details
       )
       VALUES ($1, $2, $3, 'post', $4, $5, $6, $7::jsonb);`,
      [
        userId,
        validStmtId,
        postJobId,
        postedCount,
        duplicatesToSkip.length,
        skippedReview.length,
        JSON.stringify({
          statementStatus: nextStmtStatus,
          reconciliationStatus: reconcStatus,
          acknowledgedChainVerified: reconcStatus === 'chain_verified',
          posted_with_mismatch: postedWithMismatch,
          postedWithMismatch,
          ...(postedWithMismatch
            ? { note: 'Posted with user confirmation despite balance reconciliation mismatch.' }
            : {}),
        }),
      ]
    );

    await client.query('COMMIT');

    return {
      alreadyPosted: false,
      importJobId: postJobId,
      statementId: validStmtId,
      status: nextStmtStatus,
      postedWithMismatch,
      posted_with_mismatch: postedWithMismatch,
      rowsPosted: postedCount,
      rowsSkippedDuplicate: duplicatesToSkip.length,
      rowsSkippedReview: skippedReview.length,
      totalConfirmedForStatement: totalConfirmed,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    if (err instanceof StatementPostingError) throw err;
    throw new StatementPostingError(
      'POST_TRANSACTION_FAILED',
      'Ledger posting failed and rolled back cleanly; no rows were written.',
      500
    );
  } finally {
    client.release();
  }
}

async function resolveActiveImportJobForUndo(clientOrPool, userId, statementId, requestedJobId = null) {
  const validStmtId = assertUuid(statementId, 'statement ID');
  const stmtRes = await clientOrPool.query(
    `SELECT id, status, last_posted_import_job_id
     FROM statement_files
     WHERE id = $1 AND user_id = $2;`,
    [validStmtId, userId]
  );
  if (stmtRes.rows.length === 0) {
    throw new StatementPostingError('STATEMENT_NOT_FOUND', 'Statement not found.', 404);
  }
  const stmt = stmtRes.rows[0];

  let targetJobId = requestedJobId ? assertUuid(requestedJobId, 'import job ID') : stmt.last_posted_import_job_id;
  if (!targetJobId) {
    const jobLookup = await clientOrPool.query(
      `SELECT id
       FROM import_jobs
       WHERE user_id = $1
         AND statement_file_id = $2
         AND job_kind = 'ledger_post'
         AND status = 'confirmed'
       ORDER BY created_at DESC
       LIMIT 1;`,
      [userId, validStmtId]
    );
    targetJobId = jobLookup.rows[0]?.id || null;
  }

  if (!targetJobId) {
    return { stmt, job: null, targetSegRows: [], externalRefundRows: [] };
  }

  const jobRes = await clientOrPool.query(
    `SELECT *
     FROM import_jobs
     WHERE id = $1 AND user_id = $2 AND statement_file_id = $3 AND job_kind = 'ledger_post';`,
    [targetJobId, userId, validStmtId]
  );
  const job = jobRes.rows[0] || null;
  if (!job || job.status !== 'confirmed') {
    return { stmt, job, targetSegRows: [], externalRefundRows: [] };
  }

  const segRes = await clientOrPool.query(
    `SELECT id, source_extracted_row_id, is_user_edited, statement_month
     FROM segregation
     WHERE user_id = $1 AND import_job_id = $2
     ORDER BY id ASC;`,
    [userId, targetJobId]
  );
  const targetSegRows = segRes.rows;
  const targetSegIds = targetSegRows.map((r) => r.id);

  let externalRefundRows = [];
  if (targetSegIds.length > 0) {
    const extRes = await clientOrPool.query(
      `SELECT id, source_statement_id, source_extracted_row_id, date
       FROM segregation
       WHERE user_id = $1
         AND refund_of_segregation_id = ANY($2::int[])
         AND (import_job_id IS NULL OR import_job_id <> $3);`,
      [userId, targetSegIds, targetJobId]
    );
    externalRefundRows = extRes.rows;
  }

  return { stmt, job, targetSegRows, externalRefundRows };
}

/**
 * Previews undo impact before confirming (edited rows + refunds from other statements).
 */
async function getUndoPreviewForUser(userId, statementId, { importJobId = null } = {}) {
  const { job, targetSegRows, externalRefundRows } = await resolveActiveImportJobForUndo(
    pool,
    userId,
    statementId,
    importJobId
  );

  if (!job || job.status !== 'confirmed' || targetSegRows.length === 0) {
    return {
      canUndo: false,
      importJobId: job?.id || null,
      rowsToRemove: 0,
      editedAfterPostingCount: 0,
      linkedExternalRefundsCount: 0,
      affectedMonths: [],
      requiresConfirmation: false,
    };
  }

  const editedAfterPostingCount = targetSegRows.filter((r) => r.is_user_edited).length;
  const affectedMonths = Array.from(
    new Set(targetSegRows.map((r) => r.statement_month).filter(Boolean))
  ).sort();

  return {
    canUndo: true,
    importJobId: job.id,
    rowsToRemove: targetSegRows.length,
    editedAfterPostingCount,
    linkedExternalRefundsCount: externalRefundRows.length,
    affectedMonths,
    requiresConfirmation: true,
  };
}

/**
 * Atomically reverses a posted import by import_job_id.
 * Requires explicit confirm=true; unlinks and flags refunds from other statements.
 */
async function undoStatementImportForUser(
  userId,
  statementId,
  { confirm = false, importJobId = null } = {}
) {
  assertLedgerPostingEnabled();
  const validStmtId = assertUuid(statementId, 'statement ID');

  const preview = await getUndoPreviewForUser(userId, validStmtId, { importJobId });
  if (!preview.canUndo) {
    throw new StatementPostingError(
      'NO_ACTIVE_IMPORT_TO_UNDO',
      'No active posted import found for this statement.',
      409
    );
  }
  if (confirm !== true) {
    throw new StatementPostingError(
      'UNDO_CONFIRMATION_REQUIRED',
      `Confirm undo: ${preview.rowsToRemove} posted row(s) will be removed` +
        (preview.editedAfterPostingCount > 0
          ? `, ${preview.editedAfterPostingCount} edited after posting`
          : '') +
        (preview.linkedExternalRefundsCount > 0
          ? `, and ${preview.linkedExternalRefundsCount} refund(s) from other statements will be unlinked and flagged for review.`
          : '.'),
      409,
      preview
    );
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    await client.query(
      `SELECT id FROM statement_files WHERE id = $1 AND user_id = $2 FOR UPDATE;`,
      [validStmtId, userId]
    );

    const { job, targetSegRows, externalRefundRows } = await resolveActiveImportJobForUndo(
      client,
      userId,
      validStmtId,
      preview.importJobId
    );
    if (!job || job.status !== 'confirmed' || targetSegRows.length === 0) {
      throw new StatementPostingError(
        'NO_ACTIVE_IMPORT_TO_UNDO',
        'No active posted import found for this statement.',
        409
      );
    }

    const targetSegIds = targetSegRows.map((r) => r.id);
    const targetExtractedIds = targetSegRows
      .map((r) => r.source_extracted_row_id)
      .filter(Boolean);
    const editedCount = targetSegRows.filter((r) => r.is_user_edited).length;

    // 1. Unlink any refunds posted from OTHER statements and flag them for review
    let unlinkedRefundsCount = 0;
    if (externalRefundRows.length > 0) {
      const extSegIds = externalRefundRows.map((r) => r.id);
      const extExtractedIds = externalRefundRows
        .map((r) => r.source_extracted_row_id)
        .filter(Boolean);

      await client.query(
        `UPDATE segregation
         SET refund_of_segregation_id = NULL,
             updated_at = NOW()
         WHERE user_id = $1 AND id = ANY($2::int[]);`,
        [userId, extSegIds]
      );

      if (extExtractedIds.length > 0) {
        await client.query(
          `UPDATE extracted_rows
           SET refund_of_extracted_row_id = NULL,
               needs_review = TRUE,
               classification_reason = 'Original purchase import was undone — refund unlinked and flagged for review',
               updated_at = NOW()
           WHERE user_id = $1 AND id = ANY($2::uuid[]);`,
          [userId, extExtractedIds]
        );
      }
      unlinkedRefundsCount = extSegIds.length;
    }

    // Also unlink any unposted refund rows in other statements referencing undone extracted rows
    if (targetExtractedIds.length > 0) {
      await client.query(
        `UPDATE extracted_rows
         SET refund_of_extracted_row_id = NULL,
             needs_review = TRUE,
             classification_reason = 'Original purchase import was undone — refund unlinked and flagged for review',
             updated_at = NOW()
         WHERE user_id = $1
           AND statement_file_id <> $2
           AND refund_of_extracted_row_id = ANY($3::uuid[]);`,
        [userId, validStmtId, targetExtractedIds]
      );
    }

    // 2. Clear symmetric deferred link on extracted_rows and delete witnesses BEFORE deleting segregation
    await client.query(
      `DELETE FROM statement_transaction_witnesses
       WHERE user_id = $1 AND segregation_id = ANY($2::int[]);`,
      [userId, targetSegIds]
    );

    await client.query(
      `UPDATE extracted_rows
       SET posted_segregation_id = NULL,
           posted_at = NULL,
           updated_at = NOW()
       WHERE user_id = $1 AND posted_segregation_id = ANY($2::int[]);`,
      [userId, targetSegIds]
    );

    // 3. Delete refund rows in this import_job_id first so ON DELETE SET NULL never updates
    //    a row about to be deleted (which would fire deferred AFTER UPDATE link checks),
    //    then delete all remaining segregation rows for this import_job_id.
    const delRefundsRes = await client.query(
      `DELETE FROM segregation
       WHERE user_id = $1 AND import_job_id = $2 AND refund_of_segregation_id IS NOT NULL;`,
      [userId, job.id]
    );

    const delRestRes = await client.query(
      `DELETE FROM segregation
       WHERE user_id = $1 AND import_job_id = $2;`,
      [userId, job.id]
    );
    const totalRemoved = (delRefundsRes.rowCount || 0) + (delRestRes.rowCount || 0);

    // 5. Mark ledger_post import_job as undone
    await client.query(
      `UPDATE import_jobs
       SET status = 'undone',
           undone_at = NOW(),
           undone_by = $2
       WHERE id = $1 AND user_id = $2;`,
      [job.id, userId]
    );

    // 6. Recompute statement status & latest confirmed post job
    const remRes = await client.query(
      `SELECT COUNT(*)::int AS remaining_posted
       FROM extracted_rows
       WHERE statement_file_id = $1 AND user_id = $2 AND posted_segregation_id IS NOT NULL;`,
      [validStmtId, userId]
    );
    const remainingPosted = remRes.rows[0]?.remaining_posted || 0;

    const prevJobRes = await client.query(
      `SELECT id
       FROM import_jobs
       WHERE user_id = $1
         AND statement_file_id = $2
         AND job_kind = 'ledger_post'
         AND status = 'confirmed'
       ORDER BY created_at DESC
       LIMIT 1;`,
      [userId, validStmtId]
    );
    const nextLastJobId = prevJobRes.rows[0]?.id || null;
    const nextStmtStatus = remainingPosted > 0 ? 'partially_confirmed' : 'ready_for_review';

    await client.query(
      `UPDATE statement_files
       SET status = $3,
           row_count_confirmed = $4,
           confirmed_at = CASE WHEN $4 > 0 THEN confirmed_at ELSE NULL END,
           last_posted_import_job_id = $5,
           updated_at = NOW()
       WHERE id = $1 AND user_id = $2;`,
      [validStmtId, userId, nextStmtStatus, remainingPosted, nextLastJobId]
    );

    await client.query(
      `INSERT INTO statement_import_audit (
         user_id, statement_file_id, import_job_id, action,
         rows_removed, edited_rows_affected, unlinked_refunds_count, details
       )
       VALUES ($1, $2, $3, 'undo', $4, $5, $6, $7::jsonb);`,
      [
        userId,
        validStmtId,
        job.id,
        totalRemoved,
        editedCount,
        unlinkedRefundsCount,
        JSON.stringify({ nextStatementStatus: nextStmtStatus }),
      ]
    );

    await client.query('COMMIT');

    return {
      undone: true,
      importJobId: job.id,
      statementId: validStmtId,
      rowsRemoved: totalRemoved,
      editedRowsAffected: editedCount,
      unlinkedRefundsCount,
      status: nextStmtStatus,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    if (err instanceof StatementPostingError) throw err;
    console.error('[statementPosting] undo error:', err.code, err.constraint, err.message);
    throw new StatementPostingError(
      'UNDO_FAILED',
      'Failed to undo import cleanly; transaction was rolled back.',
      500
    );
  } finally {
    client.release();
  }
}

module.exports = {
  StatementPostingError,
  isLedgerPostingEnabled,
  getPostingPreviewForUser,
  postStatementToLedgerForUser,
  getUndoPreviewForUser,
  undoStatementImportForUser,
};
