require('dotenv').config();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const pool = require('./db');

const { sessionMiddleware } = require('./config/session');
const { csrfProtection } = require('./middleware/csrf');
const authenticate = require('./middleware/authenticate');
const authRoutes = require('./routes/auth.routes');
const splitsRoutes = require('./routes/splits.routes');
const aiRoutes = require('./routes/ai.routes');
const aiMicroserviceRoutes = require('./routes/aiMicroservice.routes');
const statementsRoutes = require('./routes/statements.routes');
const { bankAccountsRouter } = require('./routes/statements.routes');
const {
  isStorageConfigured,
  purgeExpiredStatementFiles,
} = require('./services/statementStorage.service');
const {
  getIstTodayString,
  getIstCurrentTimeString,
  formatCalendarDate,
  extractNormalizedTime,
  normalizeCalendarDateInput,
} = require('./utils/istDate');
const { LINKED_REFUNDS_CTE } = require('./utils/ledgerTotals');
const whatsappRoutes = require('./routes/whatsapp.routes');

const isDatabaseConfigured = Boolean(process.env.DATABASE_URL);

// In-memory goal wallets store for memory-backed operation when DATABASE_URL is not provided or offline
const inMemoryGoalWallets = [];

const query = async (text, params = []) => {
  if (isDatabaseConfigured && pool) {
    try {
      return await pool.query(text, params);
    } catch (err) {
      const isConnErr =
        err.code === 'ECONNREFUSED' ||
        err.code === 'ENOTFOUND' ||
        (err.errors && err.errors.some((e) => e.code === 'ECONNREFUSED')) ||
        err.message?.includes('ECONNREFUSED');
      if (!isConnErr) throw err;
      console.warn('[STS FINTECH] Database connection unavailable; utilizing in-memory wallet store.');
    }
  }

  // Handle in-memory query simulation for wallets when database is unavailable or not configured
  const sql = (typeof text === 'string' ? text : text?.text || '').toLowerCase();

  // Check DELETE first
  if (sql.includes('delete from goal_wallets') || sql.includes('delete from wallets')) {
    const id = params[0];
    const idx = inMemoryGoalWallets.findIndex((w) => String(w.id) === String(id));
    if (idx !== -1) inMemoryGoalWallets.splice(idx, 1);
    return { rows: [{ id }] };
  }

  // Check UPDATE second
  if (sql.includes('update goal_wallets') || sql.includes('update wallets')) {
    const amount = parseFloat(params[0]) || 0;
    const id = params[1];
    const item = inMemoryGoalWallets.find((w) => String(w.id) === String(id));
    if (item) {
      item.saved_amount = (parseFloat(item.saved_amount) || 0) + amount;
      if (item.saved_amount >= item.target_amount) {
        item.status = 'target_met';
      }
      return { rows: [item] };
    }
    return { rows: [] };
  }

  // Check SELECT third
  if (sql.includes('from goal_wallets') || sql.includes('from wallets')) {
    if (sql.includes('where id =')) {
      const id = params[0];
      const found = inMemoryGoalWallets.find((w) => String(w.id) === String(id));
      return { rows: found ? [found] : [] };
    }
    return { rows: [...inMemoryGoalWallets] };
  }

  return { rows: [] };
};

const app = express();
const PORT = process.env.PORT || 5000;

const COMPANY_NAME = 'STS FINTECH PRIVATE LIMITED';

const isProduction = process.env.NODE_ENV === 'production';

// Trust reverse proxy (Render, Heroku, Cloudflare) so client IP, Secure cookies and protocol detection work correctly
app.set('trust proxy', 1);

// Frontend origin allowlist configuration
// Supports CORS_ORIGIN, CLIENT_URLS / CLIENT_URL, stsfintech.in domains, Vercel, and local dev ports
const parseOrigins = (value = '') =>
  value
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);

const envOrigins = [
  ...parseOrigins(process.env.CORS_ORIGIN || ''),
  ...parseOrigins(process.env.CLIENT_URLS || ''),
  ...parseOrigins(process.env.CLIENT_URL || ''),
];

const allowedOrigins = Array.from(
  new Set([
    'https://stsfintech.in',
    'https://www.stsfintech.in',
    'https://expense-track-seven-smoky.vercel.app',
    'http://localhost:5173',
    'http://localhost:5174',
    'http://localhost:3000',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:5174',
    'http://127.0.0.1:3000',
    ...envOrigins,
  ])
);

const isOriginAllowed = (origin) => {
  // Allow requests with no origin (like mobile apps, curl, Postman, or same-origin)
  if (!origin) return true;
  const normalizedOrigin = origin.replace(/\/+$/, '');
  // Direct match against allowlist
  if (allowedOrigins.includes(normalizedOrigin)) return true;
  // Allow all STS Fintech Vercel preview/production domains
  if (/^https:\/\/.*\.vercel\.app$/.test(normalizedOrigin)) return true;
  // In development, allow any localhost, 127.0.0.1, or local LAN/private IP port (192.168.x.x, 10.x.x.x, 172.16-31.x.x)
  if (
    !isProduction &&
    /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$/.test(normalizedOrigin)
  ) {
    return true;
  }
  return false;
};

