const pool = require('../db');
const {
  StatementStorageError,
  getEncryptionKey,
  getStatementStorageRoot,
  getRetentionHours,
  encryptAndStoreBuffer,
  readAndDecryptBuffer,
  deleteStoredFile,
  purgeExpiredStatementFiles,
} = require('./statementStorage.service');
const {
  MAX_BATCH_BYTES,
  MAX_BATCH_PAGES,
  IMAGE_FORMATS,
  StatementValidationError,
  computePhotoGroupSha256,
  inspectAndValidateUploadedFile,
  verifyPdfPassword,
} = require('./statementFileValidation.service');
const {
  setInMemoryPdfPassword,
  clearInMemoryPdfPassword,
} = require('./statementPasswordCache.service');
const { recalculateImportJobForExtraction } = require('./statementExtraction.service');
const { formatCalendarDate } = require('../utils/istDate');
const {
  computeStatementReconciliationFields,
  emptyStatementRowCounts,
  getStatementRowCountsFromSql,
} = require('./statementAccuracyGate.service');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ALLOWED_ACCOUNT_TYPES = ['savings', 'current', 'credit_card', 'wallet', 'other'];

class StatementUploadServiceError extends Error {
  constructor(code, message, status = 400, details = undefined) {
    super(message);
    this.name = 'StatementUploadServiceError';
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

function assertValidUuid(id, label = 'ID') {
  if (!id || typeof id !== 'string' || !UUID_REGEX.test(id.trim())) {
    throw new StatementUploadServiceError('INVALID_ID', `Invalid ${label}.`, 400);
  }
  return id.trim();
}

function formatPublicBankAccount(row) {
  if (!row) return null;
  return {
    id: row.id,
    bankName: row.bank_name,
    accountLast4: row.account_last4,
    accountLabel: row.account_label,
    accountType: row.account_type,
    isActive: row.is_active,
    createdAt: row.created_at,
  };
}

function formatPgDateOnly(val) {
  return formatCalendarDate(val);
}

function formatPublicStatement(row, pages = [], counts = null) {
  const recon = computeStatementReconciliationFields(row);
  const resolvedCounts = counts || emptyStatementRowCounts();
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
    bankName: row.bank_name,
    accountLast4: row.account_last4,
    periodStart: formatPgDateOnly(row.period_start),
    periodEnd: formatPgDateOnly(row.period_end),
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
    totalCredits:
      row.total_credits !== null && row.total_credits !== undefined
        ? String(row.total_credits)
        : '0.00',
    totalDebits:
      row.total_debits !== null && row.total_debits !== undefined
        ? String(row.total_debits)
        : '0.00',
    reconciliationStatus: row.reconciliation_status || 'unverified',
    reconciliationDelta:
      row.reconciliation_delta !== null && row.reconciliation_delta !== undefined
        ? String(row.reconciliation_delta)
        : null,
    reconciliationDetails: row.reconciliation_details || null,
    rowCountExtracted: Number(row.row_count_extracted || 0),
    rowCountFailed: Number(row.row_count_failed || 0),
    rowCountConfirmed: Number(row.row_count_confirmed || 0),
    counts: resolvedCounts,
    confirmedAt: row.confirmed_at || null,
    lastPostedImportJobId: row.last_posted_import_job_id || null,
    extractedAt: row.extracted_at || null,
    classifiedAt: row.classified_at || null,
    classificationSummary: row.classification_summary || null,
    status: row.status,
    errorCode: row.error_code || null,
    errorMessage: row.error_message || null,
    expiresAt: row.expires_at || null,
    deletedFromStorageAt: row.deleted_from_storage_at || null,
    storageAvailable: Boolean(!row.deleted_from_storage_at),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    pages: pages.map((p) => ({
      id: p.id,
      pageNumber: Number(p.page_number),
      originalFilename: p.original_filename,
      fileFormat: p.file_format,
      mimeType: p.mime_type,
      fileSizeBytes: Number(p.file_size_bytes),
      expiresAt: p.expires_at || null,
      deletedFromStorageAt: p.deleted_from_storage_at || null,
    })),
  };
}

function formatPublicJob(row, statements = []) {
  return {
    id: row.id,
    status: row.status,
    bankAccountId: row.bank_account_id || null,
    totalStatements: Number(row.total_statements),
    totalPages: Number(row.total_pages),
    totalBytes: Number(row.total_bytes),
    processedStatements: Number(row.processed_statements),
    failedStatements: Number(row.failed_statements),
    retryCount: Number(row.retry_count || 0),
    lastErrorCode: row.last_error_code || null,
    lastErrorMessage: row.last_error_message || null,
    errorSummary: row.error_summary || null,
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    statements,
  };
}

async function listBankAccounts(userId) {
  const res = await pool.query(
    `SELECT id, bank_name, account_last4, account_label, account_type, is_active, created_at
     FROM bank_accounts
     WHERE user_id = $1 AND is_active = TRUE
     ORDER BY created_at DESC;`,
    [userId]
  );
  return res.rows.map(formatPublicBankAccount);
}

async function createOrGetBankAccount(userId, payload = {}) {
  if (
    payload.accountNumber !== undefined ||
    payload.account_number !== undefined ||
    payload.fullAccountNumber !== undefined ||
    payload.full_account_number !== undefined
  ) {
    throw new StatementUploadServiceError(
      'FULL_ACCOUNT_NUMBER_NOT_ALLOWED',
      'Only bank name and last 4 digits may be stored. Full account numbers are not accepted.',
      400
    );
  }

  const bankName = typeof payload.bankName === 'string'
    ? payload.bankName.trim()
    : typeof payload.bank_name === 'string'
    ? payload.bank_name.trim()
    : '';
  if (!bankName || bankName.length < 2 || bankName.length > 120) {
    throw new StatementUploadServiceError(
      'INVALID_BANK_NAME',
      'Bank name must be between 2 and 120 characters.',
      400
    );
  }

  const rawLast4 =
    payload.accountLast4 !== undefined
      ? payload.accountLast4
      : payload.account_last4 !== undefined
      ? payload.account_last4
      : '';
  const accountLast4 = String(rawLast4 || '').trim();
  if (!/^[0-9]{4}$/.test(accountLast4)) {
    throw new StatementUploadServiceError(
      'INVALID_ACCOUNT_LAST4',
      'Account last 4 digits must be exactly 4 numeric digits.',
      400
    );
  }

  const rawLabel = payload.accountLabel ?? payload.account_label ?? null;
  const accountLabel =
    typeof rawLabel === 'string' && rawLabel.trim() ? rawLabel.trim().slice(0, 120) : null;

  const rawType = String(payload.accountType ?? payload.account_type ?? 'savings')
    .trim()
    .toLowerCase();
  const accountType = ALLOWED_ACCOUNT_TYPES.includes(rawType) ? rawType : null;
  if (!accountType) {
    throw new StatementUploadServiceError(
      'INVALID_ACCOUNT_TYPE',
      `Account type must be one of: ${ALLOWED_ACCOUNT_TYPES.join(', ')}.`,
      400
    );
  }

  const existing = await pool.query(
    `SELECT id, bank_name, account_last4, account_label, account_type, is_active, created_at
     FROM bank_accounts
     WHERE user_id = $1
       AND LOWER(BTRIM(bank_name)) = LOWER(BTRIM($2))
       AND COALESCE(account_last4, '') = $3;`,
    [userId, bankName, accountLast4]
  );

  if (existing.rows.length > 0) {
    const row = existing.rows[0];
    if (!row.is_active || (accountLabel && accountLabel !== row.account_label)) {
      const updated = await pool.query(
        `UPDATE bank_accounts
         SET is_active = TRUE,
             account_label = COALESCE($3, account_label),
             account_type = $4,
             updated_at = NOW()
         WHERE id = $1 AND user_id = $2
         RETURNING id, bank_name, account_last4, account_label, account_type, is_active, created_at;`,
        [row.id, userId, accountLabel, accountType]
      );
      return { account: formatPublicBankAccount(updated.rows[0]), created: false };
    }
    return { account: formatPublicBankAccount(row), created: false };
  }

  const inserted = await pool.query(
    `INSERT INTO bank_accounts (user_id, bank_name, account_last4, account_label, account_type)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, bank_name, account_last4, account_label, account_type, is_active, created_at;`,
    [userId, bankName, accountLast4, accountLabel, accountType]
  );
  return { account: formatPublicBankAccount(inserted.rows[0]), created: true };
}

async function resolveBankAccountForUpload(userId, body = {}) {
  const rawBankAccountId = body.bankAccountId ?? body.bank_account_id ?? null;
  if (rawBankAccountId) {
    const validId = assertValidUuid(String(rawBankAccountId), 'bank account ID');
    const res = await pool.query(
      `SELECT id, bank_name, account_last4, account_label, account_type, is_active, created_at
       FROM bank_accounts
       WHERE id = $1 AND user_id = $2 AND is_active = TRUE;`,
      [validId, userId]
    );
    if (res.rows.length === 0) {
      throw new StatementUploadServiceError(
        'BANK_ACCOUNT_NOT_FOUND',
        'Selected bank account was not found.',
        404
      );
    }
    return formatPublicBankAccount(res.rows[0]);
  }

  if (body.bankName || body.bank_name || body.accountLast4 || body.account_last4) {
    const { account } = await createOrGetBankAccount(userId, {
      bankName: body.bankName ?? body.bank_name,
      accountLast4: body.accountLast4 ?? body.account_last4,
      accountLabel: body.accountLabel ?? body.account_label,
      accountType: body.accountType ?? body.account_type,
    });
    return account;
  }

  return null;
}

function parsePasswordsInput(body = {}) {
  const map = new Map();
  let singlePassword = null;

  if (typeof body.password === 'string' && body.password.length > 0) {
    singlePassword = body.password;
  }

  if (body.passwords !== undefined && body.passwords !== null && body.passwords !== '') {
    let parsed = body.passwords;
    if (typeof parsed === 'string') {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        throw new StatementUploadServiceError(
          'INVALID_PASSWORDS_PAYLOAD',
          'Passwords map must be valid JSON.',
          400
        );
      }
    }
    if (Array.isArray(parsed)) {
      parsed.forEach((p, idx) => {
        if (typeof p === 'string' && p.length > 0) map.set(idx, p);
      });
    } else if (parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string' && v.length > 0) {
          map.set(Number.isInteger(Number(k)) ? Number(k) : k, v);
        }
      }
    }
  }

  return {
    forFileIndex: (idx, filename) => {
      if (map.has(idx)) return map.get(idx);
      if (filename && map.has(filename)) return map.get(filename);
      return singlePassword;
    },
  };
}

