const crypto = require('crypto');
const zlib = require('zlib');
const { PDFParse, PasswordException } = require('pdf-parse');
const { parse: parseCsvSync } = require('csv-parse/sync');
const pool = require('../db');
const {
  StatementStorageError,
  readAndDecryptBufferAsync,
  purgeExpiredStatementFiles,
} = require('./statementStorage.service');
const {
  AiMicroserviceError,
  extractStatementViaService,
  isMicroserviceUnreachableError,
} = require('./aiMicroserviceClient.service');
const {
  evaluateStatementAccuracy,
  isValidIsoDate,
  parseDecimalToPaise,
  paiseToDecimalString,
  formatAccuracyFlagReason,
  computeStatementReconciliationFields,
  emptyStatementRowCounts,
  getStatementRowCountsFromSql,
} = require('./statementAccuracyGate.service');
const {
  setInMemoryPdfPassword,
  getInMemoryPdfPassword,
  clearInMemoryPdfPassword,
} = require('./statementPasswordCache.service');
const { getClassificationPreviewContext } = require('./statementClassification.service');
const { computeStatementWitnessKeys } = require('../utils/statementWitness');
const {
  detectChannel,
  extractAndNormalizeCounterparty,
  buildCounterpartyMatchKey,
} = require('./descriptionNormalizer.service');
const {
  formatCalendarDate,
  extractNormalizedTime,
  normalizeCalendarDateInput,
} = require('../utils/istDate');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IMAGE_ONLY_FORMATS = new Set(['jpg', 'png', 'heic', 'photo_group']);

