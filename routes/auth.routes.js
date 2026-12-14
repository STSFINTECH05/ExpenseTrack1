const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const argon2 = require('argon2');
const { rateLimit } = require('express-rate-limit');
const { z } = require('zod');
const pool = require('../db');
const authenticate = require('../middleware/authenticate');
const { createCsrfToken } = require('../middleware/csrf');
const { cookieName, getClearCookieOptions } = require('../config/session');
const { signAuthToken } = require('../utils/authToken');

const router = express.Router();
const BCRYPT_SALT_ROUNDS = 12;
const DEMO_USER_EMAIL = 'demo@stsfintech.in';

function isBcryptHash(hash) {
  return (
    typeof hash === 'string' &&
    (hash.startsWith('$2a$') || hash.startsWith('$2b$') || hash.startsWith('$2y$'))
  );
}

async function verifyPasswordAgainstHash(plainPassword, storedHash) {
  if (typeof storedHash !== 'string' || !storedHash) {
    return { valid: false, needsRehash: false };
  }
  try {
    if (isBcryptHash(storedHash)) {
      const ok = await bcrypt.compare(plainPassword, storedHash);
      return { valid: ok, needsRehash: false };
    }
    if (storedHash.startsWith('$argon2')) {
      const ok = await argon2.verify(storedHash, plainPassword);
      return { valid: ok, needsRehash: ok };
    }
  } catch {
    return { valid: false, needsRehash: false };
  }
  return { valid: false, needsRehash: false };
}

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: process.env.NODE_ENV === 'production' ? 100 : 1000,
  skip: (req) => req.method === 'OPTIONS',
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many login attempts. Please try again later.',
  },
});

const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: process.env.NODE_ENV === 'production' ? 50 : 1000,
  skip: (req) => req.method === 'OPTIONS',
  standardHeaders: 'draft-8',
  legacyHeaders: false,
});

const registrationSchema = z.object({
  name: z.string().trim().min(2).max(150),
  email: z.string().trim().email().max(255),
  password: z.string().min(12).max(128),
});

const loginSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(1).max(128),
});

const passwordChangeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: process.env.NODE_ENV === 'production' ? 20 : 1000,
  skip: (req) => req.method === 'OPTIONS',
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many password change attempts. Please try again later.',
  },
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required.').max(128),
  newPassword: z.string().min(12, 'New password must be at least 12 characters long.').max(128),
  confirmPassword: z.string().min(1).max(128).optional(),
});

