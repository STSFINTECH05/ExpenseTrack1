const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const WORKSPACE_ROOTS = [
  path.resolve(__dirname, '..'),
  path.resolve(__dirname, '../..'),
];

const DEFAULT_RETENTION_HOURS = 24;
const MIN_RETENTION_HOURS = 1;
const MAX_RETENTION_HOURS = 24 * 365; // 1 year cap

class StatementStorageError extends Error {
  constructor(code, message, status = 500) {
    super(message);
    this.name = 'StatementStorageError';
    this.code = code;
    this.status = status;
  }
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

  fs.writeFileSync(targetPath, encrypted, { mode: 0o600, flag: 'wx' });

  return {
    storageRelPath,
    encryptionIvHex: iv.toString('hex'),
    encryptionTagHex: authTag.toString('hex'),
    expiresAt: computeExpiresAt(retentionHours),
  };
}

function readAndDecryptBuffer({ userId, storageRelPath, encryptionIvHex, encryptionTagHex }) {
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

  const fullPath = validateRelativeStoragePath(storageRelPath);
  if (!fs.existsSync(fullPath)) {
    throw new StatementStorageError(
      'STORAGE_FILE_EXPIRED_OR_MISSING',
      'Encrypted statement file has expired or was removed from storage.',
      410
    );
  }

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

  const ciphertext = fs.readFileSync(fullPath);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function deleteStoredFile(storageRelPath) {
  if (!storageRelPath) return false;
  try {
    const fullPath = validateRelativeStoragePath(storageRelPath);
    if (fs.existsSync(fullPath)) {
      fs.unlinkSync(fullPath);
      return true;
    }
  } catch {
    // Never leak filesystem paths or crash delete/cleanup flows
  }
  return false;
}

async function purgeExpiredStatementFiles(pool) {
  if (!pool || typeof pool.query !== 'function') {
    return { purgedFiles: 0, purgedPages: 0 };
  }

  let purgedPages = 0;
  let purgedFiles = 0;

  try {
    const expiredPages = await pool.query(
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
      await pool.query(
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

    const expiredFiles = await pool.query(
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
      await pool.query(
        `UPDATE statement_files
         SET deleted_from_storage_at = NOW(),
             storage_rel_path = NULL,
             encryption_iv = NULL,
             encryption_tag = NULL,
             updated_at = NOW()
         WHERE id = ANY($1::uuid[]);`,
        [fileIds]
      );
      purgedFiles = fileIds.length;
    }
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
  deleteStoredFile,
  purgeExpiredStatementFiles,
};
