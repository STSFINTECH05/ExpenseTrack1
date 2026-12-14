const pool = require('../db');
const {
  verifyAuthToken,
  extractBearerToken,
  extractCookieToken,
} = require('../utils/authToken');

/**
 * Dual Session + Cookie/Bearer JWT Authentication Middleware
 * Authenticates users via:
 *   1. Authorization: Bearer <jwt> header (handles Safari/iOS/mobile third-party cookie blocking)
 *   2. req.cookies.token JWT cookie
 *   3. PostgreSQL-backed server-side session (req.session.userId)
 * Populates req.user, req.userId, and req.userEmail.
 */
async function authenticate(req, res, next) {
  try {
    let authenticatedUserId = null;
    let decodedToken = null;

    const bearerToken = extractBearerToken(req);
    const cookieToken = extractCookieToken(req);

    if (bearerToken) {
      const decoded = verifyAuthToken(bearerToken);
      if (!decoded || !(decoded.id || decoded.userId)) {
        return res.status(401).json({
          success: false,
          message: 'Invalid or expired authentication token.',
        });
      }
      decodedToken = decoded;
      authenticatedUserId = decoded.id || decoded.userId;
    } else if (cookieToken) {
      const decoded = verifyAuthToken(cookieToken);
      if (!decoded || !(decoded.id || decoded.userId)) {
        return res.status(401).json({
          success: false,
          message: 'Invalid or expired authentication token.',
        });
      }
      decodedToken = decoded;
      authenticatedUserId = decoded.id || decoded.userId;
    } else if (req.session && req.session.userId) {
      authenticatedUserId = req.session.userId;
    }

    // 1. Validate that an authenticated identity exists
    if (!authenticatedUserId) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required. Please log in.',
      });
    }

    // 2. Query the user from PostgreSQL using the verified userId
    const result = await pool.query(
      `SELECT id, name, email, role
       FROM users
       WHERE id = $1
         AND is_active = TRUE
       LIMIT 1;`,
      [authenticatedUserId]
    );

    // 3. Reject if user does not exist or is inactive
    if (result.rows.length === 0) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required. Session is invalid or user is inactive.',
      });
    }

    // 4. Attach verified user identity to request object
    const dbUser = result.rows[0];
    const isDemo =
      dbUser.role === 'demo' ||
      Boolean(decodedToken?.isDemo) ||
      Boolean(req.session?.isDemo);
    const readOnly = isDemo || Boolean(decodedToken?.readOnly);

    const user = {
      id: dbUser.id,
      name: dbUser.name,
      email: dbUser.email,
      role: dbUser.role,
      isDemo,
      readOnly,
    };
    req.user = user;
    req.userId = user.id;
    req.userEmail = user.email;
    req.isDemoSession = isDemo;

    // 5. Enforce read-only sandbox for Demo / Quick Preview sessions
    const safeMethods = ['GET', 'HEAD', 'OPTIONS'];
    if (isDemo && !safeMethods.includes(req.method)) {
      const cleanPath = (req.originalUrl || req.path || '').split('?')[0];
      const allowedDemoWritePaths = [
        '/api/auth/logout',
        '/auth/logout',
        '/api/auth/demo',
        '/auth/demo',
      ];
      if (!allowedDemoWritePaths.includes(cleanPath)) {
        return res.status(403).json({
          success: false,
          error: 'DEMO_READ_ONLY',
          message:
            'Demo preview is read-only. Create a free account to add, edit, or delete financial records.',
        });
      }
    }

    return next();
  } catch (error) {
    // 6. Pass database/system errors to Express error handler (fail securely, zero fallbacks)
    return next(error);
  }
}

module.exports = authenticate;
module.exports.authenticate = authenticate;
module.exports.authenticateToken = authenticate;
