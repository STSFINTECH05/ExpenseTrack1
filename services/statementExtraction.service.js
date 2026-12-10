const crypto = require('crypto');
const zlib = require('zlib');
const OpenAI = require('openai');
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
const { assertGroqUrl, getGroqConfig } = require('./groqProvider.service');
const {
  evaluateStatementAccuracy,
  isValidIsoDate,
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
  // automatically fall back to built-in Node.js PDF/CSV/Excel + Groq extraction when unreachable.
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
        `⚠️ [STS FINTECH STATEMENTS] AI microservice unreachable (${reason}); falling back to Node.js + Groq statement extraction.`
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

// ===========================================================================
// Built-In Node.js + Groq Fallback Extraction (PDF, CSV, XLS, XLSX)
// Triggered ONLY when STS_AI_MICROSERVICE_URL is unreachable / timed out.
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

function normalizeFallbackIsoDate(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;

  // YYYY-MM-DD or YYYY/MM/DD
  let m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/.exec(s);
  if (m) {
    return buildIsoDateIfValid(Number(m[1]), Number(m[2]), Number(m[3]));
  }

  // DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(?:\s.*)?$/.exec(s);
  if (m) {
    return buildIsoDateIfValid(Number(m[3]), Number(m[2]), Number(m[1]));
  }

  // DD/MM/YY, DD-MM-YY, DD.MM.YY
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2})(?:\s.*)?$/.exec(s);
  if (m) {
    const yy = Number(m[3]);
    const fullYear = yy >= 70 ? 1900 + yy : 2000 + yy;
    return buildIsoDateIfValid(fullYear, Number(m[2]), Number(m[1]));
  }

  // DD MMM YYYY or DD-MMM-YYYY or DD-MMM-YY
  m = /^(\d{1,2})[\s-]+([A-Za-z]{3,9})[\s,-]+(\d{2,4})$/.exec(s);
  if (m) {
    const mo = MONTH_MAP[m[2].toLowerCase()];
    let yr = Number(m[3]);
    if (yr < 100) yr = yr >= 70 ? 1900 + yr : 2000 + yr;
    if (mo) return buildIsoDateIfValid(yr, mo, Number(m[1]));
  }

  // MMM DD, YYYY
  m = /^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})$/.exec(s);
  if (m) {
    const mo = MONTH_MAP[m[1].toLowerCase()];
    if (mo) return buildIsoDateIfValid(Number(m[3]), mo, Number(m[2]));
  }

  return null;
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

const GROQ_PREFERRED_STATEMENT_MODELS = [
  'llama-3.3-70b-versatile',
  'meta-llama/llama-4-scout-17b-16e-instruct',
  'meta-llama/llama-4-maverick-17b-128e-instruct',
  'qwen/qwen3-32b',
  'llama3-70b-8192',
  'gemma2-9b-it',
  'mixtral-8x7b-32768',
];
const GROQ_EXCLUDED_MODEL_REGEX =
  /orpheus|canopylabs|whisper|tts|guard|safeguard|playai|distil-whisper|deepseek-r1|gpt-oss|compound/i;
const GROQ_MODELS_CACHE_TTL_MS = 10 * 60 * 1000;
const GROQ_STATEMENT_MAX_TOKENS = 8192;
const GROQ_STATEMENT_TEMPERATURE = 0.1;

const groqModelsCache = new Map();

function rankGroqStatementModels(rawModels, envOverrideModel = '') {
  const seen = new Set();
  const availableIds = [];

  for (const item of Array.isArray(rawModels) ? rawModels : []) {
    const id = typeof item === 'string' ? item.trim() : String(item?.id || '').trim();
    if (!id) continue;
    if (item && typeof item === 'object' && item.active === false) continue;
    if (GROQ_EXCLUDED_MODEL_REGEX.test(id)) continue;
    if (!seen.has(id)) {
      seen.add(id);
      availableIds.push(id);
    }
  }

  const ordered = [];
  const added = new Set();

  const cleanOverride = String(envOverrideModel || '').trim();
  if (cleanOverride && !GROQ_EXCLUDED_MODEL_REGEX.test(cleanOverride) && seen.has(cleanOverride)) {
    ordered.push(cleanOverride);
    added.add(cleanOverride);
  }

  for (const preferred of GROQ_PREFERRED_STATEMENT_MODELS) {
    if (seen.has(preferred) && !added.has(preferred)) {
      ordered.push(preferred);
      added.add(preferred);
    }
  }

  for (const id of availableIds) {
    if (!added.has(id)) {
      ordered.push(id);
      added.add(id);
    }
  }

  return ordered;
}

