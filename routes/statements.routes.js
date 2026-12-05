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

function handleRouteError(res, err) {
  if (
    err instanceof StatementUploadServiceError ||
    err instanceof StatementValidationError ||
    err instanceof StatementStorageError ||
    err instanceof StatementExtractionServiceError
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

function createStatementsRouter({ uploadMaxPerWindow = 40 } = {}) {
  const router = express.Router();
  router.use(authenticate);

  const uploadLimiter = createUploadRateLimiter(uploadMaxPerWindow);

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
  router.post('/:id/extract', uploadLimiter, async (req, res) => {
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

  // GET /api/statements/:id/preview (Phase 3A - Read-only extracted rows & verification checks)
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