function regenerateSession(req) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function saveSession(req) {
  return new Promise((resolve, reject) => {
    req.session.save((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

// Obtain CSRF token
router.get('/csrf', (req, res) => {
  if (!req.session.csrfToken) {
    req.session.csrfToken = createCsrfToken();
  }

  req.session.save((err) => {
    if (err) {
      console.error('[AUTH] Failed to save session during CSRF fetch:', err);
      return res.status(500).json({ success: false, error: 'SESSION_SAVE_ERROR' });
    }

    return res.status(200).json({
      success: true,
      csrfToken: req.session.csrfToken,
    });
  });
});

// Register a standard finance member
router.post('/register', registerLimiter, async (req, res, next) => {
  try {
    const parsed = registrationSchema.safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: 'Invalid registration details.',
        errors: parsed.error.issues.map((issue) => ({
          field: issue.path.join('.'),
          message: issue.message,
        })),
      });
    }

    const name = parsed.data.name;
    const email = parsed.data.email.trim().toLowerCase();

    const passwordHash = await bcrypt.hash(parsed.data.password, BCRYPT_SALT_ROUNDS);

    const result = await pool.query(
      `INSERT INTO users (name, full_name, email, password_hash)
       VALUES ($1, $1, $2, $3)
       RETURNING id, name, email, role`,
      [name, email, passwordHash]
    );

    const user = result.rows[0];

    await regenerateSession(req);

    req.session.userId = user.id;
    req.session.csrfToken = createCsrfToken();

    await saveSession(req);

    const token = signAuthToken(user);

    return res.status(201).json({
      success: true,
      message: 'Account created successfully.',
      user,
      token,
      csrfToken: req.session.csrfToken,
    });
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({
        success: false,
        message: 'An account with this email already exists.',
      });
    }

    next(error);
  }
});

// Login
router.post('/login', loginLimiter, async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: 'Invalid login details.',
      });
    }

    const email = parsed.data.email.trim().toLowerCase();

    const result = await pool.query(
      `SELECT id, name, email, password_hash, role, is_active
       FROM users
       WHERE LOWER(email) = $1`,
      [email]
    );

    const user = result.rows[0];

    if (!user || user.is_active !== true) {
      return res.status(401).json({
        success: false,
        message: 'Invalid email or password.',
      });
    }

    const { valid: isPasswordValid, needsRehash } = await verifyPasswordAgainstHash(
      parsed.data.password,
      user.password_hash
    );

    if (!isPasswordValid) {
      return res.status(401).json({
        success: false,
        message: 'Invalid email or password.',
      });
    }

    if (needsRehash) {
      const upgradedHash = await bcrypt.hash(parsed.data.password, BCRYPT_SALT_ROUNDS);
      await pool.query(
        `UPDATE users SET password_hash = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
        [upgradedHash, user.id]
      );
    }

    const isDemo = user.role === 'demo' || email === DEMO_USER_EMAIL;

    await regenerateSession(req);

    req.session.userId = user.id;
    req.session.isDemo = isDemo;
    req.session.csrfToken = createCsrfToken();

    await saveSession(req);

    const safeUser = {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      ...(isDemo ? { isDemo: true, readOnly: true } : {}),
    };

    const token = signAuthToken(safeUser);

    return res.json({
      success: true,
      message: 'Login successful.',
      user: safeUser,
      token,
      csrfToken: req.session.csrfToken,
    });
  } catch (error) {
    next(error);
  }
});

// Sandboxed read-only Demo / Quick Preview login
router.post('/demo', loginLimiter, async (req, res, next) => {
  try {
    let existingRes = await pool.query(
      `SELECT id, name, email, role, is_active
       FROM users
       WHERE LOWER(email) = $1
       LIMIT 1;`,
      [DEMO_USER_EMAIL]
    );

    let demoUser = existingRes.rows[0];
    if (!demoUser) {
      const randomSecret = crypto.randomBytes(32).toString('hex');
      const demoPasswordHash = await bcrypt.hash(randomSecret, BCRYPT_SALT_ROUNDS);
      const inserted = await pool.query(
        `INSERT INTO users (name, full_name, email, password_hash, role, is_active)
         VALUES ('Demo Preview User', 'Demo Preview User', $1, $2, 'demo', TRUE)
         ON CONFLICT (LOWER(email)) DO UPDATE
           SET role = 'demo',
               is_active = TRUE,
               updated_at = CURRENT_TIMESTAMP
         RETURNING id, name, email, role, is_active;`,
        [DEMO_USER_EMAIL, demoPasswordHash]
      );
      demoUser = inserted.rows[0];
    } else if (demoUser.role !== 'demo' || demoUser.is_active !== true) {
      const updated = await pool.query(
        `UPDATE users
         SET role = 'demo',
             is_active = TRUE,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1
         RETURNING id, name, email, role, is_active;`,
        [demoUser.id]
      );
      demoUser = updated.rows[0];
    }

    // Seed isolated sample preview records only for the sandboxed demo user if empty
    const segCountRes = await pool.query(
      `SELECT COUNT(*)::int AS c FROM segregation WHERE user_id = $1;`,
      [demoUser.id]
    );
    if ((segCountRes.rows[0]?.c || 0) === 0) {
      await pool.query(
        `INSERT INTO wallets (name, type, balance, description, user_id)
         VALUES ('Demo Primary Bank', 'bank', 75000.00, 'Read-only demo account', $1);`,
        [demoUser.id]
      ).catch(() => {});
      await pool.query(
        `INSERT INTO segregation (
           type, flow_type, flow_nature, name, description,
           date, schedule, category, associated_wallet, amount, user_id, source_type
         )
         VALUES
           ('fixed_income', 'income', 'fixed', 'Monthly Salary (Demo)', 'Sample fixed salary', CURRENT_DATE - INTERVAL '5 days', 'Monthly', 'Payroll & Salaries', 'Demo Primary Bank', 85000.00, $1, 'manual'),
           ('fixed_expense', 'expense', 'fixed', 'Apartment Rent (Demo)', 'Sample monthly rent', CURRENT_DATE - INTERVAL '4 days', 'Monthly', 'House Rent', 'Demo Primary Bank', 22000.00, $1, 'manual'),
           ('additional_expense', 'expense', 'additional', 'Groceries & Dining (Demo)', 'Sample daily spending', CURRENT_DATE - INTERVAL '1 day', 'One-time', 'Food & Dining', 'Demo Primary Bank', 2450.00, $1, 'manual');`,
        [demoUser.id]
      ).catch(() => {});
    }

    await regenerateSession(req);
    req.session.userId = demoUser.id;
    req.session.isDemo = true;
    req.session.csrfToken = createCsrfToken();
    await saveSession(req);

    const safeDemoUser = {
      id: demoUser.id,
      name: demoUser.name || 'Demo Preview User',
      email: demoUser.email,
      role: 'demo',
      isDemo: true,
      readOnly: true,
    };

    const token = signAuthToken(safeDemoUser);

    return res.status(200).json({
      success: true,
      isDemo: true,
      readOnly: true,
      message: 'Demo preview session started (read-only sandbox).',
      user: safeDemoUser,
      token,
      csrfToken: req.session.csrfToken,
    });
  } catch (error) {
    next(error);
  }
});

// Current authenticated user
router.get('/me', authenticate, (req, res) => {
  res.json({
    success: true,
    user: req.user,
  });
});

// Change authenticated user password
router.post('/change-password', authenticate, passwordChangeLimiter, async (req, res, next) => {
  try {
    const parsed = changePasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: parsed.error.issues[0]?.message || 'Invalid password change request.',
        errors: parsed.error.issues.map((issue) => ({
          field: issue.path.join('.'),
          message: issue.message,
        })),
      });
    }

    const { currentPassword, newPassword, confirmPassword } = parsed.data;
    if (confirmPassword !== undefined && confirmPassword !== newPassword) {
      return res.status(400).json({
        success: false,
        message: 'New password and confirmation do not match.',
      });
    }

    if (currentPassword === newPassword) {
      return res.status(400).json({
        success: false,
        message: 'New password must be different from your current password.',
      });
    }

    const userRes = await pool.query(
      `SELECT id, password_hash, is_active FROM users WHERE id = $1 LIMIT 1`,
      [req.user.id]
    );
    const user = userRes.rows[0];
    if (!user || user.is_active !== true) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required.',
      });
    }

    const { valid: isCurrentValid } = await verifyPasswordAgainstHash(
      currentPassword,
      user.password_hash
    );

    if (!isCurrentValid) {
      return res.status(401).json({
        success: false,
        message: 'Current password is incorrect.',
      });
    }

    const newHash = await bcrypt.hash(newPassword, BCRYPT_SALT_ROUNDS);
    await pool.query(
      `UPDATE users SET password_hash = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
      [newHash, req.user.id]
    );

    await regenerateSession(req);
    req.session.userId = req.user.id;
    req.session.csrfToken = createCsrfToken();
    await saveSession(req);

    return res.status(200).json({
      success: true,
      message: 'Password updated successfully.',
      csrfToken: req.session.csrfToken,
    });
  } catch (error) {
    next(error);
  }
});

// Logout
router.post('/logout', authenticate, async (req, res, next) => {
  const clearOpts = getClearCookieOptions();

  const finishLogout = () => {
    res.clearCookie(cookieName, clearOpts);
    res.clearCookie('token', clearOpts);

    return res.json({
      success: true,
      message: 'Logged out successfully.',
    });
  };

  if (req.session && typeof req.session.destroy === 'function') {
    req.session.destroy((error) => {
      if (error) return next(error);
      return finishLogout();
    });
  } else {
    return finishLogout();
  }
});

module.exports = router;