async function getAvailableGroqStatementModels({ baseUrl, apiKey }) {
  const normalizedBase = String(baseUrl || '').replace(/\/+$/, '');
  const cacheKey = sha256Hex(`${normalizedBase}:${apiKey}`);
  const cached = groqModelsCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() && cached.models.length > 0) {
    return { models: cached.models, cacheKey };
  }

  const envStatementModel = (process.env.GROQ_STATEMENT_MODEL || '').trim();

  try {
    const res = await fetch(`${normalizedBase}/models`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(10000),
    });

    if (res.status === 401) {
      const authErr = new Error('Groq API authentication failed while listing models.');
      authErr.status = 401;
      throw authErr;
    }

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const payload = await res.json();
    const ranked = rankGroqStatementModels(payload?.data, envStatementModel);
    if (ranked.length > 0) {
      groqModelsCache.set(cacheKey, {
        models: ranked,
        expiresAt: Date.now() + GROQ_MODELS_CACHE_TTL_MS,
      });
      return { models: ranked, cacheKey };
    }
  } catch (err) {
    if (Number(err?.status) === 401) {
      throw mapGroqFailureToServiceError(err);
    }
    console.warn(
      `⚠️ [STS FINTECH STATEMENTS] Unable to query Groq /v1/models (${err.message}); falling back to preferred non-reasoning model list.`
    );
  }

  return {
    models: [...GROQ_PREFERRED_STATEMENT_MODELS],
    cacheKey,
  };
}

function splitLargeTextBlockByLines(blockText, maxChars) {
  const trimmed = String(blockText || '').trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];
  const lines = trimmed.split(/\r?\n/);
  const parts = [];
  let buf = [];
  let bufLen = 0;

  for (const line of lines) {
    if (buf.length > 0 && bufLen + line.length + 1 > maxChars) {
      parts.push(buf.join('\n'));
      buf = [line];
      bufLen = line.length;
    } else {
      buf.push(line);
      bufLen += line.length + 1;
    }
  }
  if (buf.length > 0) {
    parts.push(buf.join('\n'));
  }
  return parts;
}

