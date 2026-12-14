const express = require('express');
const multer = require('multer');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const authenticate = require('../middleware/authenticate');
const {
  MAX_FILE_BYTES,
  MAX_BATCH_PAGES,
} = require('../services/statementFileValidation.service');
const {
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
} = require('../services/statementUpload.service');
const {
  StatementExtractionServiceError,
  extractStatementForUser,
  getStatementPreviewForUser,
} = require('../services/statementExtraction.service');
const {
  StatementClassificationError,
  classifyStatementForUser,
  updateExtractedRowClassificationForUser,
  bulkUpdateExtractedRowsForUser,
  respondToRecurringSeriesForUser,
  toggleCreditCardStatementsUploadedForUser,
  listUserCategoryRules,
  deleteUserCategoryRule,
} = require('../services/statementClassification.service');
const {
  StatementPostingError,
  getPostingPreviewForUser,
  postStatementToLedgerForUser,
  getUndoPreviewForUser,
  undoStatementImportForUser,
} = require('../services/statementPosting.service');

function handleRouteError(res, err) {
  if (
    err instanceof StatementUploadServiceError ||
    err instanceof StatementValidationError ||
    err instanceof StatementStorageError ||
    err instanceof StatementExtractionServiceError ||
    err instanceof StatementClassificationError ||
    err instanceof StatementPostingError
  ) {
    return res.status(err.status || 400).json({
      success: false,
      error: err.code,
      message: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
  }
  console.error('[STS FINTECH STATEMENTS] Unexpected route error:', err.message);
  return res.status(500).json({
    success: false,
    error: 'INTERNAL_SERVER_ERROR',
    message: 'An unexpected error occurred while processing statement request.',
  });
}

function createUploadRateLimiter(maxPerWindow = 40) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    max: maxPerWindow,
    skip: (req) => req.method === 'OPTIONS',
    keyGenerator: (req) => (req.user?.id ? `user:${req.user.id}` : ipKeyGenerator(req.ip || '127.0.0.1')),
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      error: 'UPLOAD_RATE_LIMIT_EXCEEDED',
      message: 'Too many statement upload or unlock requests. Please try again later.',
    },
  });
}

function isStatementAutoPostingEnabled() {
  return String(process.env.ENABLE_STATEMENT_AUTO_POSTING || '').trim().toLowerCase() === 'true';
}

function createStatementActionRateLimiter(maxPerWindow = 300) {
  return rateLimit({
    windowMs: 60 * 1000,
    max: maxPerWindow,
    skip: (req) => req.method === 'OPTIONS',
    keyGenerator: (req) => (req.user?.id ? `user:${req.user.id}` : ipKeyGenerator(req.ip || '127.0.0.1')),
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      error: 'STATEMENT_ACTION_RATE_LIMIT_EXCEEDED',
      message: 'Too many statement review requests. Please wait a moment and try again.',
    },
  });
}