function buildStatementUnits(validatedFiles, body = {}) {
  const rawGroups = body.statementGroups ?? body.statement_groups ?? null;
  const groupImagesFlag =
    body.groupImages === true ||
    body.groupImages === 'true' ||
    body.group_images === true ||
    body.group_images === 'true';

  if (rawGroups) {
    let groups = rawGroups;
    if (typeof groups === 'string') {
      try {
        groups = JSON.parse(groups);
      } catch {
        throw new StatementUploadServiceError(
          'INVALID_STATEMENT_GROUPS',
          'statementGroups must be valid JSON.',
          400
        );
      }
    }
    if (!Array.isArray(groups) || groups.length === 0) {
      throw new StatementUploadServiceError(
        'INVALID_STATEMENT_GROUPS',
        'statementGroups must be a non-empty array.',
        400
      );
    }

    const usedIndices = new Set();
    const units = [];

    for (const grp of groups) {
      const indices = Array.isArray(grp.fileIndices)
        ? grp.fileIndices.map((n) => Number(n))
        : [];
      if (indices.length === 0) {
        throw new StatementUploadServiceError(
          'INVALID_STATEMENT_GROUPS',
          'Each statement group must reference at least one uploaded file index.',
          400
        );
      }

      const groupPages = [];
      for (const idx of indices) {
        if (!Number.isInteger(idx) || idx < 0 || idx >= validatedFiles.length) {
          throw new StatementUploadServiceError(
            'INVALID_STATEMENT_GROUPS',
            'statementGroups references an out-of-range file index.',
            400
          );
        }
        if (usedIndices.has(idx)) {
          throw new StatementUploadServiceError(
            'INVALID_STATEMENT_GROUPS',
            'statementGroups cannot assign the same file to multiple statements.',
            400
          );
        }
        usedIndices.add(idx);
        groupPages.push(validatedFiles[idx]);
      }

      if (groupPages.length > 1) {
        const nonImage = groupPages.find((p) => !IMAGE_FORMATS.includes(p.format));
        if (nonImage) {
          throw new StatementUploadServiceError(
            'INVALID_PHOTO_GROUP',
            'Only image pages (JPG, PNG, HEIC) can be grouped into a multi-page photo statement.',
            400
          );
        }
      }

      const isMultiPhoto =
        groupPages.length > 1 ||
        (grp.type === 'photo_group' && IMAGE_FORMATS.includes(groupPages[0].format));

      units.push({
        isPhotoGroup: isMultiPhoto,
        label:
          typeof grp.label === 'string' && grp.label.trim()
            ? grp.label.trim().slice(0, 255)
            : isMultiPhoto
            ? `Photo Statement (${groupPages.length} pages)`
            : groupPages[0].originalFilename,
        pages: groupPages,
      });
    }

    // Any ungrouped remaining files become single-file statement units
    for (let i = 0; i < validatedFiles.length; i++) {
      if (!usedIndices.has(i)) {
        units.push({
          isPhotoGroup: false,
          label: validatedFiles[i].originalFilename,
          pages: [validatedFiles[i]],
        });
      }
    }

    return units;
  }

  // Default grouping: if groupImages=true, combine all uploaded images into one photo_group statement
  if (groupImagesFlag) {
    const imagePages = [];
    const otherUnits = [];
    for (const vf of validatedFiles) {
      if (IMAGE_FORMATS.includes(vf.format)) {
        imagePages.push(vf);
      } else {
        otherUnits.push({
          isPhotoGroup: false,
          label: vf.originalFilename,
          pages: [vf],
        });
      }
    }
    const units = [];
    if (imagePages.length > 0) {
      units.push({
        isPhotoGroup: imagePages.length > 1,
        label:
          imagePages.length > 1
            ? `Photo Statement (${imagePages.length} pages)`
            : imagePages[0].originalFilename,
        pages: imagePages,
      });
    }
    units.push(...otherUnits);
    return units;
  }

  return validatedFiles.map((vf) => ({
    isPhotoGroup: false,
    label: vf.originalFilename,
    pages: [vf],
  }));
}