function buildChunksForGroq(rawContent) {
  const MAX_CHUNK_CHARS = 6000;

  if (Array.isArray(rawContent.pages) && rawContent.pages.length > 0) {
    const cleanPages = rawContent.pages
      .map((p, idx) => ({
        pageNumber: Number(p.pageNumber || idx + 1),
        text: String(p.text || '').trim(),
      }))
      .filter((p) => p.text.length > 0);

    if (cleanPages.length > 0) {
      const headerContext = cleanPages[0].text
        .split(/\r?\n/)
        .slice(0, 20)
        .join('\n');
      const chunks = [];
      let currentBlocks = [];
      let currentLen = 0;

      const flushChunk = () => {
        if (currentBlocks.length === 0) return;
        const body = currentBlocks.join('\n\n');
        chunks.push({
          text:
            chunks.length > 0
              ? `STATEMENT HEADER CONTEXT (DO NOT DUPLICATE TRANSACTIONS FROM HERE):\n${headerContext}\n\nTRANSACTIONS TO EXTRACT:\n${body}`
              : body,
        });
        currentBlocks = [];
        currentLen = 0;
      };

      for (const page of cleanPages) {
        const pageHeader = `[Page ${page.pageNumber}]`;
        const pageSegments = splitLargeTextBlockByLines(
          `${pageHeader}\n${page.text}`,
          MAX_CHUNK_CHARS
        );
        for (const seg of pageSegments) {
          const block = seg.startsWith('[Page ') ? seg : `${pageHeader}\n${seg}`;
          if (currentBlocks.length > 0 && currentLen + block.length > MAX_CHUNK_CHARS) {
            flushChunk();
          }
          currentBlocks.push(block);
          currentLen += block.length;
        }
      }
      flushChunk();
      return chunks;
    }
  }

  const records = Array.isArray(rawContent.records) ? rawContent.records : [];
  const lines = records
    .map((row) => row.map((cell) => String(cell ?? '').replace(/\s+/g, ' ').trim()).join(' | '))
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return splitLargeTextBlockByLines(String(rawContent.rawText || '').trim(), MAX_CHUNK_CHARS).map(
      (text) => ({ text })
    );
  }

  const headerLines = lines.slice(0, Math.min(10, lines.length)).join('\n');
  const chunks = [];
  let batch = [];
  let batchLen = 0;
  const MAX_ROWS_PER_CHUNK = 35;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (
      batch.length > 0 &&
      (batch.length >= MAX_ROWS_PER_CHUNK || batchLen + line.length > MAX_CHUNK_CHARS)
    ) {
      chunks.push({
        text:
          chunks.length > 0
            ? `STATEMENT HEADER CONTEXT (DO NOT DUPLICATE TRANSACTIONS FROM HERE):\n${headerLines}\n\nROWS TO EXTRACT:\n${batch.join('\n')}`
            : batch.join('\n'),
      });
      batch = [line];
      batchLen = line.length;
    } else {
      batch.push(line);
      batchLen += line.length;
    }
  }
  if (batch.length > 0) {
    chunks.push({
      text:
        chunks.length > 0
          ? `STATEMENT HEADER CONTEXT (DO NOT DUPLICATE TRANSACTIONS FROM HERE):\n${headerLines}\n\nROWS TO EXTRACT:\n${batch.join('\n')}`
          : batch.join('\n'),
    });
  }
  return chunks;
}

function cleanAndRepairJsonText(rawText) {
  let text = String(rawText || '').trim();
  if (!text) return '';

  // Strip reasoning blocks emitted by reasoning models (e.g. <think>...</think>)
  text = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

  // Strip markdown code fences (```json ... ``` or ``` ... ```)
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced) {
    text = fenced[1].trim();
  } else {
    text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  }

  // Isolate outermost JSON object if surrounded by prose
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    text = text.slice(firstBrace, lastBrace + 1);
  }

  // Remove trailing commas before closing brackets/braces
  text = text.replace(/,\s*([}\]])/g, '$1');
  return text;
}

function extractJsonObjectFromText(rawText) {
  const cleaned = cleanAndRepairJsonText(rawText);
  if (!cleaned) {
    throw new Error('Model response was empty.');
  }

  try {
    return JSON.parse(cleaned);
  } catch (firstErr) {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const sliced = cleaned
        .slice(firstBrace, lastBrace + 1)
        .replace(/,\s*([}\]])/g, '$1');
      try {
        return JSON.parse(sliced);
      } catch {
        // fall through
      }
    }
    throw new Error(`Model response did not contain a valid JSON object (${firstErr.message}).`);
  }
}

function isGroqJsonValidationOrFormatError(err) {
  const status = Number(err?.status || err?.statusCode || 0);
  const code = String(err?.code || err?.error?.code || '').toLowerCase();
  const msg = String(err?.message || err?.error?.message || '').toLowerCase();
  if (
    code === 'json_validate_failed' ||
    msg.includes('failed to validate json') ||
    msg.includes('failed_generation') ||
    msg.includes('response_format') ||
    msg.includes('json_object')
  ) {
    return true;
  }
  return status === 400 && msg.includes('json');
}

function isGroqModelNotFoundError(err) {
  const status = Number(err?.status || err?.statusCode || 0);
  const code = String(err?.code || err?.error?.code || '').toLowerCase();
  const msg = String(err?.message || err?.error?.message || '').toLowerCase();
  return status === 404 || code === 'model_not_found' || msg.includes('does not exist');
}

