const crypto = require('crypto');
const argon2 = require('argon2');

const REQUIRED_TEST_DB = 'sts_fintech_test';

function parseDatabaseName(connectionString) {
  if (!connectionString || typeof connectionString !== 'string') {
    return null;
  }
  try {
    const parsed = new URL(connectionString);
    return parsed.pathname.replace(/^\/+/, '') || null;
  } catch {
    return null;
  }
}

/**
 * Refuses to run DB-writing test scripts unless both DATABASE_URL and the active
 * PostgreSQL connection target `sts_fintech_test`. Never logs connection strings.
 */
async function assertTestDatabase(pool) {
  const configuredDb = parseDatabaseName(process.env.DATABASE_URL);
  if (configuredDb !== REQUIRED_TEST_DB) {
    throw new Error(
      `Refusing to run DB-writing test script: DATABASE_URL targets "${configuredDb || 'unset'}", ` +
        `expected "${REQUIRED_TEST_DB}".`
    );
  }

  const res = await pool.query('SELECT current_database() AS db;');
  const activeDb = res.rows[0] && res.rows[0].db;
  if (activeDb !== REQUIRED_TEST_DB) {
    throw new Error(
      `Refusing to run DB-writing test script: active PostgreSQL database is "${activeDb || 'unknown'}", ` +
        `expected "${REQUIRED_TEST_DB}".`
    );
  }
}

async function createRandomArgon2Hash() {
  const randomSecret = crypto.randomBytes(24).toString('hex');
  return argon2.hash(randomSecret, { type: argon2.argon2id });
}

module.exports = {
  REQUIRED_TEST_DB,
  assertTestDatabase,
  createRandomArgon2Hash,
};