const corsOptions = {
  origin: (origin, callback) => {
    if (isOriginAllowed(origin)) {
      return callback(null, true);
    }
    return callback(new Error(`CORS blocked for origin: ${origin}`));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-CSRF-Token',
    'X-Company-Name',
    'X-Service',
    'x-user-id',
    'X-User-Id',
    'x-user-email',
    'X-User-Email',
    'x-auth-user-id',
  ],
  optionsSuccessStatus: 204,
};

// 1. Register CORS first before ANY other middleware so preflight OPTIONS requests always succeed
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

/**
 * GET /health & GET /api/health
 * Instant, zero-DB health check registered right after CORS and before rate limiters/DB/session middleware
 */
app.get(['/health', '/api/health'], (req, res) => {
  res.status(200).json({
    ok: true,
    status: 'ok',
    timestamp: Date.now(),
  });
});

// 2. Global API rate limiter configured AFTER CORS (skips preflight OPTIONS, health/warmup, and statement review/posting routes which use user-scoped limits)
const globalApiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 1000,
  skip: (req) => {
    if (req.method === 'OPTIONS') return true;
    const reqPath = req.path || '';
    const origUrl = req.originalUrl || '';
    return (
      reqPath === '/health' ||
      reqPath === '/warmup' ||
      reqPath === '/api/health' ||
      reqPath === '/api/warmup' ||
      reqPath === '/statements' ||
      reqPath.startsWith('/statements/') ||
      origUrl.startsWith('/api/health') ||
      origUrl.startsWith('/api/warmup') ||
      origUrl.startsWith('/api/statements')
    );
  },
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, _next, options) => {
    const origin = req.headers?.origin;
    if (origin && isOriginAllowed(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin.replace(/\/+$/, ''));
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    }
    return res.status(options.statusCode || 429).json({
      success: false,
      message: 'Too many requests. Please slow down and try again shortly.',
    });
  },
});
app.use('/api', globalApiLimiter);

// 3. Security headers (disable crossOriginResourcePolicy restriction for cross-origin SPA requests)
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  })
);

app.use(express.json({ limit: '1mb' }));

// Populate req.cookies from Cookie header without requiring external middleware
const { parseCookieHeader } = require('./utils/authToken');
app.use((req, res, next) => {
  if (!req.cookies) {
    req.cookies = parseCookieHeader(req.headers?.cookie);
  }
  next();
});

/**
 * GET /api/warmup
 * Lightweight public warmup endpoint to wake both Render API and Neon PostgreSQL
 */
app.get('/api/warmup', async (req, res) => {
  let dbReady = false;
  if (isDatabaseConfigured && pool) {
    try {
      await pool.query('SELECT 1');
      dbReady = true;
    } catch (err) {
      console.warn('[STS FINTECH] Warmup DB ping warning:', err.message);
    }
  }
  return res.status(200).json({
    ok: true,
    warmed: true,
    database: isDatabaseConfigured ? (dbReady ? 'connected' : 'waking') : 'offline',
    timestamp: new Date().toISOString(),
  });
});

// Server-side PostgreSQL sessions
app.use(sessionMiddleware);

// Company Branding Header Middleware
app.use((req, res, next) => {
  res.setHeader('X-Company-Name', COMPANY_NAME);
  res.setHeader('X-Service', 'ExpenseTrack-API');
  next();
});

// Request Logger
app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  next();
});

// Company branding headers
app.use((req, res, next) => {
  res.setHeader('X-Company-Name', COMPANY_NAME);
  res.setHeader('X-Service', 'ExpenseTrack-API');
  next();
});

// CSRF protection for requests with an established session CSRF token
app.use('/api', csrfProtection);

// Authentication endpoints (/api/auth/login, /api/auth/register, /api/auth/csrf, /api/auth/me, /api/auth/logout)
app.use('/api/auth', authRoutes);

// Split & Collect persistent group APIs
app.use('/api/splits', splitsRoutes);
app.use('/api/rewards', splitsRoutes.rewardsRouter);

// AI Microservice internal proxy / connectivity APIs
app.use('/api/ai/microservice', aiMicroserviceRoutes);

// Financial Intelligence & Analytics APIs
app.use('/api/ai', aiRoutes);

// Bank Accounts & Encrypted Statement Upload APIs (Phase 2)
app.use('/api/bank-accounts', bankAccountsRouter);
app.use('/api/statements', statementsRoutes);

// WhatsApp QR & Reminder APIs
app.use('/api/whatsapp', whatsappRoutes);

/**
 * =========================================================================
 * PROTECTED FINANCIAL APIs
 * All routes below require valid server-side session authentication.
 * All queries are strictly scoped to req.user.id (INTEGER).
 * =========================================================================
 */

/**
 * GET /api/payments
 * Retrieve payment transactions for the authenticated user
 */
app.get('/api/payments', authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const selectQuery = `
      SELECT id, COALESCE(title, name, '') AS title, COALESCE(name, title, '') AS name, amount, status, date, user_id, created_at
      FROM payments
      WHERE user_id = $1
      ORDER BY created_at DESC;
    `;
    const result = await pool.query(selectQuery, [userId]);

    const rows = result.rows || [];
    const formattedRows = rows.map((row) => ({
      ...row,
      amount: parseFloat(row.amount) || 0,
    }));

    return res.status(200).json({
      success: true,
      count: formattedRows.length,
      data: formattedRows,
      company: COMPANY_NAME,
    });
  } catch (err) {
    console.error('Error fetching payments:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve payments',
      error: err.message,
    });
  }
});