class StatementExtractionServiceError extends Error {
  constructor(code, message, status = 400, details = undefined) {
    super(message);
    this.name = 'StatementExtractionServiceError';
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

function assertValidUuid(id, label = 'ID') {
  if (!id || typeof id !== 'string' || !UUID_REGEX.test(id.trim())) {
    throw new StatementExtractionServiceError('INVALID_ID', `Invalid ${label}.`, 400);
  }
  return id.trim();
}

function normalizeNarrationForFingerprint(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function formatPgDate(val) {
  return formatCalendarDate(val);
}

function addDaysCalendar(isoDate, deltaDays) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays, 12, 0, 0));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(
    dt.getUTCDate()
  ).padStart(2, '0')}`;
}

function calendarDayDiff(isoA, isoB) {
  const [ya, ma, da] = isoA.split('-').map(Number);
  const [yb, mb, db] = isoB.split('-').map(Number);
  const msA = Date.UTC(ya, ma - 1, da, 12, 0, 0);
  const msB = Date.UTC(yb, mb - 1, db, 12, 0, 0);
  return Math.round(Math.abs(msA - msB) / (24 * 60 * 60 * 1000));
}

function mapSegregationDirection(segRow) {
  const flow = segRow.flow_type || '';
  const type = segRow.type || '';
  if (flow === 'income' || type === 'fixed_income' || type === 'additional_income') {
    return 'credit';
  }
  if (
    flow === 'expense' ||
    flow === 'bill' ||
    type === 'fixed_expense' ||
    type === 'additional_expense' ||
    type === 'bill'
  ) {
    return 'debit';
  }
  return null;
}

function mapStatementFormatToLayoutFormat(fileFormat) {
  if (fileFormat === 'pdf') return 'pdf_text';
  if (fileFormat === 'csv') return 'csv';
  if (fileFormat === 'xlsx') return 'xlsx';
  if (fileFormat === 'xls') return 'xls';
  return null;
}

function formatPreviewStatement(row, counts = null) {
  const recon = computeStatementReconciliationFields(row);
  return {
    id: row.id,
    importJobId: row.import_job_id,
    bankAccountId: row.bank_account_id,
    layoutId: row.layout_id || null,
    originalFilename: row.original_filename,
    fileFormat: row.file_format,
    mimeType: row.mime_type,
    fileSizeBytes: Number(row.file_size_bytes),
    pageCount: Number(row.page_count),
    isPasswordProtected: Boolean(row.is_password_protected),
    extractionMethod: row.extraction_method || null,
    detectedOrder: row.detected_order || null,
    bankName: row.bank_name || null,
    accountLast4: row.account_last4 || null,
    periodStart: formatPgDate(row.period_start),
    periodEnd: formatPgDate(row.period_end),
    statementMonths: Array.isArray(row.statement_months) ? row.statement_months : [],
    openingBalance: recon.openingBalance,
    closingBalance: recon.closingBalance,
    computedClosing: recon.computedClosing,
    difference: recon.difference,
    openingSource: row.reconciliation_details?.openingSource || null,
    closingSource: row.reconciliation_details?.closingSource || null,
    tailIndependentlyVerified:
      row.reconciliation_details?.tailIndependentlyVerified ?? null,
    tailVerificationNote: row.reconciliation_details?.tailVerificationNote || null,
    openingVerificationNote: row.reconciliation_details?.openingVerificationNote || null,
    totalCredits: row.total_credits !== null && row.total_credits !== undefined ? String(row.total_credits) : '0.00',
    totalDebits: row.total_debits !== null && row.total_debits !== undefined ? String(row.total_debits) : '0.00',
    reconciliationStatus: row.reconciliation_status || 'unverified',
    reconciliationDelta: recon.difference,
    reconciliationDetails: row.reconciliation_details || null,
    status: row.status,
    errorCode: row.error_code || null,
    errorMessage: row.error_message || null,
    rowCountExtracted: Number(row.row_count_extracted || 0),
    rowCountFailed: Number(row.row_count_failed || 0),
    rowCountConfirmed: Number(row.row_count_confirmed || 0),
    counts: counts || emptyStatementRowCounts(),
    confirmedAt: row.confirmed_at || null,
    lastPostedImportJobId: row.last_posted_import_job_id || null,
    extractedAt: row.extracted_at || null,
    classifiedAt: row.classified_at || null,
    classificationSummary: row.classification_summary || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function formatExtractedRowForPreview(row) {
  const channel = row.detected_channel || detectChannel(row.raw_description);
  const cpInfo =
    row.counterparty_display && row.counterparty_key
      ? null
      : extractAndNormalizeCounterparty(row.raw_description, row.clean_merchant, channel);
  const counterpartyDisplay =
    row.counterparty_display ||
    cpInfo?.counterpartyDisplay ||
    row.normalized_counterparty ||
    row.clean_merchant ||
    null;
  const counterpartyKey = row.counterparty_key || cpInfo?.counterpartyKey || null;
  const vpaHandle = row.vpa_handle || cpInfo?.vpaHandle || null;
  const isPhonePayee = Boolean(
    (counterpartyKey && /^[6-9]\d{9}$|^91[6-9]\d{9}$/.test(counterpartyKey)) ||
      /^Phone\s+[6-9]\d{9}$/i.test(String(counterpartyDisplay || ''))
  );
  const accuracyErrors = Array.isArray(row.accuracy_errors) ? row.accuracy_errors : [];
  const hasAccuracyError =
    row.accuracy_status === 'failed' || Boolean(row.precision_flagged) || accuracyErrors.length > 0;
  const flagReason = hasAccuracyError
    ? formatAccuracyFlagReason(accuracyErrors) || 'Row flagged for review.'
    : row.duplicate_status === 'potential_manual_duplicate' || row.needs_review
    ? row.classification_reason || null
    : null;
  const editedByUser = Boolean(row.is_user_edited);

  return {
    id: row.id,
    rowIndex: Number(row.row_index),
    pageNumber: Number(row.page_number || 1),
    txnDate: formatPgDate(row.txn_date),
    txnTime: row.txn_time || null,
    statementMonth: row.statement_month || null,
    rawDateText: row.raw_date_text || null,
    direction: row.direction || null,
    amount: row.amount !== null && row.amount !== undefined ? String(row.amount) : null,
    amountPaise: row.amount_paise !== null && row.amount_paise !== undefined ? String(row.amount_paise) : null,
    rawAmountText: row.raw_amount_text || null,
    balanceAfter: row.balance_after !== null && row.balance_after !== undefined ? String(row.balance_after) : null,
    balanceAfterPaise:
      row.balance_after_paise !== null && row.balance_after_paise !== undefined
        ? String(row.balance_after_paise)
        : null,
    rawBalanceText: row.raw_balance_text || null,
    rawDescription: row.raw_description,
    cleanMerchant: row.clean_merchant,
    bankReference: row.bank_reference || null,
    detectedChannel: row.detected_channel || null,
    normalizedCounterparty: row.normalized_counterparty || null,
    counterpartyDisplay,
    counterpartyKey,
    vpaHandle,
    isPhonePayee,
    appliedRuleId: row.applied_rule_id || null,
    precisionFlagged: Boolean(row.precision_flagged),
    accuracyStatus: row.accuracy_status || 'passed',
    accuracyErrors,
    flagReason,
    flag_reason: flagReason,
    extractionConfidence:
      row.extraction_confidence !== null && row.extraction_confidence !== undefined
        ? String(row.extraction_confidence)
        : null,
    duplicateStatus: row.duplicate_status || 'unique',
    duplicateOfSegregationId: row.duplicate_of_segregation_id || null,
    witnessKey: row.witness_key || null,
    isIncluded: Boolean(row.is_included),
    isUserEdited: editedByUser,
    editedByUser,
    edited_by_user: editedByUser,
    isSkipped: Boolean(row.is_skipped),
    skippedAt: row.skipped_at || null,
    postedSegregationId: row.posted_segregation_id || null,
    postedAt: row.posted_at || null,
    suggestedType: row.suggested_type || null,
    suggestedFlowType: row.suggested_flow_type || null,
    suggestedFlowNature: row.suggested_flow_nature || null,
    suggestedCategory: row.suggested_category || null,
    classificationSource: row.classification_source || null,
    classificationConfidence:
      row.classification_confidence !== null && row.classification_confidence !== undefined
        ? String(row.classification_confidence)
        : null,
    classificationReason: row.classification_reason || null,
    needsReview: Boolean(row.needs_review),
    recurringSeriesId: row.recurring_series_id || null,
    refundOfExtractedRowId: row.refund_of_extracted_row_id || null,
  };
}

async function recalculateImportJobForExtraction(clientOrPool, userId, jobId) {
  const res = await clientOrPool.query(
    `SELECT status, error_code, error_message
     FROM statement_files
     WHERE import_job_id = $1 AND user_id = $2;`,
    [jobId, userId]
  );
  const rows = res.rows;
  const total = rows.length;
  const needsPwd = rows.filter((r) => r.status === 'needs_password').length;
  const failed = rows.filter((r) => r.status === 'failed').length;
  const uploaded = rows.filter((r) => r.status === 'uploaded').length;
  const aiUnavailable = rows.filter((r) => r.status === 'ai_extraction_not_available').length;
  const ready = rows.filter(
    (r) => r.status === 'ready_for_review' || r.status === 'partially_confirmed' || r.status === 'confirmed'
  ).length;
  const confirmed = rows.filter((r) => r.status === 'confirmed').length;

  let nextStatus = 'uploaded';
  let lastErrorCode = null;
  let lastErrorMessage = null;

  if (needsPwd > 0) {
    nextStatus = 'awaiting_password';
    lastErrorCode = 'PASSWORD_REQUIRED';
    lastErrorMessage = `${needsPwd} PDF statement(s) require a password.`;
  } else if (confirmed === total && total > 0) {
    nextStatus = 'confirmed';
  } else if (ready > 0 && (uploaded > 0 || failed > 0 || aiUnavailable > 0)) {
    nextStatus = 'partial_ready';
    if (aiUnavailable > 0) {
      lastErrorCode = 'AI_EXTRACTION_NOT_AVAILABLE';
      lastErrorMessage = `${aiUnavailable} scanned PDF/photo statement(s) require AI extraction (not available yet).`;
    }
  } else if (ready > 0) {
    nextStatus = 'ready_for_review';
  } else if (aiUnavailable === total && total > 0) {
    nextStatus = 'partial_ready';
    lastErrorCode = 'AI_EXTRACTION_NOT_AVAILABLE';
    lastErrorMessage = 'AI extraction not available yet for scanned PDFs or photos.';
  } else if (failed > 0) {
    nextStatus = 'failed';
    const firstFailed = rows.find((r) => r.status === 'failed');
    lastErrorCode = firstFailed?.error_code || 'EXTRACTION_FAILED';
    lastErrorMessage = firstFailed?.error_message || 'Extraction failed for one or more statements.';
  }

  const processed = ready + uploaded + aiUnavailable;
  const updated = await clientOrPool.query(
    `UPDATE import_jobs
     SET status = $3::varchar,
         processed_statements = $4,
         failed_statements = $5,
         last_error_code = $6,
         last_error_message = $7,
         completed_at = CASE WHEN $3::varchar IN ('ready_for_review', 'confirmed', 'failed', 'uploaded') THEN NOW() ELSE completed_at END
     WHERE id = $1 AND user_id = $2
     RETURNING *;`,
    [jobId, userId, nextStatus, processed, failed, lastErrorCode, lastErrorMessage]
  );
  return updated.rows[0];
}

function buildRowFingerprints(userId, stmt, evaluatedRows) {
  const acctKey = stmt.bank_account_id
    ? String(stmt.bank_account_id)
    : `${(stmt.bank_name || '').trim().toLowerCase()}:${stmt.account_last4 || ''}`;

  const occCounter = new Map();

  return evaluatedRows.map((row) => {
    const normNarr = normalizeNarrationForFingerprint(row.rawDescription);
    if (row.txnDate && row.direction && row.amountPaise !== null && row.amountPaise > 0n) {
      const baseParts = [
        String(userId),
        acctKey,
        row.txnDate,
        row.direction,
        row.amountPaise.toString(),
        normNarr,
        row.bankReference || '',
        row.balanceAfterPaise !== null ? row.balanceAfterPaise.toString() : '',
      ];
      const baseKey = baseParts.join('|');
      const occ = (occCounter.get(baseKey) || 0) + 1;
      occCounter.set(baseKey, occ);
      return sha256Hex(`${baseKey}|${occ}`);
    }

    return sha256Hex(
      ['FAILED', String(userId), String(stmt.id), String(row.rowIndex), row.rawDateText || '', row.rawAmountText || '', normNarr].join('|')
    );
  });
}

async function detectDuplicatesReadOnly(client, userId, statementId, evaluatedRows, fingerprints, witnessKeys = []) {
  // 1. Layer 2: Exact statement overlap against posted witnesses first, then other extracted statements
  const uniqueWitnessKeys = Array.from(new Set((witnessKeys || []).filter(Boolean)));
  const uniqueFps = Array.from(new Set(fingerprints));
  const witnessMatchMap = new Map();
  const fpMatchMap = new Map();

  if (uniqueWitnessKeys.length > 0) {
    const witnessMatches = await client.query(
      `SELECT witness_key, segregation_id, statement_file_id
       FROM statement_transaction_witnesses
       WHERE user_id = $1
         AND statement_file_id <> $2
         AND witness_key = ANY($3::char(64)[])
       ORDER BY created_at ASC;`,
      [userId, statementId, uniqueWitnessKeys]
    );
    for (const w of witnessMatches.rows) {
      if (!witnessMatchMap.has(w.witness_key)) {
        witnessMatchMap.set(w.witness_key, {
          postedSegregationId: w.segregation_id || null,
          otherStatementId: w.statement_file_id,
        });
      }
    }

    const rowWitnessMatches = await client.query(
      `SELECT er.witness_key, er.posted_segregation_id, er.statement_file_id
       FROM extracted_rows er
       INNER JOIN statement_files sf
         ON sf.id = er.statement_file_id AND sf.user_id = er.user_id
       WHERE er.user_id = $1
         AND er.statement_file_id <> $2
         AND er.witness_key = ANY($3::char(64)[])
         AND sf.status IN ('ready_for_review', 'partially_confirmed', 'confirmed')
       ORDER BY (er.posted_segregation_id IS NOT NULL) DESC, er.created_at ASC;`,
      [userId, statementId, uniqueWitnessKeys]
    );
    for (const m of rowWitnessMatches.rows) {
      if (!witnessMatchMap.has(m.witness_key)) {
        witnessMatchMap.set(m.witness_key, {
          postedSegregationId: m.posted_segregation_id || null,
          otherStatementId: m.statement_file_id,
        });
      }
    }
  }

  if (uniqueFps.length > 0) {
    const stmtMatches = await client.query(
      `SELECT er.row_fingerprint, er.posted_segregation_id, er.statement_file_id
       FROM extracted_rows er
       INNER JOIN statement_files sf
         ON sf.id = er.statement_file_id AND sf.user_id = er.user_id
       WHERE er.user_id = $1
         AND er.statement_file_id <> $2
         AND er.row_fingerprint = ANY($3::char(64)[])
         AND sf.status IN ('ready_for_review', 'partially_confirmed', 'confirmed')
       ORDER BY (er.posted_segregation_id IS NOT NULL) DESC, er.created_at ASC;`,
      [userId, statementId, uniqueFps]
    );
    for (const m of stmtMatches.rows) {
      if (!fpMatchMap.has(m.row_fingerprint)) {
        fpMatchMap.set(m.row_fingerprint, {
          postedSegregationId: m.posted_segregation_id || null,
          otherStatementId: m.statement_file_id,
        });
      }
    }
  }

  // 2. Layer 2b: Cross-statement & intra-statement normalized payee+amount+date overlap
  const distinctDates = Array.from(new Set(evaluatedRows.map((r) => r.txnDate).filter(Boolean)));
  const crossNormMap = new Map();
  if (distinctDates.length > 0) {
    const crossNormRes = await client.query(
      `SELECT er.txn_date, er.direction, er.amount_paise, er.balance_after_paise,
              er.raw_description, er.clean_merchant, er.detected_channel, er.bank_reference,
              er.counterparty_key, er.normalized_counterparty, er.posted_segregation_id
       FROM extracted_rows er
       INNER JOIN statement_files sf
         ON sf.id = er.statement_file_id AND sf.user_id = er.user_id
       WHERE er.user_id = $1
         AND er.statement_file_id <> $2
         AND sf.status IN ('ready_for_review', 'partially_confirmed', 'confirmed', 'posted')
         AND er.txn_date = ANY($3::date[])
       ORDER BY (er.posted_segregation_id IS NOT NULL) DESC, er.created_at ASC;`,
      [userId, statementId, distinctDates]
    );
    for (const er of crossNormRes.rows) {
      const erDate = formatPgDate(er.txn_date);
      if (!erDate || !er.direction || er.amount_paise === null) continue;
      let cpKey = er.counterparty_key || er.normalized_counterparty || null;
      if (!cpKey) {
        const ch = er.detected_channel || detectChannel(er.raw_description);
        const cp = extractAndNormalizeCounterparty(er.raw_description, er.clean_merchant, ch);
        cpKey = cp.counterpartyKey || cp.normalizedCounterparty || er.clean_merchant;
      }
      const normKey = buildCounterpartyMatchKey(cpKey);
      if (!normKey) continue;
      const composite = `${erDate}|${er.direction}|${String(er.amount_paise)}|${normKey}`;
      if (!crossNormMap.has(composite)) crossNormMap.set(composite, []);
      crossNormMap.get(composite).push({
        postedSegregationId: er.posted_segregation_id || null,
        balanceAfterPaise: er.balance_after_paise !== null ? BigInt(er.balance_after_paise) : null,
        used: false,
      });
    }
  }

  // 3. Layer 3: Potential matches against manual segregation entries (FLAG ONLY, keep is_included = TRUE)
  const validDates = distinctDates.sort();
  const manualCandidatesByAmount = new Map();

  if (validDates.length > 0) {
    const minSearchDate = addDaysCalendar(validDates[0], -1);
    const maxSearchDate = addDaysCalendar(validDates[validDates.length - 1], 1);

    const segRes = await client.query(
      `SELECT id, date, amount::text AS amount_text, type, flow_type, source_type
       FROM segregation
       WHERE user_id = $1
         AND source_type IN ('manual', 'sms_parser', 'ai_assistant')
         AND date BETWEEN $2::date AND $3::date
       ORDER BY id ASC;`,
      [userId, minSearchDate, maxSearchDate]
    );

    for (const seg of segRes.rows) {
      const parsedAmt = parseDecimalToPaise(seg.amount_text);
      const segDate = formatPgDate(seg.date);
      const segDir = mapSegregationDirection(seg);
      if (!parsedAmt.valid || !segDate || !segDir) continue;
      const key = `${segDir}:${parsedAmt.paise.toString()}`;
      if (!manualCandidatesByAmount.has(key)) manualCandidatesByAmount.set(key, []);
      manualCandidatesByAmount.get(key).push({ id: seg.id, date: segDate });
    }
  }

  const seenIntraKeys = new Set();

  return evaluatedRows.map((row, i) => {
    const fp = fingerprints[i];
    const wk = witnessKeys[i] || null;
    const exactMatch = (wk && witnessMatchMap.get(wk)) || fpMatchMap.get(fp);
    if (exactMatch) {
      return {
        rowFingerprint: fp,
        witnessKey: wk,
        duplicateStatus: 'exact_statement_duplicate',
        duplicateOfSegregationId: exactMatch.postedSegregationId,
        isIncluded: false,
      };
    }

    if (row.txnDate && row.direction && row.amountPaise !== null) {
      const ch = detectChannel(row.rawDescription);
      const cp = extractAndNormalizeCounterparty(row.rawDescription, row.cleanMerchant, ch);
      const normKey = buildCounterpartyMatchKey(cp.counterpartyKey || cp.normalizedCounterparty || row.cleanMerchant);
      if (normKey) {
        const composite = `${row.txnDate}|${row.direction}|${row.amountPaise.toString()}|${normKey}`;
        const crossCandidates = crossNormMap.get(composite) || [];
        const crossMatch = crossCandidates.find(
          (c) =>
            !c.used &&
            (row.balanceAfterPaise === null ||
              c.balanceAfterPaise === null ||
              c.balanceAfterPaise === row.balanceAfterPaise)
        );
        if (crossMatch) {
          crossMatch.used = true;
          return {
            rowFingerprint: fp,
            witnessKey: wk,
            duplicateStatus: 'exact_statement_duplicate',
            duplicateOfSegregationId: crossMatch.postedSegregationId,
            isIncluded: false,
          };
        }

        // Intra-statement duplicate detection (preserves same-day distinct purchases that differ in running balance)
        let intraDisc = null;
        if (row.balanceAfterPaise !== null) {
          intraDisc = `${composite}|bal:${row.balanceAfterPaise.toString()}`;
        } else if (row.bankReference) {
          intraDisc = `${composite}|ref:${String(row.bankReference).trim().toUpperCase()}`;
        } else {
          intraDisc = `${composite}|narr:${normalizeNarrationForFingerprint(row.rawDescription)}`;
        }
        if (seenIntraKeys.has(intraDisc)) {
          return {
            rowFingerprint: fp,
            witnessKey: wk,
            duplicateStatus: 'exact_statement_duplicate',
            duplicateOfSegregationId: null,
            isIncluded: false,
          };
        }
        seenIntraKeys.add(intraDisc);
      }

      const key = `${row.direction}:${row.amountPaise.toString()}`;
      const candidates = manualCandidatesByAmount.get(key) || [];
      const manualMatch = candidates.find((c) => calendarDayDiff(c.date, row.txnDate) <= 1);
      if (manualMatch) {
        return {
          rowFingerprint: fp,
          witnessKey: wk,
          duplicateStatus: 'potential_manual_duplicate',
          duplicateOfSegregationId: manualMatch.id,
          // Mandatory rule: manual matches are flagged ONLY, never skipped automatically
          isIncluded: row.accuracyStatus === 'passed',
        };
      }
    }

    return {
      rowFingerprint: fp,
      witnessKey: wk,
      duplicateStatus: 'unique',
      duplicateOfSegregationId: null,
      isIncluded: row.accuracyStatus === 'passed',
    };
  });
}

async function extractStatementForUser(userId, statementId, { password = null } = {}) {
  const validId = assertValidUuid(statementId, 'statement ID');
  await purgeExpiredStatementFiles(pool);

  const stmtRes = await pool.query(
    `SELECT *
     FROM statement_files
     WHERE id = $1 AND user_id = $2;`,
    [validId, userId]
  );
  if (stmtRes.rows.length === 0) {
    throw new StatementExtractionServiceError('STATEMENT_NOT_FOUND', 'Statement not found.', 404);
  }

  const stmt = stmtRes.rows[0];
  if (
    Number(stmt.row_count_confirmed || 0) > 0 ||
    stmt.status === 'confirmed' ||
    stmt.status === 'posted' ||
    stmt.status === 'partially_confirmed'
  ) {
    throw new StatementExtractionServiceError(
      'STATEMENT_ALREADY_CONFIRMED',
      'Cannot re-extract a statement whose transactions have already been posted.',
      409
    );
  }

  // Photos / image statements cannot be extracted locally without AI/OCR
  if (IMAGE_ONLY_FORMATS.has(stmt.file_format)) {
    const updatedRes = await pool.query(
      `UPDATE statement_files
       SET status = 'ai_extraction_not_available',
           extraction_method = 'image_ocr',
           reconciliation_status = 'not_verifiable',
           error_code = 'AI_EXTRACTION_NOT_AVAILABLE',
           error_message = 'AI extraction not available yet',
           extracted_at = NOW(),
           updated_at = NOW()
       WHERE id = $1 AND user_id = $2
       RETURNING *;`,
      [validId, userId]
    );
    await recalculateImportJobForExtraction(pool, userId, stmt.import_job_id);
    return {
      aiExtractionRequired: true,
      message: 'AI extraction not available yet',
      statement: formatPreviewStatement(updatedRes.rows[0]),
      preview: null,
    };
  }

  if (stmt.deleted_from_storage_at || !stmt.storage_rel_path) {
    throw new StatementExtractionServiceError(
      'STORAGE_FILE_EXPIRED_OR_MISSING',
      'Encrypted statement file has expired or is no longer available in storage.',
      410
    );
  }

  // Resolve in-memory PDF password (request param takes priority over session memory cache)
  let effectivePassword = null;
  if (typeof password === 'string' && password.length > 0) {
    effectivePassword = password;
  } else if (stmt.is_password_protected) {
    effectivePassword = getInMemoryPdfPassword(userId, validId);
  }

  if (stmt.file_format === 'pdf' && stmt.is_password_protected && !effectivePassword) {
    await pool.query(
      `UPDATE statement_files
       SET status = 'needs_password',
           error_code = 'PASSWORD_REQUIRED',
           error_message = 'PDF password is required for extraction.',
           updated_at = NOW()
       WHERE id = $1 AND user_id = $2;`,
      [validId, userId]
    );
    await recalculateImportJobForExtraction(pool, userId, stmt.import_job_id);
    throw new StatementExtractionServiceError(
      'PASSWORD_REQUIRED',
      'PDF is password-protected. Please enter the PDF password to extract.',
      422,
      { requiresPassword: true }
    );
  }

  let fileBuffer;
  try {
    fileBuffer = await readAndDecryptBufferAsync({
      userId,
      storageRelPath: stmt.storage_rel_path,
      encryptionIvHex: stmt.encryption_iv,
      encryptionTagHex: stmt.encryption_tag,
      encryptedBlob: stmt.encrypted_blob || null,
    });
  } catch (err) {
    if (err instanceof StatementStorageError) {
      throw new StatementExtractionServiceError(err.code, err.message, err.status || 410);
    }
    throw err;
  }

  // Delegate parsing to local Python extraction microservice over loopback HMAC first;
  // automatically fall back to pure deterministic Node.js PDF/CSV/Excel extraction when unreachable.
  let pyResp = null;
  try {
    pyResp = await extractStatementViaService({
      fileBuffer,
      fileFormat: stmt.file_format,
      password: effectivePassword,
    });
    if (!pyResp || !pyResp.success || !pyResp.data) {
      if (isMicroserviceUnreachableError(pyResp)) {
        throw new AiMicroserviceError(
          pyResp?.message || 'Local statement extraction service is unavailable or timed out.',
          {
            code: pyResp?.error || 'CONNECTION_FAILED',
            statusCode: pyResp?.statusCode || 503,
            endpoint: pyResp?.endpoint || '/internal/v1/statements/extract',
            details: pyResp?.details || null,
          }
        );
      }
    }
  } catch (microErr) {
    if (isMicroserviceUnreachableError(microErr)) {
      const reason = microErr.code || microErr.message || 'MICROSERVICE_UNAVAILABLE';
      console.warn(
        `⚠️ [STS FINTECH STATEMENTS] AI microservice unreachable (${reason}); using deterministic Node.js statement extraction.`
      );
      pyResp = await extractStatementViaNodeFallback({
        fileBuffer,
        fileFormat: stmt.file_format,
        password: effectivePassword,
        bankName: stmt.bank_name || null,
        accountLast4: stmt.account_last4 || null,
      });
    } else {
      throw microErr;
    }
  }

  if (!pyResp || !pyResp.success || !pyResp.data) {
    const errCode = String(pyResp?.error || 'EXTRACTION_FAILED').slice(0, 64);
    const errMsg = String(pyResp?.message || 'Failed to extract statement.').slice(0, 255);
    const httpStatus = Number(pyResp?.statusCode) >= 400 ? Number(pyResp.statusCode) : 502;
    const errDetails = pyResp?.details?.details || undefined;

    if (errCode === 'CONNECTION_FAILED' || errCode === 'REQUEST_TIMEOUT') {
      throw new StatementExtractionServiceError(
        errCode,
        'Local statement extraction service is unavailable or timed out.',
        httpStatus
      );
    }

    await pool.query(
      `UPDATE statement_files
       SET status = 'failed',
           error_code = $3,
           error_message = $4,
           updated_at = NOW()
       WHERE id = $1 AND user_id = $2;`,
      [validId, userId, errCode, errMsg]
    );
    await recalculateImportJobForExtraction(pool, userId, stmt.import_job_id);
    throw new StatementExtractionServiceError(errCode, errMsg, httpStatus, errDetails);
  }

  const pyData = pyResp.data;

  // Handle locked/wrong-password PDF from pikepdf
  if (pyData.status === 'needs_password') {
    clearInMemoryPdfPassword(userId, validId);
    const errCode = pyData.error_code || 'PASSWORD_REQUIRED';
    const errMsg = pyData.message || 'PDF password required.';
    await pool.query(
      `UPDATE statement_files
       SET status = 'needs_password',
           error_code = $3,
           error_message = $4,
           updated_at = NOW()
       WHERE id = $1 AND user_id = $2;`,
      [validId, userId, String(errCode).slice(0, 64), String(errMsg).slice(0, 255)]
    );
    await recalculateImportJobForExtraction(pool, userId, stmt.import_job_id);
    throw new StatementExtractionServiceError(errCode, errMsg, 422, { requiresPassword: true });
  }

  // Handle scanned/image-only PDF detection
  if (pyData.status === 'ai_extraction_not_available') {
    if (effectivePassword) {
      setInMemoryPdfPassword(userId, validId, effectivePassword);
    }
    const updatedRes = await pool.query(
      `UPDATE statement_files
       SET status = 'ai_extraction_not_available',
           extraction_method = $3,
           reconciliation_status = 'not_verifiable',
           error_code = 'AI_EXTRACTION_NOT_AVAILABLE',
           error_message = 'AI extraction not available yet',
           extracted_at = NOW(),
           updated_at = NOW()
       WHERE id = $1 AND user_id = $2
       RETURNING *;`,
      [validId, userId, pyData.extraction_method || 'pdf_ocr']
    );
    await recalculateImportJobForExtraction(pool, userId, stmt.import_job_id);
    return {
      aiExtractionRequired: true,
      message: 'AI extraction not available yet',
      statement: formatPreviewStatement(updatedRes.rows[0]),
      preview: null,
    };
  }

  // Cache unlocked password in memory for the active session
  if (stmt.is_password_protected && effectivePassword) {
    setInMemoryPdfPassword(userId, validId, effectivePassword);
  }

  // Single Node accuracy gate (BigInt integer paise, zero floating point)
  const accuracy = evaluateStatementAccuracy({
    rows: pyData.rows || [],
    metadata: pyData.metadata || {},
  });

  const fingerprints = buildRowFingerprints(userId, stmt, accuracy.rows);
  const witnessKeys = computeStatementWitnessKeys(userId, stmt.bank_account_id || null, accuracy.rows);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Ensure no posted rows exist before replacing preview rows
    const postedCheck = await client.query(
      `SELECT COUNT(*)::int AS c
       FROM extracted_rows
       WHERE statement_file_id = $1 AND user_id = $2 AND posted_segregation_id IS NOT NULL;`,
      [validId, userId]
    );
    if (postedCheck.rows[0].c > 0) {
      throw new StatementExtractionServiceError(
        'STATEMENT_ALREADY_CONFIRMED',
        'Cannot re-extract after transactions have been posted to the ledger.',
        409
      );
    }

    const dupInfos = await detectDuplicatesReadOnly(
      client,
      userId,
      validId,
      accuracy.rows,
      fingerprints,
      witnessKeys
    );

    await client.query(
      `DELETE FROM extracted_rows WHERE statement_file_id = $1 AND user_id = $2;`,
      [validId, userId]
    );

    // Save verified bank_layout ONLY when reconciliation_status === 'verified'
    let verifiedLayoutId = null;
    const layoutFormat = mapStatementFormatToLayoutFormat(stmt.file_format);
    if (
      accuracy.reconciliationStatus === 'verified' &&
      layoutFormat &&
      pyData.header_signature_hash &&
      pyData.detected_column_mapping
    ) {
      const bankLabel = stmt.bank_name || 'User Bank';
      const bankCode =
        bankLabel
          .toUpperCase()
          .replace(/[^A-Z0-9]+/g, '_')
          .replace(/^_+|_+$/g, '')
          .slice(0, 48) || 'USER_BANK';

      const existingLayout = await client.query(
        `SELECT id
         FROM bank_layouts
         WHERE COALESCE(user_id, 0) = $1
           AND file_format = $2
           AND header_signature_hash = $3;`,
        [userId, layoutFormat, pyData.header_signature_hash]
      );

      if (existingLayout.rows.length > 0) {
        const upLayout = await client.query(
          `UPDATE bank_layouts
           SET column_mapping = $2::jsonb,
               is_verified = TRUE,
               confidence_score = 1.000,
               updated_at = NOW()
           WHERE id = $1
           RETURNING id;`,
          [existingLayout.rows[0].id, JSON.stringify(pyData.detected_column_mapping)]
        );
        verifiedLayoutId = upLayout.rows[0].id;
      } else {
        const insLayout = await client.query(
          `INSERT INTO bank_layouts (
             user_id, bank_code, bank_name, file_format, header_signature_hash,
             column_mapping, date_format, decimal_separator, confidence_score, is_verified
           )
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'DD/MM/YYYY', '.', 1.000, TRUE)
           RETURNING id;`,
          [
            userId,
            bankCode,
            bankLabel,
            layoutFormat,
            pyData.header_signature_hash,
            JSON.stringify(pyData.detected_column_mapping),
          ]
        );
        verifiedLayoutId = insLayout.rows[0].id;
      }
    }

    for (let i = 0; i < accuracy.rows.length; i++) {
      const r = accuracy.rows[i];
      const dup = dupInfos[i];

      const rowTime =
        r.txnTime ||
        extractNormalizedTime(r.rawDateText) ||
        extractNormalizedTime(r.rawDescription) ||
        null;

      await client.query(
        `INSERT INTO extracted_rows (
           statement_file_id, user_id, bank_account_id, row_index, page_number,
           txn_date, txn_time, raw_date_text, direction,
           amount, amount_paise, raw_amount_text,
           balance_after, balance_after_paise, raw_balance_text,
           raw_description, clean_merchant, bank_reference,
           suggested_type, suggested_flow_type, suggested_flow_nature, suggested_category,
           classification_source, classification_confidence,
           precision_flagged, extraction_confidence, accuracy_status, accuracy_errors,
           row_fingerprint, witness_key, duplicate_status, duplicate_of_segregation_id,
           is_included
         )
         VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9,
           $10, $11, $12,
           $13, $14, $15,
           $16, $17, $18,
           NULL, NULL, NULL, NULL,
           NULL, NULL,
           $19, $20, $21, $22::jsonb,
           $23, $24, $25, $26,
           $27
         );`,
        [
          validId,
          userId,
          stmt.bank_account_id || null,
          r.rowIndex,
          r.pageNumber,
          r.txnDate,
          rowTime,
          r.rawDateText,
          r.direction,
          r.amountDecimal,
          r.amountPaise !== null ? r.amountPaise.toString() : null,
          r.rawAmountText,
          r.balanceAfterDecimal,
          r.balanceAfterPaise !== null ? r.balanceAfterPaise.toString() : null,
          r.rawBalanceText,
          r.rawDescription,
          r.cleanMerchant,
          r.bankReference,
          r.precisionFlagged,
          r.extractionConfidence,
          r.accuracyStatus,
          JSON.stringify(r.accuracyErrors),
          dup.rowFingerprint,
          dup.witnessKey,
          dup.duplicateStatus,
          dup.duplicateOfSegregationId,
          dup.isIncluded,
        ]
      );
    }

    const detectedOrder = ['oldest_first', 'newest_first', 'unknown'].includes(pyData.detected_order)
      ? pyData.detected_order
      : 'unknown';

    await client.query(
      `UPDATE statement_files
       SET layout_id = $3,
           extraction_method = $4,
           detected_order = $5,
           period_start = $6,
           period_end = $7,
           statement_months = $8::text[],
           opening_balance = $9,
           opening_balance_paise = $10,
           closing_balance = $11,
           closing_balance_paise = $12,
           total_credits = $13,
           total_credits_paise = $14,
           total_debits = $15,
           total_debits_paise = $16,
           reconciliation_status = $17,
           reconciliation_delta = $18,
           reconciliation_delta_paise = $19,
           reconciliation_details = $20::jsonb,
           status = 'ready_for_review',
           error_code = NULL,
           error_message = NULL,
           row_count_extracted = $21,
           row_count_failed = $22,
           extracted_at = NOW(),
           classified_at = NULL,
           classification_summary = NULL,
           updated_at = NOW()
       WHERE id = $1 AND user_id = $2;`,
      [
        validId,
        userId,
        verifiedLayoutId,
        pyData.extraction_method || null,
        detectedOrder,
        accuracy.periodStart,
        accuracy.periodEnd,
        accuracy.statementMonths,
        accuracy.openingBalanceDecimal,
        accuracy.openingBalancePaise !== null ? accuracy.openingBalancePaise.toString() : null,
        accuracy.closingBalanceDecimal,
        accuracy.closingBalancePaise !== null ? accuracy.closingBalancePaise.toString() : null,
        accuracy.totalCreditsDecimal,
        accuracy.totalCreditsPaise.toString(),
        accuracy.totalDebitsDecimal,
        accuracy.totalDebitsPaise.toString(),
        accuracy.reconciliationStatus,
        accuracy.reconciliationDeltaDecimal,
        accuracy.reconciliationDeltaPaise !== null ? accuracy.reconciliationDeltaPaise.toString() : null,
        JSON.stringify(accuracy.reconciliationDetails),
        accuracy.rowCountExtracted,
        accuracy.rowCountFailed,
      ]
    );

    await recalculateImportJobForExtraction(client, userId, stmt.import_job_id);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  const preview = await getStatementPreviewForUser(userId, validId);
  return {
    aiExtractionRequired: false,
    message:
      accuracy.reconciliationStatus === 'verified'
        ? 'Statement extracted and verified successfully (read-only preview; not posted to ledger).'
        : accuracy.reconciliationStatus === 'chain_verified'
        ? 'Statement extracted with continuous running balance chain (tail not independently verified; review before posting).'
        : 'Statement extracted for read-only review (check verification details before continuing).',
    statement: preview.statement,
    preview,
  };
}

async function getStatementPreviewForUser(userId, statementId) {
  const validId = assertValidUuid(statementId, 'statement ID');

  const stmtRes = await pool.query(
    `SELECT *
     FROM statement_files
     WHERE id = $1 AND user_id = $2;`,
    [validId, userId]
  );
  if (stmtRes.rows.length === 0) {
    throw new StatementExtractionServiceError('STATEMENT_NOT_FOUND', 'Statement not found.', 404);
  }

  const counts = await getStatementRowCountsFromSql(pool, userId, validId);
  const stmt = formatPreviewStatement(stmtRes.rows[0], counts);
  const rowsRes = await pool.query(
    `SELECT *
     FROM extracted_rows
     WHERE statement_file_id = $1 AND user_id = $2
     ORDER BY row_index ASC;`,
    [validId, userId]
  );

  const formattedRows = rowsRes.rows.map(formatExtractedRowForPreview);

  // Month-wise breakdown computed strictly in BigInt paise
  const monthBuckets = new Map();
  let exactStatementDuplicates = 0;
  let potentialManualDuplicates = 0;

  for (const r of formattedRows) {
    if (r.duplicateStatus === 'exact_statement_duplicate') exactStatementDuplicates++;
    if (r.duplicateStatus === 'potential_manual_duplicate') potentialManualDuplicates++;

    const monthKey = r.statementMonth || 'unassigned';
    if (!monthBuckets.has(monthKey)) {
      monthBuckets.set(monthKey, {
        month: monthKey,
        totalCount: 0,
        passedCount: 0,
        failedCount: 0,
        creditCount: 0,
        debitCount: 0,
        creditsPaise: 0n,
        debitsPaise: 0n,
      });
    }
    const bucket = monthBuckets.get(monthKey);
    bucket.totalCount++;
    if (r.accuracyStatus === 'passed') bucket.passedCount++;
    else bucket.failedCount++;

    if (r.amountPaise !== null) {
      const paise = BigInt(r.amountPaise);
      if (r.direction === 'credit') {
        bucket.creditCount++;
        bucket.creditsPaise += paise;
      } else if (r.direction === 'debit') {
        bucket.debitCount++;
        bucket.debitsPaise += paise;
      }
    }
  }

  const monthSummaries = Array.from(monthBuckets.values())
    .sort((a, b) => a.month.localeCompare(b.month))
    .map((b) => ({
      month: b.month,
      totalCount: b.totalCount,
      passedCount: b.passedCount,
      failedCount: b.failedCount,
      creditCount: b.creditCount,
      debitCount: b.debitCount,
      totalCredits: paiseToDecimalString(b.creditsPaise),
      totalDebits: paiseToDecimalString(b.debitsPaise),
    }));

  const classificationContext = await getClassificationPreviewContext(
    pool,
    userId,
    stmtRes.rows[0],
    formattedRows
  );

  const ledgerPostingEnabled =
    String(process.env.ENABLE_STATEMENT_LEDGER_POSTING || '').toLowerCase() === 'true';

  const lastJobRes = stmtRes.rows[0].last_posted_import_job_id
    ? await pool.query(
        `SELECT id, status, rows_posted, rows_skipped_duplicate, rows_skipped_review, completed_at, undone_at
         FROM import_jobs
         WHERE id = $1 AND user_id = $2;`,
        [stmtRes.rows[0].last_posted_import_job_id, userId]
      )
    : { rows: [] };

  const lastPostingJob = lastJobRes.rows[0]
    ? {
        id: lastJobRes.rows[0].id,
        status: lastJobRes.rows[0].status,
        rowsPosted: Number(lastJobRes.rows[0].rows_posted || 0),
        rowsSkippedDuplicate: Number(lastJobRes.rows[0].rows_skipped_duplicate || 0),
        rowsSkippedReview: Number(lastJobRes.rows[0].rows_skipped_review || 0),
        completedAt: lastJobRes.rows[0].completed_at || null,
        undoneAt: lastJobRes.rows[0].undone_at || null,
      }
    : null;

  return {
    statement: stmt,
    counts,
    computedClosing: stmt.computedClosing,
    difference: stmt.difference,
    monthSummaries,
    rows: formattedRows,
    duplicateSummary: {
      exactStatementDuplicates,
      potentialManualDuplicates,
    },
    ledgerPosted:
      stmt.status === 'confirmed' ||
      stmt.status === 'posted' ||
      stmt.status === 'partially_confirmed',
    ledgerPostingEnabled,
    lastPostingJob,
    ...classificationContext,
  };
}

// ===========================================================================
// Built-In Deterministic Node.js Extraction (PDF, CSV, XLS, XLSX)
// Triggered when STS_AI_MICROSERVICE_URL is unreachable / timed out.
// ===========================================================================

const MONTH_MAP = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

function buildIsoDateIfValid(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function normalizeFallbackIsoDate(raw, context = {}) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const parsed = normalizeCalendarDateInput(s, context);
  return parsed.valid && !parsed.isDefault ? parsed.date : null;
}

function normalizeFallbackDirection(rawDir, rawAmountText = null) {
  if (rawDir !== null && rawDir !== undefined) {
    const d = String(rawDir).trim().toLowerCase();
    if (
      d === 'credit' ||
      d === 'cr' ||
      d === 'income' ||
      d === 'deposit' ||
      d === 'inflow' ||
      d === '+' ||
      d === 'c' ||
      d === 'fixed_income' ||
      d === 'additional_income'
    ) {
      return 'credit';
    }
    if (
      d === 'debit' ||
      d === 'dr' ||
      d === 'expense' ||
      d === 'withdrawal' ||
      d === 'outflow' ||
      d === '-' ||
      d === 'd' ||
      d === 'fixed_expense' ||
      d === 'additional_expense' ||
      d === 'bill'
    ) {
      return 'debit';
    }
  }
  if (rawAmountText !== null && rawAmountText !== undefined) {
    const amt = String(rawAmountText).trim();
    if (/\bcr\.?$/i.test(amt) || /^\+/.test(amt)) return 'credit';
    if (/\bdr\.?$/i.test(amt) || /^-/.test(amt) || /^\(.*\)$/.test(amt)) return 'debit';
  }
  return null;
}

function normalizeFallbackDecimalString(rawVal, { allowNegative = false } = {}) {
  if (rawVal === null || rawVal === undefined) return null;
  let s = String(rawVal).trim();
  if (!s) return null;

  let isNegative = false;
  if (/^\((.+)\)$/.test(s)) {
    isNegative = true;
    s = s.slice(1, -1).trim();
  }

  s = s
    .replace(/(?:₹|\$|€|£)/g, '')
    .replace(/\b(?:INR|RS\.?|CR\.?|DR\.?)\b/gi, '')
    .replace(/,/g, '')
    .replace(/\s+/g, '')
    .trim();

  if (s.startsWith('+')) {
    s = s.slice(1);
  } else if (s.startsWith('-')) {
    isNegative = true;
    s = s.slice(1);
  }

  if (!/^\d+(?:\.\d+)?$/.test(s)) {
    return null;
  }

  // Strip leading zeros on integer part while preserving exact fractional digits
  const [intPartRaw, fracPart] = s.split('.');
  const intPart = intPartRaw.replace(/^0+(?=\d)/, '') || '0';
  const canonical = fracPart !== undefined ? `${intPart}.${fracPart}` : intPart;

  if (isNegative && allowNegative) {
    return canonical === '0' || /^0\.0+$/.test(canonical) ? canonical : `-${canonical}`;
  }
  return canonical;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function extractXlsxZipEntries(buffer) {
  // Locate End of Central Directory (0x06054b50)
  let eocdOffset = -1;
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= minOffset; i--) {
    if (
      buffer[i] === 0x50 &&
      buffer[i + 1] === 0x4b &&
      buffer[i + 2] === 0x05 &&
      buffer[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new StatementExtractionServiceError('CORRUPT_EXCEL', 'Invalid XLSX archive.', 422);
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  const entries = new Map();
  let cursor = cdOffset;
  const MAX_ENTRY_BYTES = 25 * 1024 * 1024;

  for (let i = 0; i < totalEntries; i++) {
    if (
      cursor + 46 > buffer.length ||
      buffer[cursor] !== 0x50 ||
      buffer[cursor + 1] !== 0x4b ||
      buffer[cursor + 2] !== 0x01 ||
      buffer[cursor + 3] !== 0x02
    ) {
      break;
    }
    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    if (
      uncompressedSize <= MAX_ENTRY_BYTES &&
      (name === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/i.test(name))
    ) {
      const lhNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
      const lhExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
      const slice = buffer.subarray(dataStart, dataStart + compressedSize);
      const xmlBuf =
        compressionMethod === 0
          ? slice
          : zlib.inflateRawSync(slice, { maxOutputLength: MAX_ENTRY_BYTES });
      entries.set(name, xmlBuf.toString('utf8'));
    }
  }
  return entries;
}

function colRefToIndex(ref) {
  const letters = String(ref || '').replace(/[^A-Z]/gi, '').toUpperCase();
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx > 0 ? idx - 1 : -1;
}

function parseXlsxRecords(buffer) {
  const entries = extractXlsxZipEntries(buffer);
  const sharedStrings = [];
  const ssXml = entries.get('xl/sharedStrings.xml');
  if (ssXml) {
    const siMatches = ssXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gi);
    for (const si of siMatches) {
      const tMatches = si[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gi);
      let combined = '';
      for (const t of tMatches) combined += decodeHtmlEntities(t[1]);
      sharedStrings.push(combined.trim());
    }
  }

  const sheetNames = Array.from(entries.keys())
    .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const records = [];
  for (const sheetName of sheetNames) {
    const sheetXml = entries.get(sheetName) || '';
    const rowMatches = sheetXml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi);
    for (const rowMatch of rowMatches) {
      const rowCells = [];
      const cellMatches = rowMatch[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/gi);
      for (const cellMatch of cellMatches) {
        const attrs = cellMatch[1] || '';
        const body = cellMatch[2] || '';
        const refMatch = /\br=["']([A-Z]+\d+)["']/i.exec(attrs);
        const typeMatch = /\bt=["']([^"']+)["']/i.exec(attrs);
        const colIdx = refMatch ? colRefToIndex(refMatch[1]) : rowCells.length;
        const cellType = typeMatch ? typeMatch[1] : '';

        let val = '';
        if (cellType === 'inlineStr') {
          const tMatches = body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gi);
          for (const t of tMatches) val += decodeHtmlEntities(t[1]);
        } else {
          const vMatch = /<v[^>]*>([\s\S]*?)<\/v>/i.exec(body);
          if (vMatch) {
            const rawV = decodeHtmlEntities(vMatch[1]).trim();
            if (cellType === 's') {
              val = sharedStrings[Number(rawV)] ?? '';
            } else {
              val = rawV;
            }
          }
        }
        if (colIdx >= 0) {
          while (rowCells.length <= colIdx) rowCells.push('');
          rowCells[colIdx] = String(val || '').trim();
        }
      }
      if (rowCells.some((c) => c !== '')) {
        records.push(rowCells);
      }
    }
  }
  return records;
}

async function extractRawContentFromBuffer(fileBuffer, fileFormat, password = null) {
  const fmt = String(fileFormat || '').trim().toLowerCase();

  if (fmt === 'pdf') {
    const parser = new PDFParse({
      data: fileBuffer,
      ...(typeof password === 'string' && password.length > 0 ? { password } : {}),
    });
    let textResult;
    try {
      textResult = await parser.getText();
    } catch (err) {
      const isPwdErr =
        err instanceof PasswordException ||
        err?.name === 'PasswordException' ||
        /password|encrypted/i.test(String(err?.message || ''));
      if (isPwdErr) {
        return {
          shortCircuit: {
            success: true,
            data: {
              status: 'needs_password',
              error_code: password ? 'INVALID_PDF_PASSWORD' : 'PASSWORD_REQUIRED',
              message: password
                ? 'Incorrect PDF password. Please re-enter the password.'
                : 'PDF password is required for extraction.',
            },
          },
        };
      }
      throw new StatementExtractionServiceError(
        'PDF_PARSE_FAILED',
        `Unable to read PDF contents: ${err?.message || 'Unknown PDF error'}`,
        422
      );
    } finally {
      await parser.destroy().catch(() => {});
    }

    const rawPages = Array.isArray(textResult?.pages) && textResult.pages.length > 0
      ? textResult.pages.map((p, idx) => ({
          pageNumber: Number(p.num || idx + 1),
          text: String(p.text || '')
            .replace(/--\s*\d+\s+of\s+\d+\s*--/g, '')
            .trim(),
        }))
      : [
          {
            pageNumber: 1,
            text: String(textResult?.text || '')
              .replace(/--\s*\d+\s+of\s+\d+\s*--/g, '')
              .trim(),
          },
        ];

    const combinedAlphaNum = rawPages
      .map((p) => p.text)
      .join('\n')
      .replace(/[^A-Za-z0-9]/g, '');

    if (combinedAlphaNum.length < 15) {
      return {
        shortCircuit: {
          success: true,
          data: {
            status: 'ai_extraction_not_available',
            extraction_method: 'pdf_ocr',
          },
        },
      };
    }

    return {
      extractionMethod: 'pdf_text',
      pages: rawPages.filter((p) => p.text.length > 0),
      records: null,
      rawText: rawPages.map((p) => `[Page ${p.pageNumber}]\n${p.text}`).join('\n\n'),
    };
  }

  if (fmt === 'csv') {
    let text = new TextDecoder('utf-8').decode(fileBuffer);
    if (text.startsWith('\uFEFF')) text = text.slice(1);
    const records = parseCsvSync(text, {
      relax_column_count: true,
      skip_empty_lines: true,
      bom: true,
      trim: true,
    });
    return {
      extractionMethod: 'csv_parser',
      pages: null,
      records,
      rawText: text,
    };
  }

  if (fmt === 'xls') {
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(fileBuffer);
    } catch {
      text = fileBuffer.toString('latin1');
    }
    if (text.startsWith('\uFEFF')) text = text.slice(1);
    const trimmed = text.trim();

    if (/<table\b/i.test(trimmed) && /<tr\b/i.test(trimmed)) {
      const preambleText = decodeHtmlEntities(
        trimmed
          .replace(/<table[\s\S]*?<\/table>/gi, '\n')
          .replace(/<(?:br|p|div|li|h[1-6])[^>]*>/gi, '\n')
          .replace(/<[^>]+>/g, ' ')
      )
        .split('\n')
        .map((l) => l.replace(/\s+/g, ' ').trim())
        .filter(Boolean);

      const tableRows = [];
      for (const tr of trimmed.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
        const cells = [];
        for (const td of tr[1].matchAll(/<(?:td|th)\b[^>]*>([\s\S]*?)<\/(?:td|th)>/gi)) {
          cells.push(decodeHtmlEntities(td[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim());
        }
        if (cells.some((c) => c !== '')) tableRows.push(cells);
      }

      const records = [
        ...preambleText.map((line) => [line]),
        ...tableRows,
      ];
      return {
        extractionMethod: 'xls_html',
        pages: null,
        records,
        rawText: records.map((r) => r.join(' | ')).join('\n'),
      };
    }

    if (trimmed.includes('\t') && !trimmed.includes('\u0000')) {
      const records = parseCsvSync(trimmed, {
        delimiter: '\t',
        relax_column_count: true,
        skip_empty_lines: true,
        trim: true,
      });
      return {
        extractionMethod: 'xls_tsv',
        pages: null,
        records,
        rawText: trimmed,
      };
    }

    throw new StatementExtractionServiceError(
      'UNSUPPORTED_XLS_BINARY_FALLBACK',
      'Legacy binary .xls parsing requires the local Python microservice; please upload PDF, CSV, or XLSX.',
      422
    );
  }

  if (fmt === 'xlsx') {
    const records = parseXlsxRecords(fileBuffer);
    return {
      extractionMethod: 'excel_parser',
      pages: null,
      records,
      rawText: records.map((r) => r.join(' | ')).join('\n'),
    };
  }

  throw new StatementExtractionServiceError(
    'UNSUPPORTED_FILE_TYPE',
    `Unsupported statement format "${fmt}" for extraction.`,
    400
  );
}

const PDF_LINE_DATE_PREFIX_REGEX =
  /^(?:\d{1,4}\s+)?((?:\d{4}[-/]\d{1,2}[-/]\d{1,2})|(?:\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4})|(?:\d{1,2}[\s-]+[A-Za-z]{3,9}[\s,-]+\d{2,4})|(?:\d{1,2}[\s-]+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*)|(?:\d{1,2}[-/]\d{1,2}))(?:\s+(.*))?$/i;

const PDF_LEADING_SECOND_DATE_REGEX =
  /^((?:\d{4}[-/]\d{1,2}[-/]\d{1,2})|(?:\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4})|(?:\d{1,2}[\s-]+[A-Za-z]{3,9}[\s,-]+\d{2,4})|(?:\d{1,2}[\s-]+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*)|(?:\d{1,2}[-/]\d{1,2}))(?:\s+(.*))?$/i;

const PDF_MONEY_TOKEN_REGEX =
  /(?:^|[\s|])((?:[+-]?\s*(?:₹|INR|RS\.?)?\s*(?:\d{1,3}(?:,\d{2,3})+|\d+)\.\d{1,3}(?:\s*(?:CR|DR)\.?)?|\(\s*(?:₹|INR|RS\.?)?\s*[\d,]+\.\d{1,3}\s*\)|[+-]?\s*(?:₹|INR|RS\.?)\s*[\d,]+(?:\.\d{1,3})?(?:\s*(?:CR|DR)\.?)?|(?:₹|INR|RS\.?)?\s*(?:\d{1,3}(?:,\d{2,3})+|\d+)(?:\.\d{1,3})?\s*(?:CR|DR)\.?))(?=$|[\s|])/gi;

const PDF_BOILERPLATE_LINE_REGEX =
  /^(?:page\s+\d+(?:\s*(?:of|\/)\s*\d+)?|this\s+is\s+a\s+computer\s+generated|generated\s+(?:on|at)\b|printed\s+(?:on|at)\b|statement\s+(?:of\s+account|period|summary)|account\s+(?:no|number|name|holder|type|status)|ifsc\s*:|micr\s*:|branch\s*:|customer\s+(?:id|name)|cif\s*(?:no|id)?\s*:|nominee\b|\*{3,}|-{4,}|={4,})/i;

function scanStatementMetaFromText(spaceLine, commaLine, meta) {
  const periodM =
    /(?:statement\s*period|period|from)\s*[:\-]?\s*(\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{1,2}[\s-]+[A-Za-z]{3,9}[\s,-]+\d{2,4}|\d{4}[-/]\d{1,2}[-/]\d{1,2})\s*(?:to|-)\s*(\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{1,2}[\s-]+[A-Za-z]{3,9}[\s,-]+\d{2,4}|\d{4}[-/]\d{1,2}[-/]\d{1,2})/i.exec(
      spaceLine
    );
  if (periodM) {
    const ps = normalizeFallbackIsoDate(periodM[1]);
    const pe = normalizeFallbackIsoDate(periodM[2]);
    if (ps && (!meta.period_start || ps < meta.period_start)) meta.period_start = ps;
    if (pe && (!meta.period_end || pe > meta.period_end)) meta.period_end = pe;
  }

  const openM =
    /(?:opening\s*balance|opening\s*bal\.?|brought\s*forward|b\/f)\s*[:\-]?\s*,?\s*(?:INR|RS\.?|₹)?\s*([+-]?\s*[\d,]+(?:\.\d+)?(?:\s*(?:CR|DR)\.?)?)/i.exec(
      commaLine
    );
  if (openM) {
    const val = normalizeFallbackDecimalString(openM[1], { allowNegative: true });
    if (val !== null) {
      meta.opening_balance = val;
      meta.opening_source = 'printed';
    }
  }

  const closeM =
    /(?:closing\s*balance|closing\s*bal\.?|carried\s*forward|c\/f)\s*[:\-]?\s*,?\s*(?:INR|RS\.?|₹)?\s*([+-]?\s*[\d,]+(?:\.\d+)?(?:\s*(?:CR|DR)\.?)?)/i.exec(
      commaLine
    );
  if (closeM) {
    const val = normalizeFallbackDecimalString(closeM[1], { allowNegative: true });
    if (val !== null) {
      meta.closing_balance = val;
      meta.closing_source = 'printed';
    }
  }

  const clearM =
    /clear\s*balance\s*[:\-]?\s*,?\s*(?:INR|RS\.?|₹)?\s*([+-]?\s*[\d,]+(?:\.\d+)?(?:\s*(?:CR|DR)\.?)?)/i.exec(
      commaLine
    );
  if (clearM) {
    const val = normalizeFallbackDecimalString(clearM[1], { allowNegative: true });
    if (val !== null) {
      meta.clear_balance = val;
      if (meta.closing_source !== 'printed') {
        meta.closing_source = 'printed';
      }
    }
  }
}

function isPdfTableHeaderLine(line) {
  const lower = String(line || '').toLowerCase();
  const hasDateCol = /\b(txn\s*date|transaction\s*date|value\s*date|post(?:ing)?\s*date|date)\b/.test(
    lower
  );
  const hasDescCol = /\b(particulars|narration|description|details|remarks|transaction\s*details)\b/.test(
    lower
  );
  const hasMoneyCol = /\b(withdrawal|debit|deposit|credit|balance|amount|dr\/cr|chq)\b/.test(lower);
  return hasDateCol && (hasDescCol || hasMoneyCol);
}

function detectPdfColumnOrder(line) {
  const lower = String(line || '').toLowerCase();
  const debitMatch = /\b(withdrawal|withdrawals|debit|dr\s*amt|paid\s*out)\b/.exec(lower);
  const creditMatch = /\b(deposit|deposits|credit|cr\s*amt|paid\s*in)\b/.exec(lower);
  if (debitMatch && creditMatch) {
    return creditMatch.index < debitMatch.index ? 'deposit_first' : 'debit_first';
  }
  return null;
}

function inferDirectionFromNarration(narration) {
  const text = String(narration || '');
  if (!text) return null;
  if (
    /\b(?:UPI\/CR|IMPS\/CR|NEFT\/CR|RTGS\/CR|BY\s+TRANSFER|BY\s+CLG|BY\s+CASH|BY\s+CLEARING|DEPOSIT|SALARY|REFUND|CASHBACK|INTEREST\s+(?:CR|CREDIT|PAID)|REVERSAL|CR\s+TRANSFER|CREDIT)\b/i.test(
      text
    ) ||
    /(?:^|[\s/-])CR(?:$|[\s/-])/i.test(text)
  ) {
    return 'credit';
  }
  if (
    /\b(?:UPI\/DR|IMPS\/DR|NEFT\/DR|RTGS\/DR|TO\s+TRANSFER|TO\s+CLG|TO\s+CLEARING|WITHDRAWAL|ATM|ATW|NWD|POS\s|ECOM|EMI|CHARGES|FEE|PENALTY|DR\s+TRANSFER|DEBIT|PAID\s+TO)\b/i.test(
      text
    ) ||
    /(?:^|[\s/-])DR(?:$|[\s/-])/i.test(text)
  ) {
    return 'debit';
  }
  return null;
}

function extractMoneyTokensFromBlockText(blockText) {
  const text = String(blockText || '');
  const tokens = [];
  const regex = new RegExp(PDF_MONEY_TOKEN_REGEX.source, 'gi');
  let m;
  while ((m = regex.exec(text)) !== null) {
    const fullMatch = m[0];
    const token = m[1].trim();
    const leadingLen = fullMatch.length - m[0].trimStart().length;
    const start = m.index + leadingLen;
    const end = m.index + fullMatch.length;
    const normalized = normalizeFallbackDecimalString(token, { allowNegative: true });
    if (normalized !== null) {
      tokens.push({
        raw: token,
        normalized,
        isZero: /^[-+]?0+(?:\.0+)?$/.test(normalized),
        directionHint: normalizeFallbackDirection(null, token),
        start,
        end,
      });
    }
  }
  return tokens;
}

function parsePdfTransactionBlock(block, columnOrder = 'debit_first') {
  const joinedLines = block.lines
    .map((l) => String(l || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  let body = joinedLines.join(' ').trim();

  // Strip optional Value Date immediately following Transaction Date
  const secondDateMatch = PDF_LEADING_SECOND_DATE_REGEX.exec(body);
  if (secondDateMatch && normalizeFallbackIsoDate(secondDateMatch[1])) {
    body = String(secondDateMatch[2] || '').trim();
  }

  const tokens = extractMoneyTokensFromBlockText(body);
  let amountToken = null;
  let balanceToken = null;
  let explicitDirection = null;
  let narrationEndIdx = body.length;

  const isOnlySeparator = (slice) => /^[\s|/\-–—]*(?:CR|DR)?\.?[\s|/\-–—]*$/i.test(slice);

  if (tokens.length >= 3) {
    const a = tokens[tokens.length - 3];
    const b = tokens[tokens.length - 2];
    const c = tokens[tokens.length - 1];
    const oneZeroOneNonZero = (a.isZero && !b.isZero) || (!a.isZero && b.isZero);
    if (
      oneZeroOneNonZero &&
      isOnlySeparator(body.slice(a.end, b.start)) &&
      isOnlySeparator(body.slice(b.end, c.start))
    ) {
      const debitTok = columnOrder === 'deposit_first' ? b : a;
      const creditTok = columnOrder === 'deposit_first' ? a : b;
      if (!debitTok.isZero && creditTok.isZero) {
        amountToken = debitTok;
        explicitDirection = 'debit';
      } else {
        amountToken = creditTok;
        explicitDirection = 'credit';
      }
      balanceToken = c;
      narrationEndIdx = a.start;
    }
  }

  if (!amountToken && tokens.length >= 2) {
    const amtTok = tokens[tokens.length - 2];
    const balTok = tokens[tokens.length - 1];
    amountToken = amtTok;
    balanceToken = balTok;
    explicitDirection = amtTok.directionHint || null;
    narrationEndIdx = amtTok.start;
  } else if (!amountToken && tokens.length === 1) {
    amountToken = tokens[0];
    explicitDirection = tokens[0].directionHint || null;
    narrationEndIdx = tokens[0].start;
  }

  let narration = body.slice(0, narrationEndIdx).replace(/[\s|]+$/g, '').trim();
  // Also strip trailing standalone DR/CR or value date right before amount columns
  let trailingMarker = null;
  const tailMarkerM = /^(.*?)(?:\s+(CR|DR)\.?)$/i.exec(narration);
  if (tailMarkerM && !/[\/-]$/.test(tailMarkerM[1])) {
    narration = tailMarkerM[1].trim();
    trailingMarker = normalizeFallbackDirection(tailMarkerM[2]);
  }
  const trailingTailText = body.slice(narrationEndIdx);
  if (!explicitDirection && !trailingMarker) {
    const postBalMarker = /\b(CR|DR)\.?\s*$/i.exec(trailingTailText);
    if (postBalMarker && balanceToken && tokens.length >= 2 && !balanceToken.directionHint) {
      // Standalone DR/CR at very end of row when no Dr/Cr on amount
      trailingMarker = normalizeFallbackDirection(postBalMarker[1]);
    }
  }

  // Strip trailing inline value date or chq placeholder "-" from narration tail
  narration = narration
    .replace(/\s+(?:\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{1,2}[\s-]+[A-Za-z]{3,9}[\s,-]+\d{2,4})$/, '')
    .replace(/\s+[-–—|]+$/, '')
    .trim();

  if (!narration) {
    narration = 'Bank Transaction';
  }

  const direction =
    explicitDirection || trailingMarker || inferDirectionFromNarration(narration) || null;

  const channel = detectChannel(narration);
  const normalizedCp = extractAndNormalizeCounterparty(narration, {
    channel,
    bankReference: null,
  });

  const amountVal = amountToken
    ? normalizeFallbackDecimalString(amountToken.normalized)
    : null;
  const balanceVal = balanceToken
    ? normalizeFallbackDecimalString(balanceToken.normalized, { allowNegative: true })
    : null;

  return {
    page_number: block.pageNumber,
    date: block.txnDate,
    txn_time: block.txnTime || extractNormalizedTime(body) || null,
    raw_date_text: block.rawDateText,
    description: narration,
    clean_merchant: normalizedCp.normalizedCounterparty || narration,
    bank_reference: normalizedCp.bankReference || null,
    flow_type: direction,
    amount: amountVal,
    raw_amount_text: amountToken ? amountToken.raw : null,
    balance: balanceVal,
    raw_balance_text: balanceToken ? balanceToken.raw : null,
    _explicitDirection: Boolean(explicitDirection || trailingMarker),
  };
}

function parsePdfPagesDeterministically(rawContent) {
  const pages = Array.isArray(rawContent.pages) ? rawContent.pages : [];
  const meta = {
    period_start: null,
    period_end: null,
    opening_balance: null,
    closing_balance: null,
    clear_balance: null,
    opening_source: 'none',
    closing_source: 'none',
  };

  let columnOrder = 'debit_first';
  const blocks = [];
  let currentBlock = null;

  for (const page of pages) {
    const pageNumber = Number(page.pageNumber || 1);
    const lines = String(page.text || '').split(/\r?\n/);

    for (const rawLine of lines) {
      const line = String(rawLine || '').replace(/\s+/g, ' ').trim();
      if (!line) continue;

      scanStatementMetaFromText(line, line, meta);

      if (isPdfTableHeaderLine(line)) {
        const detectedOrder = detectPdfColumnOrder(line);
        if (detectedOrder) columnOrder = detectedOrder;
        currentBlock = null;
        continue;
      }

      if (
        PDF_BOILERPLATE_LINE_REGEX.test(line) ||
        /^(?:opening|closing|clear)\s*bal(?:ance)?\b/i.test(line) ||
        /^(?:total|grand\s+total|summary)\b/i.test(line)
      ) {
        currentBlock = null;
        continue;
      }

      const dateMatch = PDF_LINE_DATE_PREFIX_REGEX.exec(line);
      if (dateMatch) {
        const iso = normalizeFallbackIsoDate(dateMatch[1], {
          periodStart: meta.period_start,
          periodEnd: meta.period_end,
        });
        if (iso) {
          currentBlock = {
            pageNumber,
            rawDateText: dateMatch[1].trim(),
            txnDate: iso,
            txnTime: extractNormalizedTime(line),
            lines: [String(dateMatch[2] || '').trim()],
          };
          blocks.push(currentBlock);
          continue;
        }
      }

      if (currentBlock) {
        currentBlock.lines.push(line);
        if (!currentBlock.txnTime) {
          currentBlock.txnTime = extractNormalizedTime(line);
        }
      }
    }
  }

  const rawRows = blocks
    .map((b) => parsePdfTransactionBlock(b, columnOrder))
    .filter((r) => r.amount !== null || r.balance !== null);

  if (rawRows.length === 0) {
    throw new StatementExtractionServiceError(
      'UNPARSEABLE_STATEMENT_FORMAT',
      'No transaction rows could be parsed deterministically from this PDF statement.',
      422
    );
  }

  return finalizeFallbackExtractionPayload({
    extractionMethod: rawContent.extractionMethod || 'pdf_text',
    detectedOrder: 'unknown',
    metadata: meta,
    rawRows,
  });
}

function parseTabularRecordsDeterministically(rawContent) {
  const records = Array.isArray(rawContent.records) ? rawContent.records : [];
  if (records.length === 0) {
    throw new StatementExtractionServiceError(
      'UNPARSEABLE_STATEMENT_FORMAT',
      'No tabular rows were found in the uploaded statement file.',
      422
    );
  }

  let headerIdx = -1;
  let colMap = {};
  const meta = {
    period_start: null,
    period_end: null,
    opening_balance: null,
    closing_balance: null,
    clear_balance: null,
    opening_source: 'none',
    closing_source: 'none',
  };

  const scanMetaLine = (rowCells) => {
    const spaceLine = Array.isArray(rowCells)
      ? rowCells.filter(Boolean).join(' ')
      : String(rowCells || '');
    const commaLine = Array.isArray(rowCells)
      ? rowCells.filter(Boolean).join(',')
      : String(rowCells || '');
    scanStatementMetaFromText(spaceLine, commaLine, meta);
  };

  const detectHeaderMap = (cells) => {
    const map = {};
    cells.forEach((c, idx) => {
      const h = String(c || '').trim().toLowerCase();
      if (!h) return;
      if (
        map.date === undefined &&
        /\b(txn\s*date|transaction\s*date|value\s*date|post(?:ing)?\s*date|date)\b/.test(h)
      ) {
        map.date = idx;
      } else if (
        map.desc === undefined &&
        /\b(particulars|narration|description|details|remarks|transaction\s*details)\b/.test(h)
      ) {
        map.desc = idx;
      } else if (map.ref === undefined && /\b(ref|utr|cheque|chq|reference|rrn)\b/.test(h)) {
        map.ref = idx;
      } else if (
        map.debit === undefined &&
        /\b(debit|debit\s*amt|debit\s*amount|withdrawal|withdrawal\s*amt|dr\s*amt|paid\s*out|dr)\b/.test(
          h
        )
      ) {
        map.debit = idx;
      } else if (
        map.credit === undefined &&
        /\b(credit|credit\s*amt|credit\s*amount|deposit|deposit\s*amt|cr\s*amt|paid\s*in|cr)\b/.test(
          h
        )
      ) {
        map.credit = idx;
      } else if (map.drcr === undefined && /\b(dr\/cr|cr\/dr|type|flow)\b/.test(h)) {
        map.drcr = idx;
      } else if (map.amount === undefined && /\b(amount|txn\s*amount|transaction\s*amount)\b/.test(h)) {
        map.amount = idx;
      } else if (
        map.balance === undefined &&
        /\b(closing\s*bal|closing\s*balance|available\s*balance|balance|running\s*bal)\b/.test(h)
      ) {
        map.balance = idx;
      }
    });
    if (
      map.date !== undefined &&
      (map.debit !== undefined || map.credit !== undefined || map.amount !== undefined)
    ) {
      return map;
    }
    return null;
  };

  for (let i = 0; i < records.length; i++) {
    const row = records[i];
    scanMetaLine(row);
    if (headerIdx === -1) {
      const detected = detectHeaderMap(row);
      if (detected) {
        headerIdx = i;
        colMap = detected;
      }
    }
  }

  if (headerIdx === -1) {
    throw new StatementExtractionServiceError(
      'UNPARSEABLE_STATEMENT_FORMAT',
      'Unable to detect Date / Amount columns in this statement table.',
      422
    );
  }

  const rawRows = [];
  for (let i = headerIdx + 1; i < records.length; i++) {
    const row = records[i];
    const joined = row.filter(Boolean).join(' ').trim();
    if (!joined) continue;

    // Skip repeated header lines
    if (detectHeaderMap(row)) continue;

    // Footer metadata lines
    if (/^(opening|closing|clear)\s*balance\b/i.test(joined) || /^period\s*:/i.test(joined)) {
      scanMetaLine(row);
      continue;
    }

    const rawDate = colMap.date !== undefined ? String(row[colMap.date] || '').trim() : '';
    const descCell = colMap.desc !== undefined ? String(row[colMap.desc] || '').trim() : '';
    const refCell = colMap.ref !== undefined ? String(row[colMap.ref] || '').trim() : '';
    const debitRaw = colMap.debit !== undefined ? String(row[colMap.debit] || '').trim() : '';
    const creditRaw = colMap.credit !== undefined ? String(row[colMap.credit] || '').trim() : '';
    const amtRaw = colMap.amount !== undefined ? String(row[colMap.amount] || '').trim() : '';
    const drcrRaw = colMap.drcr !== undefined ? String(row[colMap.drcr] || '').trim() : '';
    const balRaw = colMap.balance !== undefined ? String(row[colMap.balance] || '').trim() : '';

    // Continuation line without date or amounts
    if (!rawDate && !debitRaw && !creditRaw && !amtRaw && descCell && rawRows.length > 0) {
      const mergedDesc = `${rawRows[rawRows.length - 1].description} ${descCell}`.trim();
      const norm = extractAndNormalizeCounterparty(mergedDesc, {
        channel: detectChannel(mergedDesc),
        bankReference: rawRows[rawRows.length - 1].bank_reference || null,
      });
      rawRows[rawRows.length - 1].description = mergedDesc;
      rawRows[rawRows.length - 1].clean_merchant = norm.normalizedCounterparty || mergedDesc;
      if (!rawRows[rawRows.length - 1].bank_reference && norm.bankReference) {
        rawRows[rawRows.length - 1].bank_reference = norm.bankReference;
      }
      continue;
    }

    let direction = null;
    let rawAmountText = null;
    const debNum = normalizeFallbackDecimalString(debitRaw);
    const credNum = normalizeFallbackDecimalString(creditRaw);
    const debNonZero = debNum !== null && !/^0+(?:\.0+)?$/.test(debNum);
    const credNonZero = credNum !== null && !/^0+(?:\.0+)?$/.test(credNum);

    if (debNonZero && !credNonZero) {
      direction = 'debit';
      rawAmountText = debitRaw;
    } else if (credNonZero && !debNonZero) {
      direction = 'credit';
      rawAmountText = creditRaw;
    } else if (amtRaw) {
      rawAmountText = amtRaw;
      direction = normalizeFallbackDirection(drcrRaw, amtRaw) || inferDirectionFromNarration(descCell);
    }

    const cleanDesc = descCell || 'Transaction';
    const normCp = extractAndNormalizeCounterparty(cleanDesc, {
      channel: detectChannel(cleanDesc),
      bankReference: refCell || null,
    });

    rawRows.push({
      page_number: 1,
      date:
        normalizeFallbackIsoDate(rawDate, {
          periodStart: meta.period_start,
          periodEnd: meta.period_end,
        }) || rawDate,
      txn_time: extractNormalizedTime(rawDate) || extractNormalizedTime(cleanDesc) || null,
      raw_date_text: rawDate || null,
      description: cleanDesc,
      clean_merchant: normCp.normalizedCounterparty || cleanDesc,
      bank_reference: refCell || normCp.bankReference || null,
      flow_type: direction,
      amount: normalizeFallbackDecimalString(rawAmountText),
      raw_amount_text: rawAmountText || null,
      balance: normalizeFallbackDecimalString(balRaw, { allowNegative: true }),
      raw_balance_text: balRaw || null,
    });
  }

  return finalizeFallbackExtractionPayload({
    extractionMethod: rawContent.extractionMethod,
    detectedOrder: 'unknown',
    metadata: meta,
    rawRows,
  });
}

function finalizeFallbackExtractionPayload({
  extractionMethod,
  detectedOrder = 'unknown',
  metadata = {},
  rawRows = [],
}) {
  const dateContext = {
    periodStart: metadata.period_start || null,
    periodEnd: metadata.period_end || null,
  };
  const normalizedRows = (Array.isArray(rawRows) ? rawRows : []).map((r, idx) => {
    const rawDateText = r.raw_date_text || r.date || r.txn_date || null;
    const txnDate =
      normalizeFallbackIsoDate(r.txn_date, dateContext) ||
      normalizeFallbackIsoDate(r.date, dateContext) ||
      normalizeFallbackIsoDate(rawDateText, dateContext);

    const rawAmountText =
      r.raw_amount_text !== undefined && r.raw_amount_text !== null
        ? String(r.raw_amount_text).trim()
        : r.amount_str !== undefined && r.amount_str !== null
        ? String(r.amount_str).trim()
        : r.amount !== undefined && r.amount !== null
        ? String(r.amount).trim()
        : null;

    const direction = normalizeFallbackDirection(
      r.direction ?? r.flow_type ?? r.type,
      rawAmountText
    );

    const amountStr =
      normalizeFallbackDecimalString(r.amount_str ?? r.amount ?? rawAmountText) || null;

    const rawBalanceText =
      r.raw_balance_text !== undefined && r.raw_balance_text !== null
        ? String(r.raw_balance_text).trim()
        : r.balance_after_str !== undefined && r.balance_after_str !== null
        ? String(r.balance_after_str).trim()
        : r.balance !== undefined && r.balance !== null
        ? String(r.balance).trim()
        : null;

    const balanceAfterStr =
      normalizeFallbackDecimalString(r.balance_after_str ?? r.balance ?? rawBalanceText, {
        allowNegative: true,
      }) || null;

    const rawDescription = String(
      r.raw_description || r.description || r.narration || r.particulars || 'Unknown Transaction'
    ).trim();
    const cleanMerchant = String(
      r.clean_merchant || r.merchant || rawDescription
    )
      .trim()
      .slice(0, 255);
    const txnTime =
      r.txn_time ||
      extractNormalizedTime(rawDateText) ||
      extractNormalizedTime(rawDescription) ||
      null;

    return {
      row_index: idx,
      page_number: Number.isInteger(r.page_number) && r.page_number >= 1 ? r.page_number : 1,
      txn_date: txnDate,
      txn_time: txnTime ? String(txnTime).slice(0, 16) : null,
      raw_date_text: rawDateText ? String(rawDateText).slice(0, 64) : null,
      direction,
      amount_str: amountStr,
      raw_amount_text: rawAmountText ? String(rawAmountText).slice(0, 64) : null,
      balance_after_str: balanceAfterStr,
      raw_balance_text: rawBalanceText ? String(rawBalanceText).slice(0, 64) : null,
      raw_description: rawDescription,
      clean_merchant: cleanMerchant,
      bank_reference: r.bank_reference ? String(r.bank_reference).trim().slice(0, 120) : null,
      extraction_confidence: '0.900',
      parse_errors: Array.isArray(r.parse_errors) ? [...r.parse_errors] : [],
      _explicitDirection: Boolean(r._explicitDirection),
    };
  });

  // Determine chronological order and normalize to oldest_first for running-balance gate
  let ascCount = 0;
  let descCount = 0;
  let prevDate = null;
  for (const r of normalizedRows) {
    if (!r.txn_date) continue;
    if (prevDate) {
      if (r.txn_date > prevDate) ascCount++;
      else if (r.txn_date < prevDate) descCount++;
    }
    prevDate = r.txn_date;
  }

  let effectiveOrder = detectedOrder;
  if (descCount > 0 && ascCount === 0) {
    effectiveOrder = 'newest_first';
  } else if (ascCount > 0 && descCount === 0) {
    effectiveOrder = 'oldest_first';
  }

  const orderedRows =
    effectiveOrder === 'newest_first' ? [...normalizedRows].reverse() : normalizedRows;
  orderedRows.forEach((r, idx) => {
    r.row_index = idx;
  });

  const finalMeta = { ...metadata };

  // Infer/verify direction via exact running-balance delta in chronological order
  let prevBalPaise = null;
  if (finalMeta.opening_balance !== null && finalMeta.opening_balance !== undefined) {
    const parsedOpen = parseDecimalToPaise(finalMeta.opening_balance);
    if (parsedOpen.valid) {
      prevBalPaise = parsedOpen.paise;
    }
  }

  for (const row of orderedRows) {
    const currBal = parseDecimalToPaise(row.balance_after_str);
    const currAmt = parseDecimalToPaise(row.amount_str);
    if (prevBalPaise !== null && currBal.valid && currAmt.valid && currAmt.paise > 0n) {
      if (prevBalPaise + currAmt.paise === currBal.paise) {
        row.direction = 'credit';
      } else if (prevBalPaise - currAmt.paise === currBal.paise) {
        row.direction = 'debit';
      }
    }
    if (currBal.valid) {
      prevBalPaise = currBal.paise;
    }
    delete row._explicitDirection;
  }

  // Derive opening_balance ONLY if not printed and row 0 has valid balance + amount + direction
  if (
    (finalMeta.opening_balance === null || finalMeta.opening_balance === undefined) &&
    orderedRows.length > 0
  ) {
    const first = orderedRows[0];
    const parsedBal = parseDecimalToPaise(first.balance_after_str);
    const parsedAmt = parseDecimalToPaise(first.amount_str);
    if (parsedBal.valid && parsedAmt.valid && parsedAmt.paise > 0n && first.direction) {
      const derivedOpenPaise =
        first.direction === 'credit'
          ? parsedBal.paise - parsedAmt.paise
          : parsedBal.paise + parsedAmt.paise;
      finalMeta.opening_balance = paiseToDecimalString(derivedOpenPaise);
      finalMeta.opening_source = 'derived';
    }
  }

  // Derive closing_balance ONLY if neither closing_balance nor clear_balance was printed
  if (
    (finalMeta.closing_balance === null || finalMeta.closing_balance === undefined) &&
    (finalMeta.clear_balance === null || finalMeta.clear_balance === undefined) &&
    orderedRows.length > 0
  ) {
    const last = orderedRows[orderedRows.length - 1];
    const parsedLastBal = parseDecimalToPaise(last.balance_after_str);
    if (parsedLastBal.valid) {
      finalMeta.closing_balance = paiseToDecimalString(parsedLastBal.paise);
      finalMeta.closing_source = 'derived';
    }
  }

  return {
    success: true,
    data: {
      status: 'ok',
      extraction_method: extractionMethod,
      detected_order: effectiveOrder,
      metadata: finalMeta,
      rows: orderedRows,
      header_signature_hash: null,
      detected_column_mapping: null,
    },
  };
}

async function extractStatementViaNodeFallback({
  fileBuffer,
  fileFormat,
  password = null,
}) {
  const rawContent = await extractRawContentFromBuffer(fileBuffer, fileFormat, password);
  if (rawContent.shortCircuit) {
    return rawContent.shortCircuit;
  }

  if (Array.isArray(rawContent.records)) {
    return parseTabularRecordsDeterministically(rawContent);
  }

  if (Array.isArray(rawContent.pages)) {
    return parsePdfPagesDeterministically(rawContent);
  }

  throw new StatementExtractionServiceError(
    'UNSUPPORTED_FILE_TYPE',
    `Unsupported statement format "${fileFormat}" for deterministic Node.js extraction.`,
    400
  );
}

module.exports = {
  StatementExtractionServiceError,
  extractStatementForUser,
  getStatementPreviewForUser,
  recalculateImportJobForExtraction,
  extractStatementViaNodeFallback,
};
