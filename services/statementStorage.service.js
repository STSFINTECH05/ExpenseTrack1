const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const pool = require('../db');

const WORKSPACE_ROOTS = [
  path.resolve(__dirname, '..'),
  path.resolve(__dirname, '../..'),
];

const DEFAULT_RETENTION_HOURS = 24;
const MIN_RETENTION_HOURS = 1;
const MAX_RETENTION_HOURS = 24 * 365; // 1 year cap

let pgBlobSchemaPromise = null;
const pendingBlobWrites = new Map();

class StatementStorageError extends Error {
  constructor(code, message, status = 500) {
    super(message);
    this.name = 'StatementStorageError';
    this.code = code;
    this.status = status;
  }
}

async function ensurePgBlobFallbackSchema(customPool = pool) {
  if (!process.env.DATABASE_URL || !customPool || typeof customPool.query !== 'function') {
    return false;
  }
  if (!pgBlobSchemaPromise) {
    pgBlobSchemaPromise = (async () => {
      await customPool.query(`
        CREATE TABLE IF NOT EXISTS statement_storage_blobs (
          storage_rel_path TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL,
          encrypted_blob BYTEA NOT NULL,
          expires_at TIMESTAMPTZ NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_statement_storage_blobs_user
          ON statement_storage_blobs(user_id, storage_rel_path);
      `);
      try {
        await customPool.query(`
          ALTER TABLE statement_files
          ADD COLUMN IF NOT EXISTS encrypted_blob BYTEA;
        `);
      } catch {
        // statement_files may not exist in isolated unit runs before migrations
      }
      return true;
    })().catch((err) => {
      pgBlobSchemaPromise = null;
      console.warn('[STS FINTECH] Statement PostgreSQL blob fallback schema notice:', err.message);
      return false;
    });
  }
  return pgBlobSchemaPromise;
}

function persistEncryptedBlobInDb({ userId, storageRelPath, encryptedBlob, expiresAt }) {
  if (
    !process.env.DATABASE_URL ||
    !pool ||
    typeof pool.query !== 'function' ||
    !Buffer.isBuffer(encryptedBlob) ||
    encryptedBlob.length === 0
  ) {
    return Promise.resolve(false);
  }

  const writePromise = (async () => {
    const ready = await ensurePgBlobFallbackSchema(pool);
    if (!ready) return false;

    await pool.query(
      `INSERT INTO statement_storage_blobs (storage_rel_path, user_id, encrypted_blob, expires_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (storage_rel_path) DO UPDATE
         SET encrypted_blob = EXCLUDED.encrypted_blob,
             expires_at = EXCLUDED.expires_at;`,
      [storageRelPath, Number(userId), encryptedBlob, expiresAt || null]
    );

    try {
      await pool.query(
        `UPDATE statement_files
         SET encrypted_blob = $1
         WHERE storage_rel_path = $2
           AND user_id = $3
           AND encrypted_blob IS NULL;`,
        [encryptedBlob, storageRelPath, Number(userId)]
      );
    } catch {
      // statement_files row may be inserted slightly after encryptAndStoreBuffer returns
    }

    return true;
  })()
    .catch((err) => {
      console.warn('[STS FINTECH] Failed to persist encrypted statement blob in PostgreSQL:', err.message);
      return false;
    })
    .finally(() => {
      if (pendingBlobWrites.get(storageRelPath) === writePromise) {
        pendingBlobWrites.delete(storageRelPath);
      }
    });

  pendingBlobWrites.set(storageRelPath, writePromise);
  return writePromise;
}

function getEncryptionKey() {
  const raw = (process.env.STATEMENT_ENCRYPTION_KEY || '').trim();
  if (!raw) {
    const sessionSecret = (process.env.SESSION_SECRET || '').trim();
    if (sessionSecret) {
      return crypto
        .createHash('sha256')
        .update(`sts-fintech-statement-aes256:${sessionSecret}`)
        .digest();
    }
    throw new StatementStorageError(
      'STATEMENT_STORAGE_NOT_CONFIGURED',
      'Statement encryption key is not configured on the server.',
      503
    );
  }

  let keyBuf = null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    keyBuf = Buffer.from(raw, 'hex');
  } else {
    const decoded = Buffer.from(raw, 'base64');
    if (decoded.length === 32) {
      keyBuf = decoded;
    }
  }

  if (!keyBuf || keyBuf.length !== 32) {
    throw new StatementStorageError(
      'STATEMENT_STORAGE_NOT_CONFIGURED',
      'Statement encryption key configuration is invalid (must be 32 bytes hex or base64).',
      503
    );
  }

  return keyBuf;
}

