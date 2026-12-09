const crypto = require('crypto');
const pool = require('../db');
const {
  StatementStorageError,
  readAndDecryptBuffer,
  purgeExpiredStatementFiles,
} = require('./statementStorage.service');
const {
  AiMicroserviceError,
  extractStatementViaService,
} = require('./aiMicroserviceClient.service');
const {
  evaluateStatementAccuracy,
  parseDecimalToPaise,
  paiseToDecimalString,
} = require('./statementAccuracyGate.service');
const {
  setInMemoryPdfPassword,
  getInMemoryPdfPassword,
  clearInMemoryPdfPassword,
} = require('./statementPasswordCache.service');
const { getClassificationPreviewContext } = require('./statementClassification.service');
const { computeStatementWitnessKeys } = require('../utils/statementWitness');
const { detectChannel, extractAndNormalizeCounterparty } = require('./descriptionNormalizer.service');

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
  if (!val) return null;
  if (typeof val === 'string') {
    const trimmed = val.trim().slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : null;
  }
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    const y = val.getFullYear();
    const m = String(val.getMonth() + 1).padStart(2, '0');
    const d = String(val.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return null;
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

function formatPreviewStatement(row) {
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
    openingBalance: row.opening_balance !== null && row.opening_balance !== undefined ? String(row.opening_balance) : null,
    closingBalance: row.closing_balance !== null && row.closing_balance !== undefined ? String(row.closing_balance) : null,
    openingSource: row.reconciliation_details?.openingSource || null,
    closingSource: row.reconciliation_details?.closingSource || null,
    tailIndependentlyVerified:
      row.reconciliation_details?.tailIndependentlyVerified ?? null,
    tailVerificationNote: row.reconciliation_details?.tailVerificationNote || null,
    openingVerificationNote: row.reconciliation_details?.openingVerificationNote || null,
    totalCredits: row.total_credits !== null && row.total_credits !== undefined ? String(row.total_credits) : '0.00',
    totalDebits: row.total_debits !== null && row.total_debits !== undefined ? String(row.total_debits) : '0.00',
    reconciliationStatus: row.reconciliation_status || 'unverified',
    reconciliationDelta:
      row.reconciliation_delta !== null && row.reconciliation_delta !== undefined
        ? String(row.reconciliation_delta)
        : null,
    reconciliationDetails: row.reconciliation_details || null,
    status: row.status,
    errorCode: row.error_code || null,
    errorMessage: row.error_message || null,
    rowCountExtracted: Number(row.row_count_extracted || 0),
    rowCountFailed: Number(row.row_count_failed || 0),
    rowCountConfirmed: Number(row.row_count_confirmed || 0),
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

  return {
    id: row.id,
    rowIndex: Number(row.row_index),
    pageNumber: Number(row.page_number || 1),
    txnDate: formatPgDate(row.txn_date),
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
    accuracyErrors: Array.isArray(row.accuracy_errors) ? row.accuracy_errors : [],
    extractionConfidence:
      row.extraction_confidence !== null && row.extraction_confidence !== undefined
        ? String(row.extraction_confidence)
        : null,
    duplicateStatus: row.duplicate_status || 'unique',
    duplicateOfSegregationId: row.duplicate_of_segregation_id || null,
    witnessKey: row.witness_key || null,
    isIncluded: Boolean(row.is_included),
    isUserEdited: Boolean(row.is_user_edited),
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

  // 2. Layer 3: Potential matches against manual segregation entries (FLAG ONLY, keep is_included = TRUE)
  const validDates = evaluatedRows.map((r) => r.txnDate).filter(Boolean).sort();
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
    fileBuffer = readAndDecryptBuffer({
      userId,
      storageRelPath: stmt.storage_rel_path,
      encryptionIvHex: stmt.encryption_iv,
      encryptionTagHex: stmt.encryption_tag,
    });
  } catch (err) {
    if (err instanceof StatementStorageError) {
      throw new StatementExtractionServiceError(err.code, err.message, err.status || 410);
    }
    throw err;
  }

  // Delegate parsing strictly to local Python extraction microservice over loopback HMAC
  const pyResp = await extractStatementViaService({
    fileBuffer,
    fileFormat: stmt.file_format,
    password: effectivePassword,
  });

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

      await client.query(
        `INSERT INTO extracted_rows (
           statement_file_id, user_id, bank_account_id, row_index, page_number,
           txn_date, raw_date_text, direction,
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
           $6, $7, $8,
           $9, $10, $11,
           $12, $13, $14,
           $15, $16, $17,
           NULL, NULL, NULL, NULL,
           NULL, NULL,
           $18, $19, $20, $21::jsonb,
           $22, $23, $24, $25,
           $26
         );`,
        [
          validId,
          userId,
          stmt.bank_account_id || null,
          r.rowIndex,
          r.pageNumber,
          r.txnDate,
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

  const stmt = formatPreviewStatement(stmtRes.rows[0]);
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
    monthSummaries,
    rows: formattedRows,
    duplicateSummary: {
      exactStatementDuplicates,
      potentialManualDuplicates,
    },
    ledgerPosted: stmt.status === 'confirmed' || stmt.status === 'partially_confirmed',
    ledgerPostingEnabled,
    lastPostingJob,
    ...classificationContext,
  };
}

module.exports = {
  StatementExtractionServiceError,
  extractStatementForUser,
  getStatementPreviewForUser,
  recalculateImportJobForExtraction,
};
