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
      authenticatedUserId = decoded.id || decoded.userId;
    } else if (cookieToken) {
      const decoded = verifyAuthToken(cookieToken);
      if (!decoded || !(decoded.id || decoded.userId)) {
        return res.status(401).json({
          success: false,
          message: 'Invalid or expired authentication token.',
        });
      }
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
    const user = result.rows[0];
    req.user = user;
    req.userId = user.id;
    req.userEmail = user.email;

    return next();
  } catch (error) {
    // 5. Pass database/system errors to Express error handler (fail securely, zero fallbacks)
    return next(error);
  }
}

module.exports = authenticate;
module.exports.authenticate = authenticate;
module.exports.authenticateToken = authenticate;