function mapGroqFailureToServiceError(err) {
  const status = err?.status || err?.statusCode;
  if (status === 401) {
    return new StatementExtractionServiceError(
      'INVALID_GROQ_API_KEY',
      'Groq API authentication failed during fallback statement extraction.',
      502
    );
  }
  if (status === 429) {
    return new StatementExtractionServiceError(
      'AI_RATE_LIMIT_REACHED',
      'Groq AI rate limit reached during statement extraction. Please retry shortly.',
      429
    );
  }
  if (err?.name === 'AbortError' || err?.code === 'ETIMEDOUT' || /timeout/i.test(String(err?.message || ''))) {
    return new StatementExtractionServiceError(
      'GROQ_TIMEOUT',
      'Groq AI statement extraction timed out. Please retry.',
      504
    );
  }
  return new StatementExtractionServiceError(
    'GROQ_EXTRACTION_FAILED',
    `Groq AI fallback statement extraction failed: ${err?.message || 'Unknown error'}`,
    502
  );
}

async function requestGroqStatementChunkJson({
  groqClient,
  candidateModels,
  cacheKey,
  systemPrompt,
  userPrompt,
}) {
  const models =
    Array.isArray(candidateModels) && candidateModels.length > 0
      ? candidateModels
      : [...GROQ_PREFERRED_STATEMENT_MODELS];

  const attempts = [];
  for (const model of models) {
    attempts.push({ model, useJsonFormat: true });
  }
  for (const model of models) {
    attempts.push({ model, useJsonFormat: false });
  }

  const unavailableModels = new Set();
  let lastError = null;

  for (let idx = 0; idx < attempts.length; idx++) {
    const attempt = attempts[idx];
    if (unavailableModels.has(attempt.model)) {
      continue;
    }

    const reqParams = {
      model: attempt.model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: GROQ_STATEMENT_TEMPERATURE,
      max_tokens: GROQ_STATEMENT_MAX_TOKENS,
      ...(attempt.useJsonFormat ? { response_format: { type: 'json_object' } } : {}),
    };

    try {
      const completion = await groqClient.chat.completions.create(reqParams);
      const contentStr = completion?.choices?.[0]?.message?.content?.trim() || '';
      if (!contentStr) {
        throw new Error('Model response was empty.');
      }
      const parsedJson = extractJsonObjectFromText(contentStr);
      if (parsedJson && typeof parsedJson === 'object') {
        return parsedJson;
      }
      throw new Error('Parsed Groq response was not a JSON object.');
    } catch (err) {
      lastError = err;
      const status = Number(err?.status || err?.statusCode || 0);
      if (status === 401) {
        throw mapGroqFailureToServiceError(err);
      }

      if (isGroqModelNotFoundError(err) || status === 404) {
        unavailableModels.add(attempt.model);
        if (cacheKey) {
          groqModelsCache.delete(cacheKey);
        }
      } else if (status === 429) {
        unavailableModels.add(attempt.model);
      } else if (status === 400 && !isGroqJsonValidationOrFormatError(err)) {
        // Non-JSON 400 (e.g., terms acceptance required or unsupported model parameter)
        unavailableModels.add(attempt.model);
      }

      const hasViableRemaining = attempts
        .slice(idx + 1)
        .some((nextAttempt) => !unavailableModels.has(nextAttempt.model));

      if (status === 429) {
        if (hasViableRemaining) {
          console.warn(
            `⚠️ [STS FINTECH STATEMENTS] Groq model (${attempt.model}) hit rate limit (429); switching to next active model.`
          );
          continue;
        }
        throw mapGroqFailureToServiceError(err);
      }

      const recoverable =
        status === 400 ||
        status === 404 ||
        isGroqJsonValidationOrFormatError(err) ||
        isGroqModelNotFoundError(err) ||
        /valid JSON object|Model response was empty/i.test(String(err?.message || ''));

      if (recoverable && hasViableRemaining) {
        console.warn(
          `⚠️ [STS FINTECH STATEMENTS] Groq chunk attempt (${attempt.model}, json_object=${attempt.useJsonFormat}) failed (${err.message}); trying next fallback attempt.`
        );
        continue;
      }

      if (/valid JSON object|Model response was empty/i.test(String(err?.message || ''))) {
        throw new StatementExtractionServiceError(
          'GROQ_INVALID_JSON',
          `Groq AI returned unparseable statement JSON: ${err.message}`,
          502
        );
      }
      throw mapGroqFailureToServiceError(err);
    }
  }

  throw mapGroqFailureToServiceError(lastError || new Error('Unknown Groq extraction error'));
}