/**
 * POST /api/payments
 * Validate and insert a new payment record assigned to the authenticated user
 */
app.post('/api/payments', authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const { title, name, amount, status = 'completed' } = req.body;
    const itemTitle = (title || name || '').trim();

    if (!itemTitle) {
      return res.status(400).json({
        success: false,
        message: 'Payment title is required and must be a non-empty string.',
      });
    }

    const numericAmount = parseFloat(amount);
    if (isNaN(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Payment amount must be a positive number greater than 0.',
      });
    }

    const insertQuery = `
      INSERT INTO payments (title, name, amount, status, user_id)
      VALUES ($1, $1, $2, $3, $4)
      RETURNING id, title, name, amount, status, user_id, created_at;
    `;

    const result = await pool.query(insertQuery, [
      itemTitle,
      numericAmount,
      (status || 'completed').toLowerCase(),
      userId,
    ]);

    const createdPayment = {
      ...result.rows[0],
      amount: parseFloat(result.rows[0].amount),
    };

    return res.status(201).json({
      success: true,
      message: 'Payment recorded successfully',
      data: createdPayment,
      company: COMPANY_NAME,
    });
  } catch (error) {
    console.error('Error creating payment:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error while creating payment',
      error: error.message,
    });
  }
});

const NEUTRAL_FLOW_TYPES = ['self_transfer', 'refund', 'investment', 'cc_bill_payment'];
const ALLOWED_SEGREGATION_TYPES = [
  'additional_income',
  'additional_expense',
  'fixed_income',
  'fixed_expense',
  'bill',
  ...NEUTRAL_FLOW_TYPES,
];
const ALLOWED_CLIENT_SOURCE_TYPES = ['manual', 'sms_parser', 'ai_assistant'];

function normalizeCashWithdrawalInput({ type, flow_type: flowType, category }) {
  const rawType = typeof type === 'string' ? type.trim().toLowerCase() : '';
  const rawFlowType = typeof flowType === 'string' ? flowType.trim().toLowerCase() : '';
  const rawCategory = typeof category === 'string' ? category.trim() : '';

  if (rawType === 'cash_withdrawal' || rawFlowType === 'cash_withdrawal') {
    return {
      normalizedType: 'additional_expense',
      normalizedCategory: rawCategory && rawCategory.toLowerCase() !== 'general' ? rawCategory : 'Cash Withdrawal',
    };
  }

  return {
    normalizedType: rawType || type,
    normalizedCategory: rawCategory || 'General',
  };
}

function deriveSegregationFlow(recordType) {
  if (NEUTRAL_FLOW_TYPES.includes(recordType)) {
    return { flowType: recordType, flowNature: 'neutral' };
  }
  switch (recordType) {
    case 'fixed_income':
      return { flowType: 'income', flowNature: 'fixed' };
    case 'additional_income':
      return { flowType: 'income', flowNature: 'additional' };
    case 'fixed_expense':
      return { flowType: 'expense', flowNature: 'fixed' };
    case 'bill':
      return { flowType: 'bill', flowNature: 'fixed' };
    case 'additional_expense':
    default:
      return { flowType: 'expense', flowNature: 'additional' };
  }
}

/**
 * GET /api/segregation & GET /api/finance-records
 * Retrieve finance segregation records for the authenticated user
 */
app.get(['/api/segregation', '/api/finance-records'], authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const rawType = Array.isArray(req.query?.type) ? req.query.type[0] : req.query?.type;
    const type = typeof rawType === 'string' && rawType.trim() !== '' ? rawType.trim() : null;

    const selectSegregation = type
      ? `SELECT s.id, s.type, s.flow_type, s.flow_nature, s.excluded_from_totals, s.source_type,
                s.source_statement_id, s.source_extracted_row_id, s.bank_account_id,
                s.import_job_id, s.refund_of_segregation_id,
                orig.category AS refund_target_category,
                orig.flow_nature AS refund_target_flow_nature,
                orig.amount AS refund_target_amount,
                s.is_user_edited, s.name, s.description, s.date, s.time, s.schedule, s.category,
                s.associated_wallet, s.wallet_id, s.amount, s.user_id, s.created_at
         FROM segregation s
         LEFT JOIN segregation orig
           ON orig.id = s.refund_of_segregation_id AND orig.user_id = s.user_id
         WHERE s.user_id = $1 AND s.type = $2
         ORDER BY s.date DESC, s.created_at DESC;`
      : `SELECT s.id, s.type, s.flow_type, s.flow_nature, s.excluded_from_totals, s.source_type,
                s.source_statement_id, s.source_extracted_row_id, s.bank_account_id,
                s.import_job_id, s.refund_of_segregation_id,
                orig.category AS refund_target_category,
                orig.flow_nature AS refund_target_flow_nature,
                orig.amount AS refund_target_amount,
                s.is_user_edited, s.name, s.description, s.date, s.time, s.schedule, s.category,
                s.associated_wallet, s.wallet_id, s.amount, s.user_id, s.created_at
         FROM segregation s
         LEFT JOIN segregation orig
           ON orig.id = s.refund_of_segregation_id AND orig.user_id = s.user_id
         WHERE s.user_id = $1
         ORDER BY s.date DESC, s.created_at DESC;`;

    const params = type ? [userId, type] : [userId];
    const result = await pool.query(selectSegregation, params);

    const rows = result.rows || [];
    const formattedRows = rows.map((row) => ({
      ...row,
      amount: parseFloat(row.amount) || 0,
      refund_target_amount:
        row.refund_target_amount !== null && row.refund_target_amount !== undefined
          ? parseFloat(row.refund_target_amount)
          : null,
      date: formatCalendarDate(row.date),
      excluded_from_totals: Boolean(row.excluded_from_totals) || NEUTRAL_FLOW_TYPES.includes(row.flow_type || row.type),
    }));

    const uniqueRows = Array.from(new Map(formattedRows.map((item) => [item.id || item.name, item])).values());

    return res.status(200).json({
      success: true,
      count: uniqueRows.length,
      data: uniqueRows,
      company: COMPANY_NAME,
    });
  } catch (err) {
    console.error('[GET /api/segregation] Unhandled segregation fetch error:', err.message, err.stack);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve finance records',
      error: err.message,
    });
  }
});