async function processStatementUpload({ userId, files, body = {} }) {
  // Fail closed immediately if encryption key / external storage path is misconfigured
  getEncryptionKey();
  getStatementStorageRoot();

  await purgeExpiredStatementFiles(pool);

  if (!Array.isArray(files) || files.length === 0) {
    throw new StatementUploadServiceError(
      'NO_FILES_UPLOADED',
      'Please select at least one statement file to upload.',
      400
    );
  }

  const totalBytes = files.reduce((sum, f) => sum + (f.buffer ? f.buffer.length : 0), 0);
  if (totalBytes <= 0 || totalBytes > MAX_BATCH_BYTES) {
    throw new StatementUploadServiceError(
      'BATCH_TOO_LARGE',
      `Total upload size exceeds the ${MAX_BATCH_BYTES / (1024 * 1024)} MB batch limit.`,
      400
    );
  }

  const bankAccount = await resolveBankAccountForUpload(userId, body);
  const passwordLookup = parsePasswordsInput(body);

  // Real magic-byte, structural, and malicious-payload validation in memory
  const validatedFiles = files.map((file, idx) => {
    const pwd = passwordLookup.forFileIndex(idx, file.originalname);
    const meta = inspectAndValidateUploadedFile({
      buffer: file.buffer,
      originalFilename: file.originalname,
      password: pwd,
    });
    return {
      ...meta,
      buffer: file.buffer,
      _ephemeralPassword: pwd || null,
    };
  });

  const totalPages = validatedFiles.reduce((sum, f) => sum + f.pageCount, 0);
  if (totalPages < 1 || totalPages > MAX_BATCH_PAGES) {
    throw new StatementUploadServiceError(
      'TOO_MANY_PAGES',
      `Batch contains ${totalPages} pages, exceeding the ${MAX_BATCH_PAGES}-page limit.`,
      400
    );
  }

  const units = buildStatementUnits(validatedFiles, body);
  const preparedUnits = units.map((u) => {
    const unitBytes = u.pages.reduce((s, p) => s + p.fileSizeBytes, 0);
    const unitPages = u.pages.reduce((s, p) => s + p.pageCount, 0);
    const unitSha256 = u.isPhotoGroup
      ? computePhotoGroupSha256(u.pages.map((p) => p.fileSha256))
      : u.pages[0].fileSha256;
    const anyNeedsPwd = u.pages.some((p) => p.needsPassword);
    const anyWrongPwd = u.pages.some((p) => p.hadWrongPassword);
    const anyProtected = u.pages.some((p) => p.isPasswordProtected);

    return {
      ...u,
      unitBytes,
      unitPages,
      unitSha256,
      anyNeedsPwd,
      anyWrongPwd,
      anyProtected,
    };
  });

  // Check duplicate hashes within the same batch
  const batchHashSeen = new Set();
  for (const u of preparedUnits) {
    if (batchHashSeen.has(u.unitSha256)) {
      throw new StatementUploadServiceError(
        'DUPLICATE_STATEMENT_FILE',
        `Duplicate statement detected in upload batch: "${u.label}".`,
        409
      );
    }
    batchHashSeen.add(u.unitSha256);
  }

  // Check duplicate hashes against existing statements owned by this user
  const existingDup = await pool.query(
    `SELECT id, original_filename, file_sha256
     FROM statement_files
     WHERE user_id = $1 AND file_sha256 = ANY($2::char(64)[]);`,
    [userId, Array.from(batchHashSeen)]
  );
  if (existingDup.rows.length > 0) {
    throw new StatementUploadServiceError(
      'DUPLICATE_STATEMENT_FILE',
      `This statement has already been uploaded ("${existingDup.rows[0].original_filename}").`,
      409,
      { existingStatementId: existingDup.rows[0].id }
    );
  }

  // 1. Create real import_jobs row in 'queued' state
  const retentionHours = getRetentionHours();
  const jobInsert = await pool.query(
    `INSERT INTO import_jobs (
       user_id, bank_account_id, status, total_statements, total_pages, total_bytes
     )
     VALUES ($1, $2, 'queued', $3, $4, $5)
     RETURNING *;`,
    [userId, bankAccount ? bankAccount.id : null, preparedUnits.length, totalPages, totalBytes]
  );
  let jobRow = jobInsert.rows[0];

  // 2. Transition job to 'processing'
  const procRes = await pool.query(
    `UPDATE import_jobs
     SET status = 'processing', started_at = NOW()
     WHERE id = $1 AND user_id = $2
     RETURNING *;`,
    [jobRow.id, userId]
  );
  jobRow = procRes.rows[0];

  const storedFilesForRollback = [];
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const createdStatements = [];
    let processedCount = 0;
    let awaitingPasswordCount = 0;

    for (const unit of preparedUnits) {
      const statementStatus = unit.anyNeedsPwd ? 'needs_password' : 'uploaded';
      const errorCode = unit.anyWrongPwd
        ? 'INVALID_PDF_PASSWORD'
        : unit.anyNeedsPwd
        ? 'PASSWORD_REQUIRED'
        : null;
      const errorMessage = unit.anyWrongPwd
        ? 'Incorrect PDF password provided. Enter the correct password to unlock.'
        : unit.anyNeedsPwd
        ? 'PDF is password-protected. Enter the PDF password to unlock.'
        : null;

      let primaryStorage = null;
      const storedPages = [];

      // Encrypt every constituent page/file to external AES-256-GCM storage
      for (let i = 0; i < unit.pages.length; i++) {
        const page = unit.pages[i];
        const encrypted = encryptAndStoreBuffer({
          userId,
          buffer: page.buffer,
          retentionHours,
        });
        storedFilesForRollback.push(encrypted.storageRelPath);
        storedPages.push({ page, encrypted, pageNumber: i + 1 });
        if (!unit.isPhotoGroup && i === 0) {
          primaryStorage = encrypted;
        }
      }

      const stmtFileFormat = unit.isPhotoGroup ? 'photo_group' : unit.pages[0].format;
      const stmtMime = unit.isPhotoGroup ? 'multipart/mixed' : unit.pages[0].mimeType;
      const stmtExpiresAt = primaryStorage
        ? primaryStorage.expiresAt
        : storedPages[0].encrypted.expiresAt;

      const stmtInsert = await client.query(
        `INSERT INTO statement_files (
           user_id, import_job_id, bank_account_id, original_filename,
           file_format, mime_type, file_size_bytes, page_count, file_sha256,
           is_password_protected, bank_name, account_last4,
           status, error_code, error_message,
           storage_rel_path, encryption_iv, encryption_tag, expires_at
         )
         VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8, $9,
           $10, $11, $12,
           $13, $14, $15,
           $16, $17, $18, $19
         )
         RETURNING *;`,
        [
          userId,
          jobRow.id,
          bankAccount ? bankAccount.id : null,
          unit.label,
          stmtFileFormat,
          stmtMime,
          unit.unitBytes,
          unit.unitPages,
          unit.unitSha256,
          unit.anyProtected,
          bankAccount ? bankAccount.bankName : null,
          bankAccount ? bankAccount.accountLast4 : null,
          statementStatus,
          errorCode,
          errorMessage,
          primaryStorage ? primaryStorage.storageRelPath : null,
          primaryStorage ? primaryStorage.encryptionIvHex : null,
          primaryStorage ? primaryStorage.encryptionTagHex : null,
          stmtExpiresAt,
        ]
      );
      const stmtRow = stmtInsert.rows[0];

      const insertedPageRows = [];
      for (const sp of storedPages) {
        const pageIns = await client.query(
          `INSERT INTO statement_pages (
             statement_file_id, user_id, page_number, original_filename,
             file_format, mime_type, file_size_bytes, file_sha256,
             storage_rel_path, encryption_iv, encryption_tag, expires_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           RETURNING *;`,
          [
            stmtRow.id,
            userId,
            sp.pageNumber,
            sp.page.originalFilename,
            sp.page.format,
            sp.page.mimeType,
            sp.page.fileSizeBytes,
            sp.page.fileSha256,
            sp.encrypted.storageRelPath,
            sp.encrypted.encryptionIvHex,
            sp.encrypted.encryptionTagHex,
            sp.encrypted.expiresAt,
          ]
        );
        insertedPageRows.push(pageIns.rows[0]);
      }

      if (statementStatus === 'needs_password') {
        awaitingPasswordCount++;
      } else {
        processedCount++;
        const unlockedPwd = unit.pages.find((p) => p._ephemeralPassword)?._ephemeralPassword;
        if (unit.anyProtected && unlockedPwd) {
          setInMemoryPdfPassword(userId, stmtRow.id, unlockedPwd);
        }
      }

      createdStatements.push(formatPublicStatement(stmtRow, insertedPageRows));
    }

    const finalJobStatus = awaitingPasswordCount > 0 ? 'awaiting_password' : 'uploaded';
    const lastErrorCode = awaitingPasswordCount > 0 ? 'PASSWORD_REQUIRED' : null;
    const lastErrorMessage =
      awaitingPasswordCount > 0
        ? `${awaitingPasswordCount} PDF statement(s) require a password to unlock.`
        : null;

    const finalJobRes = await client.query(
      `UPDATE import_jobs
       SET status = $3::varchar,
           processed_statements = $4,
           failed_statements = 0,
           last_error_code = $5,
           last_error_message = $6,
           completed_at = CASE WHEN $3::varchar = 'uploaded' THEN NOW() ELSE NULL END
       WHERE id = $1 AND user_id = $2
       RETURNING *;`,
      [jobRow.id, userId, finalJobStatus, processedCount, lastErrorCode, lastErrorMessage]
    );
    jobRow = finalJobRes.rows[0];

    await client.query('COMMIT');

    return {
      extractionAvailable: true,
      retentionHours,
      job: formatPublicJob(jobRow, createdStatements),
      statements: createdStatements,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    for (const relPath of storedFilesForRollback) {
      deleteStoredFile(relPath);
    }

    const errCode = err.code === '23505' ? 'DUPLICATE_STATEMENT_FILE' : err.code || 'UPLOAD_FAILED';
    const errMessage =
      err.code === '23505'
        ? 'This statement has already been uploaded.'
        : err.message || 'Statement upload failed.';

    await pool
      .query(
        `UPDATE import_jobs
         SET status = 'failed',
             failed_statements = total_statements,
             last_error_code = $3,
             last_error_message = $4::varchar,
             error_summary = $4::text,
             completed_at = NOW()
         WHERE id = $1 AND user_id = $2;`,
        [jobRow.id, userId, String(errCode).slice(0, 64), String(errMessage).slice(0, 255)]
      )
      .catch(() => {});

    if (err.code === '23505') {
      throw new StatementUploadServiceError(
        'DUPLICATE_STATEMENT_FILE',
        'This statement has already been uploaded.',
        409
      );
    }
    throw err;
  } finally {
    client.release();
  }
}

