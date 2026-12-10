#!/usr/bin/env node
/**
 * STS FINTECH PRIVATE LIMITED
 * Environment-Driven PostgreSQL Migration Runner
 *
 * Reads target database strictly from process.env.DATABASE_URL.
 * Supports:
 *   node scripts/migrate.js status
 *   node scripts/migrate.js baseline
 *   node scripts/migrate.js up [--baseline]
 *   node scripts/migrate.js down <prefix|filename> [--confirm-delete-imported-rows]
 */

require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'migrations');

const BASELINE_CHECKS = [
  {
    filename: '001_auth_tables.sql',
    sql: `
      SELECT
        EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'users')
        AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'user_sessions')
      AS applied;
    `,
  },
  {
    filename: '002_user_data_isolation.sql',
    sql: `
      SELECT
        EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'segregation' AND column_name = 'user_id')
        AND EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = 'segregation'::regclass AND conname = 'fk_segregation_user'
        )
      AS applied;
    `,
  },
  {
    filename: '003_split_collect_persistence.sql',
    sql: `
      SELECT
        EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'split_groups')
        AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'split_expenses')
        AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'split_settlements')
      AS applied;
    `,
  },
  {
    filename: '004_ai_conversations.sql',
    sql: `
      SELECT
        EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'ai_conversations')
        AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'ai_chat_messages')
      AS applied;
    `,
  },
  {
    filename: '005_ai_pending_actions.sql',
    sql: `
      SELECT
        EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'ai_pending_actions')
      AS applied;
    `,
  },
];

function createPoolFromEnv() {
  const databaseUrl = process.env.DATABASE_URL || '';
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is not configured in the environment.');
  }
  const isLocalhost = databaseUrl.includes('localhost') || databaseUrl.includes('127.0.0.1');
  const requiresSsl = !isLocalhost;
  return new Pool({
    connectionString: databaseUrl,
    ssl: requiresSsl ? { rejectUnauthorized: false } : false,
  });
}

function stripOuterTransaction(sql) {
  let body = sql.trim();
  body = body.replace(/^(?:--[^\n]*\n|\s)*BEGIN\s*;\s*/i, '');
  body = body.replace(/\s*COMMIT\s*;\s*(?:--[^\n]*\n|\s)*$/i, '');
  return body;
}

function getUpMigrationFiles() {
  if (!fs.existsSync(MIGRATIONS_DIR)) {
    return [];
  }
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{3}_.+\.sql$/i.test(f) && !/\.down\.sql$/i.test(f))
    .sort((a, b) => a.localeCompare(b));
}

function resolveDownMigrationFile(target) {
  if (!target) {
    throw new Error('Down migration target is required (e.g. 006 or 006_bank_statement_ingestion).');
  }
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => /\.down\.sql$/i.test(f))
    .sort((a, b) => a.localeCompare(b));

  const normalized = target.trim();
  const exact = files.find(
    (f) =>
      f === normalized ||
      f === `${normalized}.down.sql` ||
      f.replace(/\.down\.sql$/i, '') === normalized.replace(/\.sql$/i, '')
  );
  if (exact) return exact;

  const byPrefix = files.filter((f) => f.startsWith(`${normalized}_`) || f.startsWith(normalized));
  if (byPrefix.length === 1) return byPrefix[0];
  if (byPrefix.length > 1) {
    throw new Error(`Ambiguous down migration target "${target}": ${byPrefix.join(', ')}`);
  }
  throw new Error(`Down migration not found for "${target}" in ${MIGRATIONS_DIR}`);
}

async function ensureSchemaMigrationsTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id SERIAL PRIMARY KEY,
      filename VARCHAR(255) UNIQUE NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