/**
 * POST /api/segregation & POST /api/finance-records
 * Create a new finance segregation record for the authenticated user
 */
app.post(['/api/segregation', '/api/finance-records'], authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const {
      type,
      flow_type,
      name,
      description = '',
      date,
      time,
      schedule = 'One-time',
      category = 'General',
      associated_wallet = 'Primary Wallet',
      amount = 0,
      source_type,
    } = req.body || {};

    const { normalizedType, normalizedCategory } = normalizeCashWithdrawalInput({
      type,
      flow_type,
      category,
    });

    const errors = [];

    if (!normalizedType || !ALLOWED_SEGREGATION_TYPES.includes(normalizedType)) {
      errors.push(`Type is required and must be one of: ${ALLOWED_SEGREGATION_TYPES.join(', ')}, cash_withdrawal.`);
    }

    if (!name || typeof name !== 'string' || name.trim().length === 0) {
      errors.push('Record name is required.');
    }

    const numericAmount = parseFloat(amount);
    if (isNaN(numericAmount) || numericAmount < 0) {
      errors.push('Amount must be a valid positive number or 0.');
    }

    if (errors.length > 0) {
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors,
      });
    }

    const dateCheck = normalizeCalendarDateInput(date);
    if (!dateCheck.valid) {
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors: [dateCheck.reason || 'Invalid transaction date.'],
      });
    }

    const cleanDate = dateCheck.date;
    const cleanTime = extractNormalizedTime(time) || (typeof time === 'string' && time.trim() ? time.trim().slice(0, 50) : null) || extractNormalizedTime(date) || getIstCurrentTimeString();
    const cleanDescription = typeof description === 'string' ? description.trim() : String(description ?? '').trim();
    const cleanSchedule = typeof schedule === 'string' && schedule.trim() ? schedule.trim() : 'One-time';
    const cleanWallet =
      typeof associated_wallet === 'string' && associated_wallet.trim() ? associated_wallet.trim() : 'Primary Wallet';
    const cleanSourceType =
      typeof source_type === 'string' && ALLOWED_CLIENT_SOURCE_TYPES.includes(source_type.trim())
        ? source_type.trim()
        : 'manual';
    const { flowType: cleanFlowType, flowNature: cleanFlowNature } = deriveSegregationFlow(normalizedType);

    const insertParams = [
      normalizedType,
      cleanFlowType,
      cleanFlowNature,
      name.trim(),
      cleanDescription,
      cleanDate,
      cleanTime,
      cleanSchedule,
      normalizedCategory,
      cleanWallet,
      numericAmount,
      userId,
      cleanSourceType,
    ];

    const insertSegregationQuery = `
      INSERT INTO segregation (type, flow_type, flow_nature, name, description, date, time, schedule, category, associated_wallet, amount, user_id, source_type)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      RETURNING id, type, flow_type, flow_nature, excluded_from_totals, source_type, is_user_edited, name, description, date, time, schedule, category, associated_wallet, amount, user_id, created_at;
    `;
    const result = await pool.query(insertSegregationQuery, insertParams);

    const createdRecord = {
      ...result.rows[0],
      amount: parseFloat(result.rows[0].amount),
      date: formatCalendarDate(result.rows[0].date),
      excluded_from_totals:
        Boolean(result.rows[0].excluded_from_totals) ||
        NEUTRAL_FLOW_TYPES.includes(result.rows[0].flow_type || result.rows[0].type),
    };

    return res.status(201).json({
      success: true,
      message: 'Finance record created successfully',
      data: createdRecord,
      company: COMPANY_NAME,
    });
  } catch (error) {
    console.error('[POST /api/segregation] Error creating segregation record:', error.message, error.stack);
    return res.status(500).json({
      success: false,
      message: 'Internal server error while creating finance record',
      error: error.message,
    });
  }
});

/**
 * PUT /api/segregation/:id & PUT /api/finance-records/:id
 * Update an existing finance record owned by the authenticated user
 */