function isStorageConfigured() {
  try {
    getEncryptionKey();
    getStatementStorageRoot();
    return true;
  } catch {
    return false;
  }
}

function isPathInsideOrEqual(candidatePath, forbiddenRoot) {
  const rel = path.relative(forbiddenRoot, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveCanonicalPath(targetPath) {
  const resolved = path.resolve(targetPath);
  if (fs.existsSync(resolved)) {
    return fs.realpathSync(resolved);
  }
  const parent = path.dirname(resolved);
  if (fs.existsSync(parent)) {
    return path.join(fs.realpathSync(parent), path.basename(resolved));
  }
  return resolved;
}

function getStatementStorageRoot() {
  const configured = (process.env.STATEMENT_STORAGE_DIR || '').trim();
  const rawRoot = configured || path.join(os.homedir(), '.sts_fintech_statements');
  const resolved = resolveCanonicalPath(rawRoot);

  for (const repoRoot of WORKSPACE_ROOTS) {
    const canonicalRepo = resolveCanonicalPath(repoRoot);
    if (isPathInsideOrEqual(resolved, canonicalRepo)) {
      throw new StatementStorageError(
        'INVALID_STATEMENT_STORAGE_DIR',
        'Statement storage directory must be located outside application repositories.',
        500
      );
    }
  }

  if (!fs.existsSync(resolved)) {
    fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  }
  try {
    fs.chmodSync(resolved, 0o700);
  } catch {
    // Best-effort permission hardening on platforms that support POSIX modes
  }
  return resolved;
}

function getRetentionHours() {
  const parsed = Number(process.env.STATEMENT_RETENTION_HOURS);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_RETENTION_HOURS;
  }
  return Math.min(MAX_RETENTION_HOURS, Math.max(MIN_RETENTION_HOURS, Math.floor(parsed)));
}

function computeExpiresAt(retentionHours = getRetentionHours()) {
  return new Date(Date.now() + retentionHours * 60 * 60 * 1000);
}

function validateRelativeStoragePath(storageRelPath) {
  if (
    !storageRelPath ||
    typeof storageRelPath !== 'string' ||
    !/^[0-9]+\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.enc$/i.test(
      storageRelPath
    )
  ) {
    throw new StatementStorageError(
      'INVALID_STORAGE_PATH',
      'Invalid encrypted statement storage reference.',
      500
    );
  }
  const root = getStatementStorageRoot();
  const fullPath = path.resolve(root, storageRelPath);
  if (!isPathInsideOrEqual(fullPath, root) || fullPath === root) {
    throw new StatementStorageError(
      'INVALID_STORAGE_PATH',
      'Invalid encrypted statement storage path.',
      500
    );
  }
  return fullPath;
}

function encryptAndStoreBuffer({ userId, buffer, retentionHours = getRetentionHours() }) {
  if (!Number.isInteger(Number(userId)) || Number(userId) <= 0) {
    throw new StatementStorageError('INVALID_USER', 'Valid user ID required for storage.', 400);
  }
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new StatementStorageError('EMPTY_FILE', 'Cannot store an empty file.', 400);
  }

  const key = getEncryptionKey();
  const root = getStatementStorageRoot();
  const userDir = path.join(root, String(Number(userId)));
  if (!fs.existsSync(userDir)) {
    fs.mkdirSync(userDir, { recursive: true, mode: 0o700 });
  }
  try {
    fs.chmodSync(userDir, 0o700);
  } catch {}

  const fileId = crypto.randomUUID();
  const storageRelPath = `${Number(userId)}/${fileId}.enc`;
  const targetPath = validateRelativeStoragePath(storageRelPath);

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(buffer), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const expiresAt = computeExpiresAt(retentionHours);

  fs.writeFileSync(targetPath, encrypted, { mode: 0o600, flag: 'wx' });
  persistEncryptedBlobInDb({
    userId: Number(userId),
    storageRelPath,
    encryptedBlob: encrypted,
    expiresAt,
  }).catch(() => {});

  return {
    storageRelPath,
    encryptionIvHex: iv.toString('hex'),
    encryptionTagHex: authTag.toString('hex'),
    expiresAt,
  };
}