async function baselineExistingMigrations(client) {
  await ensureSchemaMigrationsTable(client);
  const existingRes = await client.query('SELECT filename FROM schema_migrations;');
  const existingSet = new Set(existingRes.rows.map((r) => r.filename));
  const baselined = [];

  await client.query('BEGIN');
  try {
    for (const check of BASELINE_CHECKS) {
      if (existingSet.has(check.filename)) {
        continue;
      }
      const res = await client.query(check.sql);
      if (res.rows[0]?.applied === true) {
        await client.query(
          'INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT (filename) DO NOTHING;',
          [check.filename]
        );
        baselined.push(check.filename);
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }

  return baselined;
}

async function runUp(client, { autoBaseline = false } = {}) {
  await ensureSchemaMigrationsTable(client);
  if (autoBaseline) {
    const baselined = await baselineExistingMigrations(client);
    if (baselined.length > 0) {
      console.log(`Baselined existing migrations: ${baselined.join(', ')}`);
    }
  }

  const appliedRes = await client.query('SELECT filename FROM schema_migrations ORDER BY filename;');
  const appliedSet = new Set(appliedRes.rows.map((r) => r.filename));
  const files = getUpMigrationFiles();
  const pending = files.filter((f) => !appliedSet.has(f));

  if (pending.length === 0) {
    console.log('No pending migrations.');
    return [];
  }

  const newlyApplied = [];
  for (const filename of pending) {
    const fullPath = path.join(MIGRATIONS_DIR, filename);
    const rawSql = fs.readFileSync(fullPath, 'utf8');
    const bodySql = stripOuterTransaction(rawSql);

    await client.query('BEGIN');
    try {
      await client.query(bodySql);
      await client.query(
        'INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT (filename) DO NOTHING;',
        [filename]
      );
      await client.query('COMMIT');
      newlyApplied.push(filename);
      console.log(`Applied migration: ${filename}`);
    } catch (err) {
      await client.query('ROLLBACK');
      throw new Error(`Migration ${filename} failed: ${err.message}`);
    }
  }

  return newlyApplied;
}

async function runDown(client, target, { confirmDeleteImportedRows = false } = {}) {
  await ensureSchemaMigrationsTable(client);
  const downFilename = resolveDownMigrationFile(target);
  const fullPath = path.join(MIGRATIONS_DIR, downFilename);
  const rawSql = fs.readFileSync(fullPath, 'utf8');
  const bodySql = stripOuterTransaction(rawSql);

  await client.query('BEGIN');
  try {
    if (confirmDeleteImportedRows) {
      await client.query("SET LOCAL app.confirm_delete_imported_rows = 'I_APPROVE_DELETING_IMPORTED_ROWS';");
    }
    await client.query(bodySql);
    await client.query('COMMIT');
    console.log(`Rolled back migration: ${downFilename}`);
  } catch (err) {
    await client.query('ROLLBACK');
    throw new Error(`Rollback ${downFilename} failed: ${err.message}`);
  }

  return downFilename;
}

async function runStatus(client) {
  await ensureSchemaMigrationsTable(client);
  const appliedRes = await client.query(
    'SELECT filename, applied_at FROM schema_migrations ORDER BY filename ASC;'
  );
  const appliedMap = new Map(appliedRes.rows.map((r) => [r.filename, r.applied_at]));
  const files = getUpMigrationFiles();

  console.log('Applied migrations:');
  if (appliedRes.rows.length === 0) {
    console.log('  (none)');
  } else {
    for (const row of appliedRes.rows) {
      console.log(`  [applied] ${row.filename} (${new Date(row.applied_at).toISOString()})`);
    }
  }

  const pending = files.filter((f) => !appliedMap.has(f));
  console.log('Pending migrations:');
  if (pending.length === 0) {
    console.log('  (none)');
  } else {
    for (const f of pending) {
      console.log(`  [pending] ${f}`);
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  const command = (args[0] && !args[0].startsWith('--') ? args[0] : 'up').toLowerCase();
  const flags = new Set(args.filter((a) => a.startsWith('--')));
  const positional = args.filter((a) => !a.startsWith('--'));

  const allowProd =
    process.env.ALLOW_PROD_MIGRATION === 'true' || flags.has('--allow-production');
  if (process.env.NODE_ENV === 'production' && !allowProd) {
    throw new Error('Refusing to run migrations in production without ALLOW_PROD_MIGRATION=true.');
  }

  const pool = createPoolFromEnv();
  const client = await pool.connect();

  try {
    const dbRes = await client.query('SELECT current_database() AS database;');
    const database = dbRes.rows[0].database;
    console.log(`Target database: ${database}`);

    if (command === 'status') {
      await runStatus(client);
    } else if (command === 'baseline') {
      const baselined = await baselineExistingMigrations(client);
      console.log(
        baselined.length > 0
          ? `Baselined ${baselined.length} migration(s): ${baselined.join(', ')}`
          : 'All detected legacy migrations are already recorded in schema_migrations.'
      );
    } else if (command === 'up') {
      await runUp(client, { autoBaseline: flags.has('--baseline') });
    } else if (command === 'down') {
      const target = positional[1];
      await runDown(client, target, {
        confirmDeleteImportedRows: flags.has('--confirm-delete-imported-rows'),
      });
    } else {
      throw new Error(`Unknown command "${command}". Expected: status | baseline | up | down <target>`);
    }
  } finally {
    client.release();
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Migration error:', err.message);
    process.exitCode = 1;
  });
}

module.exports = {
  createPoolFromEnv,
  ensureSchemaMigrationsTable,
  baselineExistingMigrations,
  runUp,
  runDown,
};