app.put(['/api/segregation/:id', '/api/finance-records/:id'], authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const { id } = req.params;
    const recordId = parseInt(id, 10);

    if (isNaN(recordId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid record ID.',
      });
    }

    const {
      type,
      flow_type,
      name,
      description = '',
      date,
      time,
      schedule = 'One-time',
      category = 'General',
      associated_wallet = 'Primary Wallet',
      amount = 0,
    } = req.body || {};

    if (!name || typeof name !== 'string' || name.trim().length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Record name is required.',
      });
    }

    const numericAmount = parseFloat(amount);
    if (isNaN(numericAmount) || numericAmount < 0) {
      return res.status(400).json({
        success: false,
        message: 'Amount must be a valid positive number.',
      });
    }

    const hasTypeUpdate =
      (typeof type === 'string' && type.trim() !== '') ||
      (typeof flow_type === 'string' && flow_type.trim() !== '');
    const { normalizedType, normalizedCategory } = normalizeCashWithdrawalInput({
      type,
      flow_type,
      category,
    });

    if (hasTypeUpdate && !ALLOWED_SEGREGATION_TYPES.includes(normalizedType)) {
      return res.status(400).json({
        success: false,
        message: `Type must be one of: ${ALLOWED_SEGREGATION_TYPES.join(', ')}, cash_withdrawal.`,
      });
    }

    const dateCheck = normalizeCalendarDateInput(date);
    if (!dateCheck.valid) {
      return res.status(400).json({
        success: false,
        message: dateCheck.reason || 'Invalid transaction date.',
      });
    }

    const cleanDate = dateCheck.date;
    const cleanTime = extractNormalizedTime(time) || (typeof time === 'string' && time.trim() ? time.trim().slice(0, 50) : null) || extractNormalizedTime(date) || getIstCurrentTimeString();
    const cleanDescription = typeof description === 'string' ? description.trim() : String(description ?? '').trim();
    const cleanSchedule = typeof schedule === 'string' && schedule.trim() ? schedule.trim() : 'One-time';
    const cleanWallet =
      typeof associated_wallet === 'string' && associated_wallet.trim() ? associated_wallet.trim() : 'Primary Wallet';

    const updateParams = [
      name.trim(),
      cleanDescription,
      cleanDate,
      cleanTime,
      cleanSchedule,
      normalizedCategory,
      cleanWallet,
      numericAmount,
      hasTypeUpdate ? normalizedType : null,
      recordId,
      userId,
    ];

    const updateSegQuery = `
      UPDATE segregation
      SET name = $1,
          description = $2,
          date = $3,
          time = $4,
          schedule = $5,
          category = $6,
          associated_wallet = $7,
          amount = $8,
          type = COALESCE($9, type),
          is_user_edited = TRUE,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $10 AND user_id = $11
      RETURNING id, type, flow_type, flow_nature, excluded_from_totals, source_type, is_user_edited, name, description, date, time, schedule, category, associated_wallet, amount, user_id, created_at;
    `;
    const result = await pool.query(updateSegQuery, updateParams);

    if (!result.rows || result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Finance record not found.',
      });
    }

    const updatedRecord = {
      ...result.rows[0],
      amount: parseFloat(result.rows[0].amount),
      date: formatCalendarDate(result.rows[0].date),
      excluded_from_totals:
        Boolean(result.rows[0].excluded_from_totals) ||
        NEUTRAL_FLOW_TYPES.includes(result.rows[0].flow_type || result.rows[0].type),
    };

    return res.status(200).json({
      success: true,
      message: 'Finance record updated successfully',
      data: updatedRecord,
      company: COMPANY_NAME,
    });
  } catch (error) {
    console.error('[PUT /api/segregation/:id] Error updating segregation record:', error.message, error.stack);
    return res.status(500).json({
      success: false,
      message: 'Internal server error while updating finance record',
      error: error.message,
    });
  }
});

/**
 * DELETE /api/segregation/:id & DELETE /api/finance-records/:id
 * Delete a finance record owned by the authenticated user
 */
app.delete(['/api/segregation/:id', '/api/finance-records/:id'], authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const { id } = req.params;
    const recordId = parseInt(id, 10);

    if (isNaN(recordId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid record ID.',
      });
    }

    const delSeg = await pool.query('DELETE FROM segregation WHERE id = $1 AND user_id = $2 RETURNING id;', [recordId, userId]);

    if (!delSeg.rows || delSeg.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Finance record not found.',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Finance record deleted successfully',
      id: recordId,
      company: COMPANY_NAME,
    });
  } catch (error) {
    console.error('[DELETE /api/segregation/:id] Error deleting segregation record:', error.message, error.stack);
    return res.status(500).json({
      success: false,
      message: 'Internal server error while deleting finance record',
      error: error.message,
    });
  }
});

/**
 * GET /api/wallets & GET /api/goal-wallets
 * Retrieve all segregated goal wallets for the authenticated user
 */
