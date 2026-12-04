#!/usr/bin/env node
/**
 * STS FINTECH PRIVATE LIMITED
 * Read-Only Audit Report: `finance_records` vs `segregation`
 *
 * Strictly read-only (BEGIN READ ONLY). Never inserts, updates, deletes,
 * backfills, or prints connection strings / user credentials.
 */

require('dotenv').config();
const { Pool } = require('pg');

const READERS_AND_WRITERS = {
  readers: [
    'ExpenseTrack1/server.js -> GET /api/segregation & GET /api/finance-records (fallback ONLY when segregation returns 0 rows for user_id)',
    'ExpenseTrack1/server.js -> PUT /api/segregation/:id & PUT /api/finance-records/:id (fallback UPDATE if segregation id did not match)',
    'ExpenseTrack1/services/actionExecution.service.js -> UPDATE_TRANSACTION & DELETE_TRANSACTION fallback attribute lookup when finance_records.id diverges from segregation.id',
  ],
  writers: [
    'ExpenseTrack1/server.js -> POST /api/segregation & POST /api/finance-records (best-effort dual-write outside transaction)',
    'ExpenseTrack1/server.js -> PUT /api/segregation/:id & PUT /api/finance-records/:id (best-effort dual-sync update by id)',
    'ExpenseTrack1/server.js -> DELETE /api/segregation/:id & DELETE /api/finance-records/:id (dual-delete by id)',
    'ExpenseTrack1/services/actionExecution.service.js -> CREATE_* / UPDATE_TRANSACTION / DELETE_TRANSACTION (transactional dual-write/update/delete)',
  ],
  explicitExclusions: [
    'ExpenseTrack1/services/aiIntelligence.service.js -> queries ONLY segregation',
    'ExpenseTrack1/services/personalAnomaly.service.js -> queries ONLY segregation',
    'ExpenseTrack1/services/recurringExpense.service.js -> queries ONLY segregation',
    'ExpenseTrack1/services/transactionIntent.service.js -> queries ONLY segregation',
    'ExpenseTrack1/routes/aiMicroservice.routes.js -> queries ONLY segregation',
    'STS-Fintech-AI-Financial-Intelligence/ml/data/export_verified_personal_ledger.py -> queries ONLY segregation',
  ],
};

async function runReport() {
  const databaseUrl = process.env.DATABASE_URL || '';
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is not configured.');
  }
  const isLocalhost = databaseUrl.includes('localhost') || databaseUrl.includes('127.0.0.1');
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: isLocalhost ? false : { rejectUnauthorized: false },
  });

  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY;');

    const dbRes = await client.query('SELECT current_database() AS database;');
    const database = dbRes.rows[0].database;

    const countsRes = await client.query(`
      SELECT
        (SELECT COUNT(*)::int FROM segregation) AS segregation_count,
        (SELECT COUNT(*)::int FROM finance_records) AS finance_records_count;
    `);

    const unmatchedByAttributesRes = await client.query(`
      SELECT
        f.id,
        f.user_id,
        f.type,
        f.name,
        f.category,
        f.amount::text AS amount,
        f.date::text AS date,
        f.schedule
      FROM finance_records f
      WHERE NOT EXISTS (
        SELECT 1
        FROM segregation s
        WHERE COALESCE(s.user_id, -1) = COALESCE(f.user_id, -1)
          AND s.type = f.type
          AND s.name = f.name
          AND s.amount = f.amount
          AND s.date IS NOT DISTINCT FROM f.date
      )
      ORDER BY f.id ASC;
    `);

    const unmatchedByIdRes = await client.query(`
      SELECT
        f.id,
        f.user_id,
        f.type,
        f.name,
        f.amount::text AS amount,
        f.date::text AS date
      FROM finance_records f
      WHERE NOT EXISTS (
        SELECT 1
        FROM segregation s
        WHERE s.id = f.id
          AND COALESCE(s.user_id, -1) = COALESCE(f.user_id, -1)
      )
      ORDER BY f.id ASC;
    `);

    await client.query('COMMIT;');

    const report = {
      database,
      readOnly: true,
      counts: countsRes.rows[0],
      unmatchedByAttributesCount: unmatchedByAttributesRes.rows.length,
      unmatchedByAttributes: unmatchedByAttributesRes.rows,
      unmatchedByIdCount: unmatchedByIdRes.rows.length,
      unmatchedById: unmatchedByIdRes.rows,
      codebaseInventory: READERS_AND_WRITERS,
    };

    console.log(JSON.stringify(report, null, 2));
    return report;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

if (require.main === module) {
  runReport().catch((err) => {
    console.error('Report failed:', err.message);
    process.exitCode = 1;
  });
}

module.exports = { runReport, READERS_AND_WRITERS };
