const jwt = require('jsonwebtoken');

const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';

function getJwtSecret() {
  const secret = process.env.JWT_SECRET || process.env.SESSION_SECRET;
  if (!secret) {
    throw new Error('JWT_SECRET or SESSION_SECRET must be configured.');
  }
  return secret;
}

function signAuthToken(user) {
  if (!user || !user.id) {
    throw new Error('Cannot sign auth token without a valid user id.');
  }
  const isDemo = Boolean(user.isDemo || user.role === 'demo');
  const readOnly = Boolean(user.readOnly || isDemo);
  return jwt.sign(
    {
      id: user.id,
      userId: user.id,
      email: user.email,
      role: user.role || 'finance_member',
      isDemo,
      readOnly,
    },
    getJwtSecret(),
    { expiresIn: JWT_EXPIRES_IN }
  );
}

function verifyAuthToken(token) {
  if (!token || typeof token !== 'string') return null;
  try {
    return jwt.verify(token, getJwtSecret());
  } catch (err) {
    return null;
  }
}

function parseCookieHeader(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;

  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    const rawVal = pair.slice(idx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch (_) {
      cookies[key] = rawVal;
    }
  }
  return cookies;
}

function extractBearerToken(req) {
  const authHeader = req.headers?.authorization || req.headers?.Authorization;
  if (typeof authHeader !== 'string') return null;
  if (!/^Bearer\s+/i.test(authHeader)) return null;
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  return token || null;
}

function extractCookieToken(req) {
  if (req.cookies && typeof req.cookies.token === 'string' && req.cookies.token) {
    return req.cookies.token;
  }
  const parsed = parseCookieHeader(req.headers?.cookie);
  if (!req.cookies) {
    req.cookies = parsed;
  }
  return parsed.token || null;
}

module.exports = {
  signAuthToken,
  verifyAuthToken,
  parseCookieHeader,
  extractBearerToken,
  extractCookieToken,
};