function decryptCiphertextBuffer({ ciphertext, encryptionIvHex, encryptionTagHex }) {
  const key = getEncryptionKey();
  const iv = Buffer.from(encryptionIvHex.trim(), 'hex');
  const tag = Buffer.from(encryptionTagHex.trim(), 'hex');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new StatementStorageError(
      'STORAGE_CORRUPT',
      'Encrypted statement metadata is invalid.',
      500
    );
  }

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function validateReadInputs({ userId, storageRelPath, encryptionIvHex, encryptionTagHex }) {
  if (!storageRelPath || !encryptionIvHex || !encryptionTagHex) {
    throw new StatementStorageError(
      'STORAGE_FILE_EXPIRED_OR_MISSING',
      'Encrypted statement file is no longer available in storage.',
      410
    );
  }
  const expectedPrefix = `${Number(userId)}/`;
  if (!storageRelPath.startsWith(expectedPrefix)) {
    throw new StatementStorageError(
      'STORAGE_ACCESS_DENIED',
      'Statement file does not belong to this user.',
      404
    );
  }
  return validateRelativeStoragePath(storageRelPath);
}

function readAndDecryptBuffer({ userId, storageRelPath, encryptionIvHex, encryptionTagHex }) {
  const fullPath = validateReadInputs({
    userId,
    storageRelPath,
    encryptionIvHex,
    encryptionTagHex,
  });
  if (!fs.existsSync(fullPath)) {
    throw new StatementStorageError(
      'STORAGE_FILE_EXPIRED_OR_MISSING',
      'Encrypted statement file has expired or was removed from storage.',
      410
    );
  }

  const ciphertext = fs.readFileSync(fullPath);
  return decryptCiphertextBuffer({ ciphertext, encryptionIvHex, encryptionTagHex });
}