async function listUserStatements(userId) {
  await purgeExpiredStatementFiles(pool);

  const stmtRes = await pool.query(
    `SELECT *
     FROM statement_files
     WHERE user_id = $1
     ORDER BY created_at DESC;`,
    [userId]
  );

  if (stmtRes.rows.length === 0) {
    return [];
  }

  const stmtIds = stmtRes.rows.map((r) => r.id);
  const pagesRes = await pool.query(
    `SELECT *
     FROM statement_pages
     WHERE user_id = $1 AND statement_file_id = ANY($2::uuid[])
     ORDER BY page_number ASC;`,
    [userId, stmtIds]
  );

  const pagesByStmt = new Map();
  for (const p of pagesRes.rows) {
    if (!pagesByStmt.has(p.statement_file_id)) pagesByStmt.set(p.statement_file_id, []);
    pagesByStmt.get(p.statement_file_id).push(p);
  }

  const countsByStmt = await getStatementRowCountsFromSql(pool, userId, stmtIds);

  return stmtRes.rows.map((row) =>
    formatPublicStatement(row, pagesByStmt.get(row.id) || [], countsByStmt.get(row.id))
  );
}

async function getUserStatementById(userId, statementId) {
  const validId = assertValidUuid(statementId, 'statement ID');
  await purgeExpiredStatementFiles(pool);

  const stmtRes = await pool.query(
    `SELECT *
     FROM statement_files
     WHERE id = $1 AND user_id = $2;`,
    [validId, userId]
  );
  if (stmtRes.rows.length === 0) {
    throw new StatementUploadServiceError('STATEMENT_NOT_FOUND', 'Statement not found.', 404);
  }

  const pagesRes = await pool.query(
    `SELECT *
     FROM statement_pages
     WHERE statement_file_id = $1 AND user_id = $2
     ORDER BY page_number ASC;`,
    [validId, userId]
  );

  const counts = await getStatementRowCountsFromSql(pool, userId, validId);
  return formatPublicStatement(stmtRes.rows[0], pagesRes.rows, counts);
}