app.get(['/api/wallets', '/api/goal-wallets'], authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const selectQuery = `
      SELECT id, name, target_amount, saved_amount, description, status, type, balance, user_id, created_at
      FROM goal_wallets
      WHERE user_id = $1
      ORDER BY created_at DESC;
    `;
    let result = await pool.query(selectQuery, [userId]);

    if (!result.rows || result.rows.length === 0) {
      const fallbackQuery = `
        SELECT id, name, COALESCE(target_amount, balance, 0) AS target_amount, COALESCE(saved_amount, balance, 0) AS saved_amount, description, status, type, balance, user_id, created_at
        FROM wallets
        WHERE user_id = $1
        ORDER BY created_at DESC;
      `;
      const fbResult = await pool.query(fallbackQuery, [userId]);
      if (fbResult.rows && fbResult.rows.length > 0) {
        result = fbResult;
      }
    }

    const rows = result.rows || [];
    const formattedRows = rows.map((row) => ({
      ...row,
      target_amount: parseFloat(row.target_amount) || parseFloat(row.balance) || 0,
      saved_amount: parseFloat(row.saved_amount) || 0,
    }));

    return res.status(200).json({
      success: true,
      count: formattedRows.length,
      data: formattedRows,
      company: COMPANY_NAME,
    });
  } catch (err) {
    console.error('Error fetching wallets:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve wallets',
      error: err.message,
    });
  }
});

/**
 * POST /api/wallets & POST /api/goal-wallets
 * Setup a new purpose target wallet assigned to the authenticated user
 */
app.post(['/api/wallets', '/api/goal-wallets'], authenticate, async (req, res) => {
  try {
    const userId = req.user.id;

    const rawName =
      req.body.name ??
      req.body.purpose ??
      req.body.purposeName ??
      req.body.itemName ??
      req.body.item_name ??
      req.body.title ??
      '';
    const cleanName = typeof rawName === 'string' ? rawName.trim() : String(rawName || '').trim();

    if (!cleanName || cleanName.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Purpose / Item name is required.',
      });
    }

    const rawTarget =
      req.body.target_amount ??
      req.body.targetAmount ??
      req.body.target_cap ??
      req.body.targetCap ??
      req.body.amount;
    const numericTarget = typeof rawTarget === 'number' ? rawTarget : parseFloat(rawTarget);

    if (rawTarget === undefined || rawTarget === null || isNaN(numericTarget) || numericTarget <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Target cap amount must be a positive number greater than 0.',
      });
    }

    const rawDescription = req.body.description ?? req.body.notes ?? req.body.descriptiveNotes ?? '';
    const cleanDescription = typeof rawDescription === 'string' ? rawDescription.trim() : String(rawDescription || '').trim();

    const rawType = req.body.type ?? req.body.category ?? 'goal';
    const cleanType = typeof rawType === 'string' && rawType.trim().length > 0 ? rawType.trim() : 'goal';

    const insertFullQuery = `
      INSERT INTO goal_wallets (name, target_amount, saved_amount, description, status, type, balance, user_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING id, name, target_amount, saved_amount, description, status, type, balance, user_id, created_at;
    `;
    const result = await pool.query(insertFullQuery, [
      cleanName,
      numericTarget,
      0.0,
      cleanDescription,
      'in_progress',
      cleanType,
      0.0,
      userId,
    ]);

    const createdWallet = {
      ...result.rows[0],
      target_amount: parseFloat(result.rows[0].target_amount) || numericTarget,
      saved_amount: parseFloat(result.rows[0].saved_amount) || 0,
    };

    return res.status(201).json({
      success: true,
      message: 'Target wallet activated successfully',
      data: createdWallet,
      company: COMPANY_NAME,
    });
  } catch (error) {
    console.error('Error creating wallet:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to create goal wallet',
      error: error.message,
    });
  }
});

/**
 * POST /api/wallets/:id/add-cash & POST /api/goal-wallets/:id/add-cash
 * Allocate cash towards an owned goal wallet
 */
app.post(['/api/wallets/:id/add-cash', '/api/goal-wallets/:id/add-cash'], authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const { id } = req.params;
    const walletId = parseInt(id, 10);

    if (isNaN(walletId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid wallet ID.',
      });
    }

    const { amount } = req.body;
    const numericAmount = parseFloat(amount);
    if (isNaN(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Cash deposit amount must be greater than 0.',
      });
    }

    // Verify wallet ownership
    const checkQuery = `
      SELECT id, name, target_amount, saved_amount, status
      FROM goal_wallets
      WHERE id = $1 AND user_id = $2;
    `;
    let checkResult = await pool.query(checkQuery, [walletId, userId]);

    if (!checkResult.rows || checkResult.rows.length === 0) {
      const checkWallets = `SELECT id, name, COALESCE(target_amount, balance, 0) AS target_amount, saved_amount, status FROM wallets WHERE id = $1 AND user_id = $2;`;
      checkResult = await pool.query(checkWallets, [walletId, userId]);
      if (!checkResult.rows || checkResult.rows.length === 0) {
        return res.status(404).json({
          success: false,
          message: 'Wallet container not found.',
        });
      }
    }

    const currentWallet = checkResult.rows[0];
    const currentSaved = parseFloat(currentWallet.saved_amount) || 0;
    const currentTarget = parseFloat(currentWallet.target_amount) || 0;
    const remaining = Math.max(0, currentTarget - currentSaved);

    if (numericAmount > remaining) {
      return res.status(400).json({
        success: false,
        message: `Deposit cannot exceed the target ceiling. Maximum remaining deposit is ₹${remaining}.`,
      });
    }

    const updateQuery = `
      UPDATE goal_wallets
      SET saved_amount = saved_amount + $1,
          status = CASE WHEN (saved_amount + $1) >= target_amount THEN 'target_met' ELSE status END
      WHERE id = $2 AND user_id = $3
      RETURNING id, name, target_amount, saved_amount, description, status, user_id, created_at;
    `;
    let result = await pool.query(updateQuery, [numericAmount, walletId, userId]);

    if (!result.rows || result.rows.length === 0) {
      const updateWalletsQuery = `
        UPDATE wallets
        SET saved_amount = saved_amount + $1,
            status = CASE WHEN (saved_amount + $1) >= target_amount THEN 'target_met' ELSE status END
        WHERE id = $2 AND user_id = $3
        RETURNING id, name, target_amount, saved_amount, description, status, user_id, created_at;
      `;
      result = await pool.query(updateWalletsQuery, [numericAmount, walletId, userId]);
    }

    if (!result.rows || result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Wallet container not found.',
      });
    }

    const updated = {
      ...result.rows[0],
      target_amount: parseFloat(result.rows[0].target_amount),
      saved_amount: parseFloat(result.rows[0].saved_amount),
    };

    return res.status(200).json({
      success: true,
      message: `Allocated ₹${numericAmount} to ${updated.name}`,
      data: updated,
    });
  } catch (error) {
    console.error('Error adding cash to goal wallet:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to allocate cash',
      error: error.message,
    });
  }
});

