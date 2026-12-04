const http = require('http');
const crypto = require('crypto');
const argon2 = require('argon2');

const REQUIRED_TEST_DB = 'sts_fintech_test';
const FORBIDDEN_LIVE_PORT = 5000;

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
 * Refuses external HTTP test targets (TEST_BASE_URL or port 5000).
 * HTTP tests must always spin up their own isolated in-process Express server
 * bound to an ephemeral loopback port and connected strictly to sts_fintech_test.
 */
function assertNoExternalTarget(explicitTargetUrl) {
  const envTarget = (process.env.TEST_BASE_URL || '').trim();
  if (envTarget) {
    throw new Error(
      `Refusing to run HTTP test against external TEST_BASE_URL ("${envTarget}"). ` +
        'HTTP tests must boot an isolated server connected to sts_fintech_test.'
    );
  }
  if (explicitTargetUrl) {
    let parsed;
    try {
      parsed = new URL(explicitTargetUrl);
    } catch {
      throw new Error(`Invalid test server target URL: "${explicitTargetUrl}"`);
    }
    const portNum = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
    if (
      portNum === FORBIDDEN_LIVE_PORT ||
      (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost')
    ) {
      throw new Error(
        `Refusing to target non-isolated URL "${explicitTargetUrl}". Only isolated ephemeral loopback servers are allowed.`
      );
    }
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

/**
 * Boots an isolated HTTP server bound to 127.0.0.1:0 (ephemeral port, never :5000)
 * after verifying DATABASE_URL and active DB are strictly sts_fintech_test.
 */
async function startIsolatedTestServer(app, pool) {
  assertNoExternalTarget();
  await assertTestDatabase(pool);

  const server = http.createServer(app);
  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });

  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : 0;
  if (!port || port === FORBIDDEN_LIVE_PORT) {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((r) => server.close(r));
    throw new Error(`Refusing isolated test server bound to forbidden/invalid port ${port}.`);
  }

  const baseUrl = `http://127.0.0.1:${port}`;
  assertNoExternalTarget(baseUrl);

  return {
    server,
    port,
    baseUrl,
    close: async () => {
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function createRandomArgon2Hash() {
  const randomSecret = crypto.randomBytes(24).toString('hex');
  return argon2.hash(randomSecret, { type: argon2.argon2id });
}

module.exports = {
  REQUIRED_TEST_DB,
  FORBIDDEN_LIVE_PORT,
  assertNoExternalTarget,
  assertTestDatabase,
  startIsolatedTestServer,
  createRandomArgon2Hash,
};
