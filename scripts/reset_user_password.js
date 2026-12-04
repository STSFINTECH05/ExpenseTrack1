/**
 * Securely resets user id = 1 (demo account) password using DEMO_USER_PASSWORD env var.
 * Enforces length 12..128, stores only an argon2id hash, and revokes existing sessions
 * inside a PostgreSQL transaction without deleting any rows or logging secrets.
 */

const path = require('path');
const argon2 = require('argon2');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const pool = require('../db');

async function main() {
  const password = process.env.DEMO_USER_PASSWORD;

  if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
    console.error('Error: DEMO_USER_PASSWORD must be set and between 12 and 128 characters.');
    process.exit(1);
  }

  const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const userRes = await client.query(
      `UPDATE users
       SET password_hash = $1,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = 1
       RETURNING id, email, is_active, (password_hash LIKE '$argon2id$%') AS has_argon2id;`,
      [passwordHash]
    );

    if (userRes.rowCount !== 1) {
      throw new Error(`Expected exactly 1 user row updated for id=1, got ${userRes.rowCount}`);
    }

    const sessionRes = await client.query(
      `UPDATE user_sessions
       SET expire = CURRENT_TIMESTAMP - INTERVAL '1 day',
           sess = ((sess::jsonb - 'userId' - 'csrfToken')::json)
       WHERE (sess->>'userId') = '1';`
    );

    await client.query('COMMIT');

    const updated = userRes.rows[0];
    console.log(
      `Password reset complete for user id=${updated.id} (${updated.email}): ` +
        `argon2id=${updated.has_argon2id}, is_active=${updated.is_active}, ` +
        `sessions_revoked=${sessionRes.rowCount}.`
    );
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Failed to reset user password:', err.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

main();