/**
 * DELETE /api/wallets/:id & DELETE /api/goal-wallets/:id
 * Remove an owned goal wallet
 */
app.delete(['/api/wallets/:id', '/api/goal-wallets/:id'], authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const { id } = req.params;
    const walletId = parseInt(id, 10);

    if (isNaN(walletId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid wallet ID.',
      });
    }

    const delGoal = await pool.query('DELETE FROM goal_wallets WHERE id = $1 AND user_id = $2 RETURNING id;', [walletId, userId]);
    const delWal = await pool.query('DELETE FROM wallets WHERE id = $1 AND user_id = $2 RETURNING id;', [walletId, userId]);

    if ((!delGoal.rows || delGoal.rows.length === 0) && (!delWal.rows || delWal.rows.length === 0)) {
      return res.status(404).json({
        success: false,
        message: 'Wallet container not found.',
      });
    }

    return res.status(200).json({
          success: true,
      message: 'Wallet deleted successfully',
      id: walletId,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to delete wallet',
      error: error.message,
    });
  }
});

/**
 * GET /api/dashboard/summary & GET /api/summary
 * Multi-user isolated financial summary for dashboard
 */
app.get(['/api/dashboard/summary', '/api/summary'], authenticate, async (req, res) => {
  try {
    const userId = req.user.id;

    // Total income from segregation (excludes neutral flow types)
    const incomeRes = await pool.query(
      `SELECT COALESCE(SUM(amount), 0) AS total_income
       FROM segregation
       WHERE user_id = $1
         AND COALESCE(excluded_from_totals, FALSE) = FALSE
         AND COALESCE(flow_type, 'income') = 'income'
         AND type IN ('additional_income', 'fixed_income');`,
      [userId]
    );

    // Total expense from segregation (excludes neutral flow types, NET of linked refunds)
    const expenseRes = await pool.query(
      `WITH ${LINKED_REFUNDS_CTE}
       SELECT (
         COALESCE((
           SELECT SUM(amount)
           FROM segregation
           WHERE user_id = $1
             AND COALESCE(excluded_from_totals, FALSE) = FALSE
             AND COALESCE(flow_type, 'expense') IN ('expense', 'bill')
             AND type IN ('additional_expense', 'fixed_expense', 'bill')
         ), 0)
         -
         COALESCE((
           SELECT SUM(effective_refund_amount)
           FROM linked_refunds
         ), 0)
       ) AS total_expense;`,
      [userId]
    );

    // Total saved in goal wallets
    const walletsRes = await pool.query(
      `SELECT COALESCE(SUM(saved_amount), 0) AS total_saved,
              COALESCE(SUM(target_amount), 0) AS total_target
       FROM goal_wallets
       WHERE user_id = $1;`,
      [userId]
    );

    // Total payments
    const paymentsRes = await pool.query(
      `SELECT COALESCE(SUM(amount), 0) AS total_payments
       FROM payments
       WHERE user_id = $1;`,
      [userId]
    );

    const totalIncome = parseFloat(incomeRes.rows[0].total_income) || 0;
    const totalExpense = parseFloat(expenseRes.rows[0].total_expense) || 0;
    const totalSaved = parseFloat(walletsRes.rows[0].total_saved) || 0;
    const totalTarget = parseFloat(walletsRes.rows[0].total_target) || 0;
    const totalPayments = parseFloat(paymentsRes.rows[0].total_payments) || 0;
    const netBalance = totalIncome - totalExpense;

    return res.status(200).json({
      success: true,
      data: {
        totalIncome,
        totalExpense,
        netBalance,
        totalSaved,
        totalTarget,
        totalPayments,
      },
      company: COMPANY_NAME,
    });
  } catch (err) {
    console.error('Error fetching dashboard summary:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve dashboard summary',
      error: err.message,
    });
  }
});