async function readAndDecryptBufferAsync({
  userId,
  storageRelPath,
  encryptionIvHex,
  encryptionTagHex,
  encryptedBlob = null,
}) {
  const fullPath = validateReadInputs({
    userId,
    storageRelPath,
    encryptionIvHex,
    encryptionTagHex,
  });

  if (fs.existsSync(fullPath)) {
    const ciphertext = fs.readFileSync(fullPath);
    return decryptCiphertextBuffer({ ciphertext, encryptionIvHex, encryptionTagHex });
  }

  const pendingWrite = pendingBlobWrites.get(storageRelPath);
  if (pendingWrite) {
    await pendingWrite.catch(() => {});
  }

  let ciphertext = fs.existsSync(fullPath)
    ? fs.readFileSync(fullPath)
    : Buffer.isBuffer(encryptedBlob) && encryptedBlob.length > 0
    ? encryptedBlob
    : null;

  if (!ciphertext && process.env.DATABASE_URL && pool && typeof pool.query === 'function') {
    const ready = await ensurePgBlobFallbackSchema(pool);
    if (ready) {
      try {
        const fileRes = await pool.query(
          `SELECT encrypted_blob
           FROM statement_files
           WHERE storage_rel_path = $1
             AND user_id = $2
             AND deleted_from_storage_at IS NULL
             AND (expires_at IS NULL OR expires_at > NOW())
           LIMIT 1;`,
          [storageRelPath, Number(userId)]
        );
        if (Buffer.isBuffer(fileRes.rows[0]?.encrypted_blob) && fileRes.rows[0].encrypted_blob.length > 0) {
          ciphertext = fileRes.rows[0].encrypted_blob;
        }
      } catch {
        // Ignore if statement_files doesn't exist in isolated test contexts
      }

      if (!ciphertext) {
        try {
          const blobRes = await pool.query(
            `SELECT encrypted_blob
             FROM statement_storage_blobs
             WHERE storage_rel_path = $1
               AND user_id = $2
               AND (expires_at IS NULL OR expires_at > NOW())
             LIMIT 1;`,
            [storageRelPath, Number(userId)]
          );
          if (Buffer.isBuffer(blobRes.rows[0]?.encrypted_blob) && blobRes.rows[0].encrypted_blob.length > 0) {
            ciphertext = blobRes.rows[0].encrypted_blob;
          }
        } catch (err) {
          console.warn('[STS FINTECH] Failed reading PostgreSQL statement blob fallback:', err.message);
        }
      }
    }
  }

  if (!Buffer.isBuffer(ciphertext) || ciphertext.length === 0) {
    throw new StatementStorageError(
      'STORAGE_FILE_EXPIRED_OR_MISSING',
      'Encrypted statement file has expired or was removed from storage.',
      410
    );
  }

  // Re-materialize onto local ephemeral disk as a best-effort cache after redeploys
  try {
    const dir = path.dirname(fullPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    if (!fs.existsSync(fullPath)) {
      fs.writeFileSync(fullPath, ciphertext, { mode: 0o600 });
    }
  } catch {
    // Best-effort cache restore
  }

  // Backfill statement_files.encrypted_blob if not yet populated
  if (process.env.DATABASE_URL && pool && typeof pool.query === 'function') {
    pool
      .query(
        `UPDATE statement_files
         SET encrypted_blob = $1
         WHERE storage_rel_path = $2
           AND user_id = $3
           AND encrypted_blob IS NULL;`,
        [ciphertext, storageRelPath, Number(userId)]
      )
      .catch(() => {});
  }

  return decryptCiphertextBuffer({ ciphertext, encryptionIvHex, encryptionTagHex });
}

function deleteStoredFile(storageRelPath) {
  if (!storageRelPath) return false;
  let deletedFromDisk = false;
  try {
    const fullPath = validateRelativeStoragePath(storageRelPath);
    if (fs.existsSync(fullPath)) {
      fs.unlinkSync(fullPath);
      deletedFromDisk = true;
    }
  } catch {
    // Never leak filesystem paths or crash delete/cleanup flows
  }

  if (process.env.DATABASE_URL && pool && typeof pool.query === 'function') {
    const pendingWrite = pendingBlobWrites.get(storageRelPath);
    Promise.resolve(pendingWrite)
      .catch(() => {})
      .then(async () => {
        const ready = await ensurePgBlobFallbackSchema(pool);
        if (!ready) return;
        await pool.query(
          `DELETE FROM statement_storage_blobs WHERE storage_rel_path = $1;`,
          [storageRelPath]
        );
        try {
          await pool.query(
            `UPDATE statement_files SET encrypted_blob = NULL WHERE storage_rel_path = $1;`,
            [storageRelPath]
          );
        } catch {}
      })
      .catch(() => {});
  }

  return deletedFromDisk;
}

async function purgeExpiredStatementFiles(customPool = pool) {
  if (!customPool || typeof customPool.query !== 'function') {
    return { purgedFiles: 0, purgedPages: 0 };
  }

  let purgedPages = 0;
  let purgedFiles = 0;

  try {
    await ensurePgBlobFallbackSchema(customPool);

    const expiredPages = await customPool.query(
      `SELECT id, storage_rel_path
       FROM statement_pages
       WHERE expires_at IS NOT NULL
         AND expires_at <= NOW()
         AND deleted_from_storage_at IS NULL;`
    );

    if (expiredPages.rows.length > 0) {
      const pageIds = [];
      for (const row of expiredPages.rows) {
        deleteStoredFile(row.storage_rel_path);
        pageIds.push(row.id);
      }
      await customPool.query(
        `UPDATE statement_pages
         SET deleted_from_storage_at = NOW(),
             storage_rel_path = NULL,
             encryption_iv = NULL,
             encryption_tag = NULL
         WHERE id = ANY($1::uuid[]);`,
        [pageIds]
      );
      purgedPages = pageIds.length;
    }

    const expiredFiles = await customPool.query(
      `SELECT id, storage_rel_path
       FROM statement_files
       WHERE expires_at IS NOT NULL
         AND expires_at <= NOW()
         AND deleted_from_storage_at IS NULL;`
    );

    if (expiredFiles.rows.length > 0) {
      const fileIds = [];
      for (const row of expiredFiles.rows) {
        deleteStoredFile(row.storage_rel_path);
        fileIds.push(row.id);
      }
      await customPool.query(
        `UPDATE statement_files
         SET deleted_from_storage_at = NOW(),
             storage_rel_path = NULL,
             encryption_iv = NULL,
             encryption_tag = NULL,
             encrypted_blob = NULL,
             updated_at = NOW()
         WHERE id = ANY($1::uuid[]);`,
        [fileIds]
      );
      purgedFiles = fileIds.length;
    }

    await customPool
      .query(
        `DELETE FROM statement_storage_blobs
         WHERE expires_at IS NOT NULL
           AND expires_at <= NOW();`
      )
      .catch(() => {});
  } catch (err) {
    console.warn('[STS FINTECH] Statement expiry purge warning:', err.message);
  }

  return { purgedFiles, purgedPages };
}

module.exports = {
  StatementStorageError,
  DEFAULT_RETENTION_HOURS,
  getEncryptionKey,
  isStorageConfigured,
  getStatementStorageRoot,
  getRetentionHours,
  computeExpiresAt,
  encryptAndStoreBuffer,
  readAndDecryptBuffer,
  readAndDecryptBufferAsync,
  deleteStoredFile,
  purgeExpiredStatementFiles,
  persistEncryptedBlobInDb,
};