async function parseExtractedContentWithGroq(rawContent, { bankName = null, accountLast4 = null } = {}) {
  const groqConfig = getGroqConfig();
  if (!groqConfig.hasApiKey) {
    throw new StatementExtractionServiceError(
      'GROQ_API_KEY_MISSING',
      'Local statement extraction microservice is unavailable and GROQ_API_KEY is not configured for fallback extraction.',
      503
    );
  }

  assertGroqUrl(groqConfig.baseUrl);
  const groqClient = new OpenAI({
    baseURL: groqConfig.baseUrl,
    apiKey: groqConfig.apiKey,
    timeout: 45000,
    maxRetries: 0,
  });

  // Dynamically select an active non-reasoning chat model from Groq /v1/models (cached 10m)
  const { models: candidateModels, cacheKey } = await getAvailableGroqStatementModels({
    baseUrl: groqConfig.baseUrl,
    apiKey: groqConfig.apiKey,
  });
  const chunks = buildChunksForGroq(rawContent);
  const systemPrompt = [
    'You are a high-precision financial bank statement parser for an Indian accounting system.',
    'Return ONLY a valid JSON object matching this exact JSON schema (no markdown fences, no commentary, no extra text):',
    '{',
    '  "bank_name": string | null,',
    '  "account_last4": string | null,',
    '  "detected_order": "oldest_first" | "newest_first" | "unknown",',
    '  "metadata": {',
    '    "period_start": "YYYY-MM-DD" | null,',
    '    "period_end": "YYYY-MM-DD" | null,',
    '    "opening_balance": "decimal string without commas or null",',
    '    "closing_balance": "decimal string without commas or null",',
    '    "clear_balance": "decimal string without commas or null",',
    '    "opening_source": "printed" | "none",',
    '    "closing_source": "printed" | "none"',
    '  },',
    '  "rows": [',
    '    {',
    '      "page_number": integer,',
    '      "date": "YYYY-MM-DD",',
    '      "raw_date_text": "exact date string from statement",',
    '      "description": "full narration including continuation lines",',
    '      "clean_merchant": "short merchant or counterparty name",',
    '      "bank_reference": "UTR/Ref/Cheque number or null",',
    '      "flow_type": "credit" | "debit",',
    '      "amount": "exact positive decimal string without commas or currency symbol",',
    '      "raw_amount_text": "exact amount string from statement",',
    '      "balance": "exact running balance decimal string without commas or null",',
    '      "raw_balance_text": "exact balance string from statement or null"',
    '    }',
    '  ]',
    '}',
    'CRITICAL JSON RULES:',
    '1. Do NOT round numbers. Preserve exact decimal digits (e.g. "100.125" must stay "100.125"). Remove commas and currency symbols from numeric strings.',
    '2. Normalize dates to YYYY-MM-DD (Indian statements typically use DD/MM/YYYY or DD-MMM-YYYY).',
    '3. flow_type must be "credit" (deposit/Cr/income) or "debit" (withdrawal/Dr/expense).',
    '4. Only populate opening_balance, closing_balance, or clear_balance when explicitly printed in the statement; otherwise set them to null and source to "none".',
    '5. Merge multi-line continuation descriptions (lines without a date or amount) into the preceding transaction description.',
    '6. Skip repeated table headers across pages and never invent or omit transactions.',
  ].join('\n');

  const mergedRows = [];
  const mergedMeta = {
    period_start: null,
    period_end: null,
    opening_balance: null,
    closing_balance: null,
    clear_balance: null,
    opening_source: 'none',
    closing_source: 'none',
  };
  let detectedOrder = 'unknown';

  for (let i = 0; i < chunks.length; i++) {
    const userPrompt = [
      'Return ONLY a valid JSON object matching the exact JSON schema from the system instructions.',
      `File format: ${rawContent.extractionMethod}`,
      bankName ? `Account bank hint: ${bankName}` : '',
      accountLast4 ? `Account last4 hint: ${accountLast4}` : '',
      `Chunk ${i + 1} of ${chunks.length}:`,
      chunks[i].text,
    ]
      .filter(Boolean)
      .join('\n');

    const parsedJson = await requestGroqStatementChunkJson({
      groqClient,
      candidateModels,
      cacheKey,
      systemPrompt,
      userPrompt,
    });

    const meta = parsedJson?.metadata && typeof parsedJson.metadata === 'object' ? parsedJson.metadata : {};
    const ps = normalizeFallbackIsoDate(meta.period_start);
    const pe = normalizeFallbackIsoDate(meta.period_end);
    if (ps && (!mergedMeta.period_start || ps < mergedMeta.period_start)) mergedMeta.period_start = ps;
    if (pe && (!mergedMeta.period_end || pe > mergedMeta.period_end)) mergedMeta.period_end = pe;

    const ob = normalizeFallbackDecimalString(meta.opening_balance, { allowNegative: true });
    if (ob !== null && mergedMeta.opening_balance === null && meta.opening_source !== 'derived') {
      mergedMeta.opening_balance = ob;
      mergedMeta.opening_source = 'printed';
    }

    const cb = normalizeFallbackDecimalString(meta.closing_balance, { allowNegative: true });
    if (cb !== null && meta.closing_source !== 'derived') {
      mergedMeta.closing_balance = cb;
      mergedMeta.closing_source = 'printed';
    }

    const clr = normalizeFallbackDecimalString(meta.clear_balance, { allowNegative: true });
    if (clr !== null) {
      mergedMeta.clear_balance = clr;
      if (mergedMeta.closing_source !== 'printed') {
        mergedMeta.closing_source = 'printed';
      }
    }

    if (
      detectedOrder === 'unknown' &&
      ['oldest_first', 'newest_first'].includes(parsedJson?.detected_order)
    ) {
      detectedOrder = parsedJson.detected_order;
    }

    const chunkRows = Array.isArray(parsedJson?.rows)
      ? parsedJson.rows
      : Array.isArray(parsedJson?.transactions)
      ? parsedJson.transactions
      : Array.isArray(parsedJson?.data)
      ? parsedJson.data
      : [];

    for (const rawRow of chunkRows) {
      mergedRows.push(rawRow);
    }
  }

  return finalizeFallbackExtractionPayload({
    extractionMethod: rawContent.extractionMethod,
    detectedOrder,
    metadata: mergedMeta,
    rawRows: mergedRows,
  });
}

