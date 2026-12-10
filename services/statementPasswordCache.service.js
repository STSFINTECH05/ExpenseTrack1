/**
 * Process-local in-memory-only PDF password cache (Phase 3A).
 * Passwords are NEVER written to PostgreSQL, disk, or logs, and are wiped
 * automatically on TTL expiry, statement deletion, or process restart.
 */

const DEFAULT_TTL_MS = 15 * 60 * 1000; // 15 minutes
const cache = new Map();

function makeKey(userId, statementId) {
  return `${Number(userId)}:${String(statementId)}`;
}

function sweepExpired(now = Date.now()) {
  for (const [key, entry] of cache.entries()) {
    if (!entry || entry.expiresAt <= now) {
      cache.delete(key);
    }
  }
}

const sweepTimer = setInterval(() => {
  sweepExpired();
}, 60 * 1000);
if (typeof sweepTimer.unref === 'function') {
  sweepTimer.unref();
}

function setInMemoryPdfPassword(userId, statementId, password, ttlMs = DEFAULT_TTL_MS) {
  if (!userId || !statementId || typeof password !== 'string' || password.length === 0) {
    return;
  }
  const now = Date.now();
  cache.set(makeKey(userId, statementId), {
    password,
    expiresAt: now + Math.max(1000, Number(ttlMs) || DEFAULT_TTL_MS),
  });
}

function getInMemoryPdfPassword(userId, statementId) {
  if (!userId || !statementId) return null;
  const key = makeKey(userId, statementId);
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return null;
  }
  return entry.password;
}

function clearInMemoryPdfPassword(userId, statementId) {
  if (!userId || !statementId) return;
  cache.delete(makeKey(userId, statementId));
}

function clearAllInMemoryPdfPasswords() {
  cache.clear();
}

module.exports = {
  setInMemoryPdfPassword,
  getInMemoryPdfPassword,
  clearInMemoryPdfPassword,
  clearAllInMemoryPdfPasswords,
};