async function getImportJobForUser(userId, jobId) {
  const validJobId = assertValidUuid(jobId, 'job ID');
  await purgeExpiredStatementFiles(pool);

  const jobRes = await pool.query(
    `SELECT *
     FROM import_jobs
     WHERE id = $1 AND user_id = $2;`,
    [validJobId, userId]
  );
  if (jobRes.rows.length === 0) {
    throw new StatementUploadServiceError('IMPORT_JOB_NOT_FOUND', 'Import job not found.', 404);
  }

  const stmtRes = await pool.query(
    `SELECT *
     FROM statement_files
     WHERE import_job_id = $1 AND user_id = $2
     ORDER BY created_at ASC;`,
    [validJobId, userId]
  );

  const stmtIds = stmtRes.rows.map((r) => r.id);
  const pagesByStmt = new Map();
  let countsByStmt = new Map();
  if (stmtIds.length > 0) {
    const pagesRes = await pool.query(
      `SELECT *
       FROM statement_pages
       WHERE user_id = $1 AND statement_file_id = ANY($2::uuid[])
       ORDER BY page_number ASC;`,
      [userId, stmtIds]
    );
    for (const p of pagesRes.rows) {
      if (!pagesByStmt.has(p.statement_file_id)) pagesByStmt.set(p.statement_file_id, []);
      pagesByStmt.get(p.statement_file_id).push(p);
    }
    countsByStmt = await getStatementRowCountsFromSql(pool, userId, stmtIds);
  }

  const statements = stmtRes.rows.map((s) =>
    formatPublicStatement(s, pagesByStmt.get(s.id) || [], countsByStmt.get(s.id))
  );
  return formatPublicJob(jobRes.rows[0], statements);
}

