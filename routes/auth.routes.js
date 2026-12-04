const express = require('express');
const argon2 = require('argon2');
const { rateLimit } = require('express-rate-limit');
const { z } = require('zod');
const pool = require('../db');
const authenticate = require('../middleware/authenticate');
const { createCsrfToken } = require('../middleware/csrf');

const router = express.Router();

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
    const email = parsed.data.email.toLowerCase();

    const passwordHash = await argon2.hash(
      parsed.data.password,
      { type: argon2.argon2id }
    );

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

    return res.status(201).json({
      success: true,
      message: 'Account created successfully.',
      user,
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

    const email = parsed.data.email.toLowerCase();

    const result = await pool.query(
      `SELECT id, name, email, password_hash, role, is_active
       FROM users
       WHERE email = $1`,
      [email]
    );

    const user = result.rows[0];

    if (!user || !user.is_active) {
      return res.status(401).json({
        success: false,
        message: 'Invalid email or password.',
      });
    }

    let isPasswordValid = false;
    let needsHashUpgrade = false;
    try {
      if (typeof user.password_hash === 'string' && user.password_hash.startsWith('$argon2')) {
        isPasswordValid = await argon2.verify(user.password_hash, parsed.data.password);
      } else {
        // Legacy seeded account verification — upgrade to salted argon2id immediately upon match
        isPasswordValid = user.password_hash === parsed.data.password;
        if (isPasswordValid) {
          needsHashUpgrade = true;
        }
      }
    } catch (e) {
      isPasswordValid = false;
    }

    if (!isPasswordValid) {
      return res.status(401).json({
        success: false,
        message: 'Invalid email or password.',
      });
    }

    if (needsHashUpgrade) {
      const upgradedHash = await argon2.hash(parsed.data.password, { type: argon2.argon2id });
      await pool.query(
        `UPDATE users SET password_hash = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
        [upgradedHash, user.id]
      );
    }

    await regenerateSession(req);

    req.session.userId = user.id;
    req.session.csrfToken = createCsrfToken();

    await saveSession(req);

    return res.json({
      success: true,
      message: 'Login successful.',
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
      },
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
    if (!user || !user.is_active) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required.',
      });
    }

    let isCurrentValid = false;
    try {
      if (typeof user.password_hash === 'string' && user.password_hash.startsWith('$argon2')) {
        isCurrentValid = await argon2.verify(user.password_hash, currentPassword);
      } else {
        isCurrentValid = user.password_hash === currentPassword;
      }
    } catch {
      isCurrentValid = false;
    }

    if (!isCurrentValid) {
      return res.status(401).json({
        success: false,
        message: 'Current password is incorrect.',
      });
    }

    const newHash = await argon2.hash(newPassword, { type: argon2.argon2id });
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
  req.session.destroy((error) => {
    if (error) return next(error);

    res.clearCookie(
      process.env.NODE_ENV === 'production' ? '__Host-sts.sid' : 'sts.sid',
      {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite:
          process.env.NODE_ENV === 'production' ? 'none' : 'lax',
        path: '/',
      }
    );

    return res.json({
      success: true,
      message: 'Logged out successfully.',
    });
  });
});

module.exports = router;