function createBankAccountsRouter() {
  const router = express.Router();
  router.use(authenticate);

  router.get('/', async (req, res) => {
    try {
      const accounts = await listBankAccounts(req.user.id);
      return res.status(200).json({
        success: true,
        count: accounts.length,
        data: accounts,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  router.post('/', async (req, res) => {
    try {
      const { account, created } = await createOrGetBankAccount(req.user.id, req.body || {});
      return res.status(created ? 201 : 200).json({
        success: true,
        data: account,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  return router;
}

function createStatementsRouter({ uploadMaxPerWindow = 40, actionMaxPerWindow = 300 } = {}) {
  const router = express.Router();
  router.use(authenticate);

  const uploadLimiter = createUploadRateLimiter(uploadMaxPerWindow);
  const actionLimiter = createStatementActionRateLimiter(actionMaxPerWindow);

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: MAX_FILE_BYTES,
      files: MAX_BATCH_PAGES,
      fields: 32,
      parts: MAX_BATCH_PAGES + 32,
    },
  });

  const handleUploadMiddleware = (req, res, next) => {
    upload.array('files', MAX_BATCH_PAGES)(req, res, (err) => {
      if (!err) return next();
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({
            success: false,
            error: 'FILE_TOO_LARGE',
            message: `Each file must be at most ${MAX_FILE_BYTES / (1024 * 1024)} MB.`,
          });
        }
        if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_PART_COUNT') {
          return res.status(400).json({
            success: false,
            error: 'TOO_MANY_PAGES',
            message: `Batch cannot exceed ${MAX_BATCH_PAGES} files/pages.`,
          });
        }
        return res.status(400).json({
          success: false,
          error: err.code || 'MULTIPART_ERROR',
          message: err.message,
        });
      }
      return handleRouteError(res, err);
    });
  };

  // POST /api/statements/upload
  router.post('/upload', uploadLimiter, handleUploadMiddleware, async (req, res) => {
    try {
      const result = await processStatementUpload({
        userId: req.user.id,
        files: req.files || [],
        body: req.body || {},
      });

      return res.status(202).json({
        success: true,
        extractionAvailable: true,
        message: 'Statements encrypted and uploaded. Ready for deterministic extraction (CSV, XLS, XLSX, digital PDF).',
        retentionHours: result.retentionHours,
        job: result.job,
        statements: result.statements,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // GET /api/statements
  router.get('/', async (req, res) => {
    try {
      const statements = await listUserStatements(req.user.id);
      return res.status(200).json({
        success: true,
        extractionAvailable: true,
        count: statements.length,
        data: statements,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // GET /api/statements/jobs/:jobId
  router.get('/jobs/:jobId', async (req, res) => {
    try {
      const job = await getImportJobForUser(req.user.id, req.params.jobId);
      return res.status(200).json({
        success: true,
        extractionAvailable: true,
        data: job,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // POST /api/statements/jobs/:jobId/retry
  router.post('/jobs/:jobId/retry', uploadLimiter, async (req, res) => {
    try {
      const job = await retryImportJobForUser(req.user.id, req.params.jobId, req.body || {});
      return res.status(200).json({
        success: true,
        extractionAvailable: true,
        message: 'Import job re-verified. Ready for extraction.',
        data: job,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // POST /api/statements/:id/unlock
  router.post('/:id/unlock', uploadLimiter, async (req, res) => {
    try {
      const password = req.body ? req.body.password : undefined;
      const result = await unlockStatementWithPassword(req.user.id, req.params.id, password);
      return res.status(200).json({
        success: true,
        extractionAvailable: true,
        message: 'PDF unlocked and stored securely. Ready for extraction.',
        data: result,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // POST /api/statements/:id/extract (Phase 3A - Local deterministic extraction only, read-only preview)
  router.post('/:id/extract', actionLimiter, async (req, res) => {
    try {
      const password = req.body ? req.body.password : undefined;
      const result = await extractStatementForUser(req.user.id, req.params.id, { password });
      return res.status(200).json({
        success: true,
        extractionAvailable: true,
        ledgerPosted: false,
        classificationAvailable: false,
        ...result,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // GET /api/statements/:id/preview (Phase 3A/4A - Read-only extracted & classified preview)
  router.get('/:id/preview', async (req, res) => {
    try {
      const preview = await getStatementPreviewForUser(req.user.id, req.params.id);
      return res.status(200).json({
        success: true,
        data: preview,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // POST /api/statements/:id/classify (Phase 4A - Deterministic local classification, NO segregation write)
  router.post('/:id/classify', actionLimiter, async (req, res) => {
    try {
      const preview = await classifyStatementForUser(req.user.id, req.params.id);
      const autoPostingEnabled = isStatementAutoPostingEnabled();
      let autoPost = { enabled: autoPostingEnabled, posted: false, reason: null };
      let responsePreview = preview;

      if (autoPostingEnabled) {
        const postingPreview = await getPostingPreviewForUser(req.user.id, req.params.id);
        const safeToPostAutomatically =
          postingPreview.canPost === true &&
          postingPreview.reconciliationStatus === 'verified' &&
          postingPreview.rowsToPostCount > 0 &&
          postingPreview.unresolvedReviewCount === 0 &&
          postingPreview.skippedReviewCount === 0 &&
          (postingPreview.potentialManualDuplicates || []).length === 0;

        if (safeToPostAutomatically) {
          const posted = await postStatementToLedgerForUser(req.user.id, req.params.id);
          autoPost = {
            enabled: true,
            posted: true,
            rowsPosted: posted.rowsPosted,
            message: `Automatically posted ${posted.rowsPosted} verified transaction(s) to your ledger.`,
          };
          responsePreview = await getStatementPreviewForUser(req.user.id, req.params.id);
        } else {
          autoPost.reason = postingPreview.reconciliationStatus !== 'verified'
            ? 'Statement needs verified reconciliation; it remains in review.'
            : postingPreview.unresolvedReviewCount > 0 || postingPreview.skippedReviewCount > 0
            ? 'One or more rows need user review; the statement remains in review.'
            : (postingPreview.potentialManualDuplicates || []).length > 0
            ? 'Possible matches to manual ledger entries need review; the statement remains in review.'
            : !postingPreview.ledgerPostingEnabled
            ? 'Ledger posting is disabled; the statement remains in review.'
            : 'The statement is not eligible for automatic posting and remains in review.';
        }
      }

      return res.status(200).json({
        success: true,
        ledgerPosted: autoPost.posted,
        classificationAvailable: true,
        autoPost,
        message: autoPost.posted
          ? autoPost.message
          : 'Statement classified deterministically; it remains in review and the ledger was not modified.',
        preview: responsePreview,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // PATCH /api/statements/:id/rows/bulk-action (Bulk confirm / skip all or filtered rows in 1 request)
  router.patch('/:id/rows/bulk-action', actionLimiter, async (req, res) => {
    try {
      const result = await bulkUpdateExtractedRowsForUser(
        req.user.id,
        req.params.id,
        req.body || {}
      );
      return res.status(200).json({
        success: true,
        ledgerPosted: false,
        message:
          result.action === 'confirm'
            ? `Confirmed ${result.updatedCount} extracted row(s) for review.`
            : `Skipped ${result.updatedCount} extracted row(s).`,
        ...result,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // PATCH /api/statements/:id/rows/:rowId (Phase 4A - Inline edit + confirmed Apply-to-similar rule)
  router.patch('/:id/rows/:rowId', actionLimiter, async (req, res) => {
    try {
      const result = await updateExtractedRowClassificationForUser(
        req.user.id,
        req.params.id,
        req.params.rowId,
        req.body || {}
      );
      return res.status(200).json({
        success: true,
        ledgerPosted: false,
        message: result.savedRule
          ? `Row updated and rule applied to ${result.updatedSimilarCount} similar row(s).`
          : 'Row classification updated for review.',
        ...result,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // PATCH /api/statements/:id/credit-cards/:cardKey (Phase 4A - Per-card CC statement uploaded toggle)
  router.patch('/:id/credit-cards/:cardKey', actionLimiter, async (req, res) => {
    try {
      const result = await toggleCreditCardStatementsUploadedForUser(
        req.user.id,
        req.params.id,
        req.params.cardKey,
        req.body || {}
      );
      return res.status(200).json({
        success: true,
        ledgerPosted: false,
        message: result.card.statementsUploaded
          ? `${result.card.cardLabel}: marked card statements uploaded (neutral CC bill payment).`
          : `${result.card.cardLabel}: marked card statements not uploaded (counted as Expense).`,
        ...result,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // POST /api/statements/recurring-series/:seriesId/confirm
  router.post('/recurring-series/:seriesId/confirm', actionLimiter, async (req, res) => {
    try {
      const result = await respondToRecurringSeriesForUser(req.user.id, req.params.seriesId, 'confirm');
      return res.status(200).json({
        success: true,
        ledgerPosted: false,
        message: 'Recurring series confirmed.',
        ...result,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // POST /api/statements/recurring-series/:seriesId/reject
  router.post('/recurring-series/:seriesId/reject', actionLimiter, async (req, res) => {
    try {
      const result = await respondToRecurringSeriesForUser(req.user.id, req.params.seriesId, 'reject');
      return res.status(200).json({
        success: true,
        ledgerPosted: false,
        message: 'Recurring series rejected.',
        ...result,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // GET /api/statements/:id/post-preview (Phase 4B - Read-only dry-run monthly preview)
  router.get('/:id/post-preview', async (req, res) => {
    try {
      const preview = await getPostingPreviewForUser(req.user.id, req.params.id);
      return res.status(200).json({
        success: true,
        data: preview,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // POST /api/statements/:id/post (Phase 4B - Atomic all-or-nothing posting to segregation)
  router.post('/:id/post', actionLimiter, async (req, res) => {
    try {
      const acknowledgeChainVerified = req.body?.acknowledgeChainVerified === true;
      const allowMismatch = req.body?.allowMismatch === true || req.body?.force === true;
      const result = await postStatementToLedgerForUser(req.user.id, req.params.id, {
        acknowledgeChainVerified,
        allowMismatch,
      });
      return res.status(200).json({
        success: true,
        ledgerPosted: true,
        message: result.alreadyPosted
          ? 'Statement already posted (0 new rows added).'
          : result.rowsPosted === 0
          ? `0 new rows posted (${result.rowsSkippedDuplicate} duplicate row(s) skipped).`
          : `Posted - ${result.rowsPosted} row(s) added to ledger.`,
        data: result,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // GET /api/statements/:id/undo-preview (Phase 4B - Impact preview before Undo)
  router.get('/:id/undo-preview', async (req, res) => {
    try {
      const preview = await getUndoPreviewForUser(req.user.id, req.params.id, {
        importJobId: req.query?.importJobId || null,
      });
      return res.status(200).json({
        success: true,
        data: preview,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // POST /api/statements/:id/undo & POST /api/statements/:id/undo-import
  router.post(['/:id/undo', '/:id/undo-import'], actionLimiter, async (req, res) => {
    try {
      const isAlias = req.path.endsWith('/undo-import');
      const confirm =
        isAlias && req.body?.confirm === undefined
          ? true
          : req.body?.confirm === true;
      const result = await undoStatementImportForUser(req.user.id, req.params.id, {
        confirm,
        importJobId: req.body?.importJobId || null,
      });
      return res.status(200).json({
        success: true,
        ledgerPosted: false,
        message: `Undid import: removed ${result.rowsRemoved} row(s).`,
        data: result,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // GET /api/statements/rules (Phase 4C - List saved user category rules)
  router.get('/rules', async (req, res) => {
    try {
      const rules = await listUserCategoryRules(req.user.id);
      return res.status(200).json({
        success: true,
        count: rules.length,
        data: rules,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // DELETE /api/statements/rules/:ruleId (Phase 4C - Delete rule & revert rule-only rows to Uncategorised)
  router.delete('/rules/:ruleId', actionLimiter, async (req, res) => {
    try {
      const result = await deleteUserCategoryRule(req.user.id, req.params.ruleId);
      return res.status(200).json({
        success: true,
        ledgerPosted: false,
        message: `Rule deleted (${result.revertedRowCount} row(s) returned to Uncategorised).`,
        data: result,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // GET /api/statements/:id
  router.get('/:id', async (req, res) => {
    try {
      const statement = await getUserStatementById(req.user.id, req.params.id);
      return res.status(200).json({
        success: true,
        extractionAvailable: true,
        data: statement,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  // DELETE /api/statements/:id
  router.delete('/:id', async (req, res) => {
    try {
      const result = await deleteStatementForUser(req.user.id, req.params.id);
      return res.status(200).json({
        success: true,
        message: 'Encrypted statement deleted.',
        data: result,
      });
    } catch (err) {
      return handleRouteError(res, err);
    }
  });

  return router;
}

const statementsRouter = createStatementsRouter();
const bankAccountsRouter = createBankAccountsRouter();

module.exports = statementsRouter;
module.exports.createStatementsRouter = createStatementsRouter;
module.exports.createBankAccountsRouter = createBankAccountsRouter;
module.exports.bankAccountsRouter = bankAccountsRouter;