async function recalculateParentJobStatus(clientOrPool, userId, jobId) {
  return recalculateImportJobForExtraction(clientOrPool, userId, jobId);
}

async function unlockStatementWithPassword(userId, statementId, password) {
  const validId = assertValidUuid(statementId, 'statement ID');
  if (typeof password !== 'string' || password.length === 0) {
    throw new StatementUploadServiceError(
      'PASSWORD_REQUIRED',
      'Please enter the PDF password.',
      400
    );
  }

  await purgeExpiredStatementFiles(pool);

  const stmtRes = await pool.query(
    `SELECT *
     FROM statement_files
     WHERE id = $1 AND user_id = $2;`,
    [validId, userId]
  );
  if (stmtRes.rows.length === 0) {
    throw new StatementUploadServiceError('STATEMENT_NOT_FOUND', 'Statement not found.', 404);
  }

  const stmt = stmtRes.rows[0];
  if (stmt.file_format !== 'pdf') {
    throw new StatementUploadServiceError(
      'NOT_A_PDF',
      'Only PDF statements can be unlocked with a password.',
      400
    );
  }
  if (stmt.deleted_from_storage_at || !stmt.storage_rel_path) {
    throw new StatementUploadServiceError(
      'STORAGE_FILE_EXPIRED_OR_MISSING',
      'Encrypted statement file has expired or been removed from storage. Please upload again.',
      410
    );
  }

  // Decrypt in memory only; never persist or log password
  const pdfBuffer = readAndDecryptBuffer({
    userId,
    storageRelPath: stmt.storage_rel_path,
    encryptionIvHex: stmt.encryption_iv,
    encryptionTagHex: stmt.encryption_tag,
  });

  const verification = verifyPdfPassword(pdfBuffer, password);
  if (verification.isEncrypted && !verification.unlocked) {
    await pool.query(
      `UPDATE statement_files
       SET status = 'needs_password',
           error_code = 'INVALID_PDF_PASSWORD',
           error_message = 'Incorrect PDF password.',
           updated_at = NOW()
       WHERE id = $1 AND user_id = $2;`,
      [validId, userId]
    );
    await recalculateParentJobStatus(pool, userId, stmt.import_job_id);
    throw new StatementUploadServiceError(
      'INVALID_PDF_PASSWORD',
      'Incorrect PDF password. Please check and try again.',
      422
    );
  }

  await pool.query(
    `UPDATE statement_files
     SET status = 'uploaded',
         error_code = NULL,
         error_message = NULL,
         updated_at = NOW()
     WHERE id = $1 AND user_id = $2;`,
    [validId, userId]
  );

  // Cache unlocked password strictly in process memory for immediate extraction
  setInMemoryPdfPassword(userId, validId, password);

  const updatedJob = await recalculateParentJobStatus(pool, userId, stmt.import_job_id);
  const updatedStmt = await getUserStatementById(userId, validId);
  return {
    extractionAvailable: true,
    statement: updatedStmt,
    job: formatPublicJob(updatedJob, [updatedStmt]),
  };
}