function parseTabularRecordsDeterministically(rawContent) {
  const records = Array.isArray(rawContent.records) ? rawContent.records : [];
  if (records.length === 0) {
    throw new StatementExtractionServiceError(
      'GROQ_API_KEY_MISSING',
      'Local statement extraction microservice is unavailable and no tabular rows were found.',
      503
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

    const periodM = /period\s*:?\s*([0-9A-Za-z/-]+)\s+(?:to|-)\s+([0-9A-Za-z/-]+)/i.exec(spaceLine);
    if (periodM) {
      const ps = normalizeFallbackIsoDate(periodM[1]);
      const pe = normalizeFallbackIsoDate(periodM[2]);
      if (ps) meta.period_start = ps;
      if (pe) meta.period_end = pe;
    }
    const openM = /opening\s*balance\s*:?\s*,?\s*([₹$,.\d-]+)/i.exec(commaLine);
    if (openM) {
      const val = normalizeFallbackDecimalString(openM[1], { allowNegative: true });
      if (val !== null) {
        meta.opening_balance = val;
        meta.opening_source = 'printed';
      }
    }
    const closeM = /closing\s*balance\s*:?\s*,?\s*([₹$,.\d-]+)/i.exec(commaLine);
    if (closeM) {
      const val = normalizeFallbackDecimalString(closeM[1], { allowNegative: true });
      if (val !== null) {
        meta.closing_balance = val;
        meta.closing_source = 'printed';
      }
    }
    const clearM = /clear\s*balance\s*:?\s*,?\s*([₹$,.\d-]+)/i.exec(commaLine);
    if (clearM) {
      const val = normalizeFallbackDecimalString(clearM[1], { allowNegative: true });
      if (val !== null) {
        meta.clear_balance = val;
        meta.closing_source = 'printed';
      }
    }
  };

  const detectHeaderMap = (cells) => {
    const map = {};
    cells.forEach((c, idx) => {
      const h = String(c || '').trim().toLowerCase();
      if (!h) return;
      if (map.date === undefined && /\b(txn\s*date|transaction\s*date|value\s*date|date)\b/.test(h)) map.date = idx;
      else if (map.desc === undefined && /\b(particulars|narration|description|details|remarks)\b/.test(h)) map.desc = idx;
      else if (map.ref === undefined && /\b(ref|utr|cheque|chq|reference)\b/.test(h)) map.ref = idx;
      else if (map.debit === undefined && /\b(debit|withdrawal|dr\s*amt|paid\s*out)\b/.test(h)) map.debit = idx;
      else if (map.credit === undefined && /\b(credit|deposit|cr\s*amt|paid\s*in)\b/.test(h)) map.credit = idx;
      else if (map.drcr === undefined && /\b(dr\/cr|cr\/dr|type|flow)\b/.test(h)) map.drcr = idx;
      else if (map.amount === undefined && /\b(amount|txn\s*amount)\b/.test(h)) map.amount = idx;
      else if (map.balance === undefined && /\b(closing\s*bal|closing\s*balance|balance|running\s*bal)\b/.test(h)) map.balance = idx;
    });
    if (map.date !== undefined && (map.debit !== undefined || map.credit !== undefined || map.amount !== undefined)) {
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
      'GROQ_API_KEY_MISSING',
      'Local statement extraction microservice is unavailable and GROQ_API_KEY is not configured to parse this layout.',
      503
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
      rawRows[rawRows.length - 1].description = `${rawRows[rawRows.length - 1].description} ${descCell}`.trim();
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
      direction = normalizeFallbackDirection(drcrRaw, amtRaw);
    }

    rawRows.push({
      page_number: 1,
      date: normalizeFallbackIsoDate(rawDate) || rawDate,
      raw_date_text: rawDate || null,
      description: descCell || 'Transaction',
      clean_merchant: descCell || 'Transaction',
      bank_reference: refCell || null,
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
  const normalizedRows = (Array.isArray(rawRows) ? rawRows : []).map((r, idx) => {
    const rawDateText = r.raw_date_text || r.date || r.txn_date || null;
    const txnDate =
      normalizeFallbackIsoDate(r.txn_date) ||
      normalizeFallbackIsoDate(r.date) ||
      normalizeFallbackIsoDate(rawDateText);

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

    return {
      row_index: idx,
      page_number: Number.isInteger(r.page_number) && r.page_number >= 1 ? r.page_number : 1,
      txn_date: txnDate,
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
  bankName = null,
  accountLast4 = null,
}) {
  const rawContent = await extractRawContentFromBuffer(fileBuffer, fileFormat, password);
  if (rawContent.shortCircuit) {
    return rawContent.shortCircuit;
  }

  const groqConfig = getGroqConfig();
  if (groqConfig.hasApiKey) {
    return parseExtractedContentWithGroq(rawContent, { bankName, accountLast4 });
  }

  // If GROQ_API_KEY is not configured, still allow deterministic tabular extraction
  // for CSV / XLS / XLSX while requiring GROQ_API_KEY for unstructured PDFs.
  if (Array.isArray(rawContent.records)) {
    return parseTabularRecordsDeterministically(rawContent);
  }

  throw new StatementExtractionServiceError(
    'GROQ_API_KEY_MISSING',
    'Local statement extraction microservice is unavailable and GROQ_API_KEY is not configured for Node.js PDF extraction.',
    503
  );
}

module.exports = {
  StatementExtractionServiceError,
  extractStatementForUser,
  getStatementPreviewForUser,
  recalculateImportJobForExtraction,
  extractStatementViaNodeFallback,
};