// Root route
app.get('/', (req, res) => {
  res.json({
    message: `Welcome to ${COMPANY_NAME} Expense & Payment Tracking API`,
    documentation: {
      health: 'GET /api/health',
      payments: 'GET /api/payments',
      createPayment: 'POST /api/payments',
      segregation: 'GET /api/segregation',
      createSegregation: 'POST /api/segregation',
    },
  });
});

// 404 Handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: `Endpoint ${req.originalUrl} not found on this server`,
    company: COMPANY_NAME,
  });
});

// Global Error Handler
app.use((err, req, res, next) => {
  if (err.message === 'Origin not allowed by CORS' || err.message?.startsWith('CORS blocked for origin:')) {
    return res.status(403).json({
      success: false,
      message: err.message,
      company: COMPANY_NAME,
    });
  }
  console.error('[Unhandled Error]:', err.stack);
  res.status(500).json({
    success: false,
    message: err.message || 'Internal server error',
    company: COMPANY_NAME,
  });
});


// Server Initialization
async function startServer() {
  try {
    const server = app.listen(PORT, '0.0.0.0', () => {
      console.log('========================================================');
      console.log(`🚀 ${COMPANY_NAME}`);
      console.log('   ExpenseTrack Backend Server Running');
      console.log(`   Port: ${PORT}`);
      console.log(`   Bound to: 0.0.0.0:${PORT}`);
      console.log('========================================================');

      // Initialize database connection and tables asynchronously so port is open immediately
      (async () => {
        if (!process.env.DATABASE_URL) {
          console.warn('[STS FINTECH] DATABASE_URL is not set; running without database connection.');
          return;
        }

        console.log('[STS FINTECH] Connecting to PostgreSQL in background...');
        const maxRetries = 5;
        const retryDelayMs = 3000;

        for (let attempt = 1; attempt <= maxRetries; attempt++) {
          try {
            console.log(`[STS FINTECH] Attempting database connection (attempt ${attempt}/${maxRetries})...`);
            await pool.query('SELECT 1');
            console.log('[STS FINTECH] PostgreSQL connection successful.');
            console.log('[STS FINTECH] Initializing database tables...');
            await pool.initDatabase();
            console.log('[STS FINTECH] Database initialization successful.');
            break;
          } catch (dbErr) {
            console.warn(`[STS FINTECH] Database connection attempt ${attempt}/${maxRetries} failed: ${dbErr.message}`);
            if (attempt < maxRetries) {
              console.log(`[STS FINTECH] Waiting ${retryDelayMs / 1000}s before retrying database connection...`);
              await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
            } else {
              console.error('[STS FINTECH] Database connection failed after all retries. The server will keep running to serve requests and retry upon incoming operations.');
            }
          }
        }
      })().catch((err) => {
        console.error('[STS FINTECH] Background database initialization error:', err.message);
      });

      // Validate Local AI configuration (Step 4.1 - Non-blocking diagnostic)
      (async () => {
        try {
          const { checkAiHealth, getConfig } = require('./services/aiProvider.service');
          const aiConfig = getConfig();
          console.log(`[STS FINTECH AI] Provider configured: '${aiConfig.provider}' (Model: '${aiConfig.model}')`);
          const aiHealth = await checkAiHealth();
          if (aiHealth.available) {
            console.log(`✅ [STS FINTECH AI] Provider '${aiConfig.provider}' verified with model '${aiConfig.model}'.`);
          } else {
            console.warn(`⚠️ [STS FINTECH AI] Provider diagnostic: ${aiHealth.message}`);
            if (aiHealth.instructions) {
              console.warn(`   Setup instructions: ${aiHealth.instructions}`);
            }
          }
        } catch (aiErr) {
          console.warn('[STS FINTECH AI] Startup AI validation warning:', aiErr.message);
        }
      })().catch(() => {});

      if (!isStorageConfigured()) {
        console.warn('[STS FINTECH] STATEMENT_ENCRYPTION_KEY not configured or invalid; statement upload/unlock will remain disabled until configured.');
      }

      if (process.env.DATABASE_URL) {
        purgeExpiredStatementFiles(pool).catch(() => {});
        const purgeTimer = setInterval(() => {
          purgeExpiredStatementFiles(pool).catch(() => {});
        }, 15 * 60 * 1000);
        if (typeof purgeTimer.unref === 'function') {
          purgeTimer.unref();
        }

        if (typeof splitsRoutes.purgeExpiredReceiptImages === 'function') {
          splitsRoutes.purgeExpiredReceiptImages(pool).catch(() => {});
          const receiptPurgeTimer = setInterval(() => {
            splitsRoutes.purgeExpiredReceiptImages(pool).catch(() => {});
          }, 6 * 60 * 60 * 1000);
          if (typeof receiptPurgeTimer.unref === 'function') {
            receiptPurgeTimer.unref();
          }
        }
      }
    });

    return server;
  } catch (error) {
    console.error('[STS FINTECH] Server startup failed to bind port:', error.message);
    process.exitCode = 1;
    throw error;
  }
}

if (require.main === module) {
  startServer().catch(() => {});
}

module.exports = app;
module.exports.startServer = startServer;