async function retryImportJobForUser(userId, jobId, body = {}) {
  const validJobId = assertValidUuid(jobId, 'job ID');
  await purgeExpiredStatementFiles(pool);

  const jobRes = await pool.query(
    `SELECT *
     FROM import_jobs
     WHERE id = $1 AND user_id = $2;`,
    [validJobId, userId]
  );
  if (jobRes.rows.length === 0) {
    throw new StatementUploadServiceError('IMPORT_JOB_NOT_FOUND', 'Import job not found.', 404);
  }

  const passwordLookup = parsePasswordsInput(body);

  // Transition job to processing + increment retry_count
  await pool.query(
    `UPDATE import_jobs
     SET status = 'processing',
         retry_count = retry_count + 1,
         started_at = COALESCE(started_at, NOW()),
         completed_at = NULL,
         last_error_code = NULL,
         last_error_message = NULL
     WHERE id = $1 AND user_id = $2;`,
    [validJobId, userId]
  );

  const stmtsRes = await pool.query(
    `SELECT *
     FROM statement_files
     WHERE import_job_id = $1 AND user_id = $2
     ORDER BY created_at ASC;`,
    [validJobId, userId]
  );

  for (let i = 0; i < stmtsRes.rows.length; i++) {
    const stmt = stmtsRes.rows[i];
    const pagesRes = await pool.query(
      `SELECT *
       FROM statement_pages
       WHERE statement_file_id = $1 AND user_id = $2
       ORDER BY page_number ASC;`,
      [stmt.id, userId]
    );

    if (stmt.deleted_from_storage_at) {
      await pool.query(
        `UPDATE statement_files
         SET status = 'failed',
             error_code = 'STORAGE_FILE_EXPIRED_OR_MISSING',
             error_message = 'Encrypted statement expired from storage; please upload again.',
             updated_at = NOW()
         WHERE id = $1 AND user_id = $2;`,
        [stmt.id, userId]
      );
      continue;
    }

    try {
      const storageTargets =
        pagesRes.rows.length > 0
          ? pagesRes.rows.map((p) => ({
              rel: p.storage_rel_path,
              iv: p.encryption_iv,
              tag: p.encryption_tag,
            }))
          : [{ rel: stmt.storage_rel_path, iv: stmt.encryption_iv, tag: stmt.encryption_tag }];

      let unlockedPdf = false;
      let unlockedPdfPwd = null;
      let stillNeedsPwd = false;
      let wrongPwd = false;

      for (const t of storageTargets) {
        const decrypted = readAndDecryptBuffer({
          userId,
          storageRelPath: t.rel,
          encryptionIvHex: t.iv,
          encryptionTagHex: t.tag,
        });
        if (stmt.file_format === 'pdf' && stmt.is_password_protected) {
          const pwd = passwordLookup.forFileIndex(i, stmt.original_filename) || body.passwords?.[stmt.id];
          const res = verifyPdfPassword(decrypted, pwd);
          if (res.isEncrypted && !res.unlocked) {
            stillNeedsPwd = true;
            if (pwd) wrongPwd = true;
          } else {
            unlockedPdf = true;
            if (pwd) unlockedPdfPwd = pwd;
          }
        }
      }

      if (stillNeedsPwd) {
        await pool.query(
          `UPDATE statement_files
           SET status = 'needs_password',
               error_code = $3,
               error_message = $4,
               updated_at = NOW()
           WHERE id = $1 AND user_id = $2;`,
          [
            stmt.id,
            userId,
            wrongPwd ? 'INVALID_PDF_PASSWORD' : 'PASSWORD_REQUIRED',
            wrongPwd
              ? 'Incorrect PDF password provided.'
              : 'PDF is password-protected. Provide password to unlock.',
          ]
        );
      } else if (unlockedPdf || stmt.status === 'failed' || stmt.status === 'uploaded') {
        if (unlockedPdf && unlockedPdfPwd) {
          setInMemoryPdfPassword(userId, stmt.id, unlockedPdfPwd);
        }
        await pool.query(
          `UPDATE statement_files
           SET status = 'uploaded',
               error_code = NULL,
               error_message = NULL,
               updated_at = NOW()
           WHERE id = $1 AND user_id = $2;`,
          [stmt.id, userId]
        );
      }
    } catch (err) {
      const errCode = err instanceof StatementStorageError ? err.code : 'RETRY_FAILED';
      const errMsg =
        err instanceof StatementStorageError
          ? err.message
          : 'Encrypted statement verification failed during retry.';
      await pool.query(
        `UPDATE statement_files
         SET status = 'failed',
             error_code = $3,
             error_message = $4,
             updated_at = NOW()
         WHERE id = $1 AND user_id = $2;`,
        [stmt.id, userId, String(errCode).slice(0, 64), String(errMsg).slice(0, 255)]
      );
    }
  }

  await recalculateParentJobStatus(pool, userId, validJobId);
  return getImportJobForUser(userId, validJobId);
}

async function deleteStatementForUser(userId, statementId) {
  const validId = assertValidUuid(statementId, 'statement ID');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const stmtRes = await client.query(
      `SELECT id, import_job_id, storage_rel_path, status, row_count_confirmed, last_posted_import_job_id
       FROM statement_files
       WHERE id = $1 AND user_id = $2
       FOR UPDATE;`,
      [validId, userId]
    );
    if (stmtRes.rows.length === 0) {
      throw new StatementUploadServiceError('STATEMENT_NOT_FOUND', 'Statement not found.', 404);
    }

    const stmt = stmtRes.rows[0];

    const postedCheckRes = await client.query(
      `SELECT
         (
           SELECT COUNT(*)::int
           FROM extracted_rows
           WHERE statement_file_id = $1
             AND user_id = $2
             AND posted_segregation_id IS NOT NULL
         ) AS posted_extracted_count,
         (
           SELECT COUNT(*)::int
           FROM segregation s
           WHERE s.user_id = $2
             AND (
               s.source_statement_id = $1
               OR s.source_extracted_row_id IN (
                 SELECT er.id
                 FROM extracted_rows er
                 WHERE er.statement_file_id = $1
                   AND er.user_id = $2
               )
             )
         ) AS posted_segregation_count;`,
      [validId, userId]
    );
    const postedExtractedCount = Number(postedCheckRes.rows[0]?.posted_extracted_count || 0);
    const postedSegregationCount = Number(postedCheckRes.rows[0]?.posted_segregation_count || 0);
    const postedRowsCount = Math.max(postedExtractedCount, postedSegregationCount);

    if (postedRowsCount > 0) {
      throw new StatementUploadServiceError(
        'STATEMENT_HAS_POSTED_ROWS',
        'This statement was posted to your ledger. Undo the import first, then delete it.',
        409,
        {
          postedRowsCount,
          canUndo: true,
          lastPostedImportJobId: stmt.last_posted_import_job_id || null,
        }
      );
    }

    const pagesRes = await client.query(
      `SELECT storage_rel_path
       FROM statement_pages
       WHERE statement_file_id = $1 AND user_id = $2;`,
      [validId, userId]
    );

    const pathsToDelete = new Set();
    if (stmt.storage_rel_path) pathsToDelete.add(stmt.storage_rel_path);
    for (const p of pagesRes.rows) {
      if (p.storage_rel_path) pathsToDelete.add(p.storage_rel_path);
    }

    await client.query(`DELETE FROM statement_files WHERE id = $1 AND user_id = $2;`, [
      validId,
      userId,
    ]);

    await client.query('COMMIT');

    clearInMemoryPdfPassword(userId, validId);
    for (const rel of pathsToDelete) {
      deleteStoredFile(rel);
    }

    return { deletedId: validId };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  StatementUploadServiceError,
  StatementValidationError,
  StatementStorageError,
  listBankAccounts,
  createOrGetBankAccount,
  processStatementUpload,
  listUserStatements,
  getUserStatementById,
  getImportJobForUser,
  unlockStatementWithPassword,
  retryImportJobForUser,
  deleteStatementForUser,
};
