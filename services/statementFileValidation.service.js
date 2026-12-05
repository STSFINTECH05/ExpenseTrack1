const crypto = require('crypto');
const path = require('path');
const zlib = require('zlib');

const MAX_FILE_BYTES = 25 * 1024 * 1024; // 26,214,400 bytes (25 MiB)
const MAX_BATCH_BYTES = 250 * 1024 * 1024; // 262,144,000 bytes (250 MiB)
const MAX_BATCH_PAGES = 120;

const ALLOWED_FORMATS = ['pdf', 'jpg', 'png', 'heic', 'csv', 'xls', 'xlsx'];
const IMAGE_FORMATS = ['jpg', 'png', 'heic'];

const EXTENSION_TO_FORMAT = {
  '.pdf': 'pdf',
  '.jpg': 'jpg',
  '.jpeg': 'jpg',
  '.png': 'png',
  '.heic': 'heic',
  '.heif': 'heic',
  '.csv': 'csv',
  '.xls': 'xls',
  '.xlsx': 'xlsx',
};

const FORMAT_CANONICAL_MIME = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  png: 'image/png',
  heic: 'image/heic',
  csv: 'text/csv',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

// ZIP / OOXML safety limits
const MAX_ZIP_ENTRIES = 2000;
const MAX_ZIP_UNCOMPRESSED_BYTES = 100 * 1024 * 1024; // 100 MiB
const MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES = 25 * 1024 * 1024; // 25 MiB
const MAX_ZIP_COMPRESSION_RATIO = 100;
const MAX_XLSX_ROWS = 250000;
const MAX_XLSX_CELLS = 500000;

// CSV safety limits
const MAX_CSV_LINES = 250000;
const MAX_CSV_LINE_CHARS = 32768;
const MAX_CSV_COLUMNS = 200;

class StatementValidationError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'StatementValidationError';
    this.code = code;
    this.status = status;
  }
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function computePhotoGroupSha256(pageSha256List) {
  return crypto.createHash('sha256').update(pageSha256List.join(':')).digest('hex');
}

function sanitizeFilename(filename) {
  const base = path.basename(String(filename || 'statement')).replace(/[\x00-\x1f<>:"/\\|?*]+/g, '_');
  const trimmed = base.trim() || 'statement';
  return trimmed.slice(0, 255);
}

// ---------------------------------------------------------------------------
// PDF Standard Security Handler (R=2, R=3, R=4, R=5, R=6) In-Memory Verifier
// ---------------------------------------------------------------------------
const PDF_PADDING = Buffer.from([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41,
  0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80,
  0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);

function md5(buf) {
  return crypto.createHash('md5').update(buf).digest();
}

function rc4(key, data) {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 0xff;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
  }
  const out = Buffer.allocUnsafe(data.length);
  let i = 0;
  j = 0;
  for (let k = 0; k < data.length; k++) {
    i = (i + 1) & 0xff;
    j = (j + s[i]) & 0xff;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
    out[k] = data[k] ^ s[(s[i] + s[j]) & 0xff];
  }
  return out;
}

function padPdfPassword(passwordStr) {
  const raw = Buffer.from(passwordStr || '', 'latin1');
  if (raw.length >= 32) return raw.subarray(0, 32);
  return Buffer.concat([raw, PDF_PADDING.subarray(0, 32 - raw.length)]);
}

function parsePdfStringToken(buf, startIdx) {
  let i = startIdx;
  while (i < buf.length && (buf[i] === 0x20 || buf[i] === 0x09 || buf[i] === 0x0a || buf[i] === 0x0d)) {
    i++;
  }
  if (i >= buf.length) return null;

  // Hex string <...>
  if (buf[i] === 0x3c && buf[i + 1] !== 0x3c) {
    const end = buf.indexOf(0x3e, i + 1);
    if (end === -1) return null;
    const hex = buf.subarray(i + 1, end).toString('ascii').replace(/\s+/g, '');
    const evenHex = hex.length % 2 === 1 ? `${hex}0` : hex;
    return { value: Buffer.from(evenHex, 'hex'), nextIdx: end + 1 };
  }

  // Literal string (...)
  if (buf[i] === 0x28) {
    const out = [];
    let depth = 1;
    i++;
    while (i < buf.length && depth > 0) {
      const ch = buf[i];
      if (ch === 0x5c) {
        // Backslash escape
        i++;
        if (i >= buf.length) break;
        const esc = buf[i];
        if (esc === 0x6e) out.push(0x0a);
        else if (esc === 0x72) out.push(0x0d);
        else if (esc === 0x74) out.push(0x09);
        else if (esc === 0x62) out.push(0x08);
        else if (esc === 0x66) out.push(0x0c);
        else if (esc >= 0x30 && esc <= 0x37) {
          let oct = String.fromCharCode(esc);
          if (i + 1 < buf.length && buf[i + 1] >= 0x30 && buf[i + 1] <= 0x37) {
            i++;
            oct += String.fromCharCode(buf[i]);
            if (i + 1 < buf.length && buf[i + 1] >= 0x30 && buf[i + 1] <= 0x37) {
              i++;
              oct += String.fromCharCode(buf[i]);
            }
          }
          out.push(parseInt(oct, 8) & 0xff);
        } else if (esc === 0x0d) {
          if (i + 1 < buf.length && buf[i + 1] === 0x0a) i++;
        } else if (esc === 0x0a) {
          // escaped newline ignored
        } else {
          out.push(esc);
        }
      } else if (ch === 0x28) {
        depth++;
        out.push(ch);
      } else if (ch === 0x29) {
        depth--;
        if (depth > 0) out.push(ch);
      } else {
        out.push(ch);
      }
      i++;
    }
    return { value: Buffer.from(out), nextIdx: i };
  }

  return null;
}

function findPdfDictBlockContaining(buf, anchorPattern) {
  const text = buf.toString('latin1');
  const match = anchorPattern.exec(text);
  if (!match) return null;

  // Walk backwards to enclosing '<<' and forwards to matching '>>'
  const idx = match.index;
  let start = idx;
  let depth = 0;
  while (start >= 1) {
    if (text[start - 1] === '>' && text[start] === '>') {
      depth++;
      start -= 2;
      continue;
    }
    if (text[start - 1] === '<' && text[start] === '<') {
      if (depth === 0) {
        start -= 1;
        break;
      }
      depth--;
      start -= 2;
      continue;
    }
    start--;
  }
  if (start < 0) return null;

  let end = start + 2;
  depth = 1;
  while (end < buf.length - 1 && depth > 0) {
    if (buf[end] === 0x28) {
      // Skip literal string contents
      const tok = parsePdfStringToken(buf, end);
      if (tok) {
        end = tok.nextIdx;
        continue;
      }
    }
    if (buf[end] === 0x3c && buf[end + 1] === 0x3c) {
      depth++;
      end += 2;
      continue;
    }
    if (buf[end] === 0x3e && buf[end + 1] === 0x3e) {
      depth--;
      end += 2;
      continue;
    }
    end++;
  }
  return { start, end, slice: buf.subarray(start, end) };
}

function extractEncryptMetadata(pdfBuffer) {
  const latin1 = pdfBuffer.toString('latin1');
  const encryptRefMatch = /\/Encrypt\s+(\d+)\s+\d+\s+R/.exec(latin1);
  let encryptBlock = null;

  if (encryptRefMatch) {
    const objId = encryptRefMatch[1];
    const objRegex = new RegExp(`(?:^|[\\r\\n\\s])${objId}\\s+\\d+\\s+obj\\b[\\s\\S]{0,4000}?<<`, 'm');
    const objMatch = objRegex.exec(latin1);
    if (objMatch) {
      const dictStart = objMatch.index + objMatch[0].length - 2;
      encryptBlock = findPdfDictBlockContaining(
        pdfBuffer.subarray(dictStart, Math.min(pdfBuffer.length, dictStart + 8192)),
        /\/Filter|\/V\s+\d|\/R\s+\d|\/U\b|\/O\b/
      );
    }
  }

  if (!encryptBlock) {
    encryptBlock = findPdfDictBlockContaining(pdfBuffer, /\/Filter\s*\/Standard/);
  }

  const trailerMatch = /\/ID\s*\[\s*(<[^>]+>|\([^)]*\))/.exec(latin1);
  let docId0 = Buffer.alloc(0);
  if (trailerMatch) {
    const parsedId = parsePdfStringToken(Buffer.from(trailerMatch[1], 'latin1'), 0);
    if (parsedId) docId0 = parsedId.value;
  }

  if (!encryptBlock) {
    return { isEncrypted: /\/Encrypt\b/.test(latin1), parseable: false };
  }

  const dictBuf = encryptBlock.slice;
  const dictText = dictBuf.toString('latin1');
  const vMatch = /\/V\s+(\d+)/.exec(dictText);
  const rMatch = /\/R\s+(\d+)/.exec(dictText);
  const lenMatch = /\/Length\s+(\d+)/.exec(dictText);
  const pMatch = /\/P\s+(-?\d+)/.exec(dictText);

  const readKeyBytes = (keyName) => {
    const regex = new RegExp(`\\/${keyName}(?=[\\s<\\(])`);
    const m = regex.exec(dictText);
    if (!m) return null;
    const tok = parsePdfStringToken(dictBuf, m.index + m[0].length);
    return tok ? tok.value : null;
  };

  return {
    isEncrypted: true,
    parseable: true,
    v: vMatch ? Number(vMatch[1]) : 1,
    r: rMatch ? Number(rMatch[1]) : 2,
    keyLengthBits: lenMatch ? Number(lenMatch[1]) : 40,
    p: pMatch ? Number(pMatch[1]) : 0,
    o: readKeyBytes('O'),
    u: readKeyBytes('U'),
    docId0,
  };
}

function computePdfR2ToR4Key(passwordBytes, meta) {
  const keyLenBytes = meta.r === 2 ? 5 : Math.max(5, Math.min(16, Math.floor((meta.keyLengthBits || 128) / 8)));
  const pBuf = Buffer.alloc(4);
  pBuf.writeInt32LE(meta.p | 0, 0);

  let hashInput = Buffer.concat([
    padPdfPassword(passwordBytes),
    meta.o.subarray(0, 32),
    pBuf,
    meta.docId0 || Buffer.alloc(0),
  ]);
  let digest = md5(hashInput);

  if (meta.r >= 3) {
    for (let i = 0; i < 50; i++) {
      digest = md5(digest.subarray(0, keyLenBytes));
    }
  }
  return digest.subarray(0, keyLenBytes);
}

function verifyPdfR2ToR4UserPassword(passwordStr, meta) {
  if (!meta.o || meta.o.length < 32 || !meta.u || meta.u.length < 32) return false;
  const encKey = computePdfR2ToR4Key(passwordStr, meta);

  if (meta.r === 2) {
    const computedU = rc4(encKey, PDF_PADDING);
    return crypto.timingSafeEqual(computedU.subarray(0, 32), meta.u.subarray(0, 32));
  }

  let digest = md5(Buffer.concat([PDF_PADDING, meta.docId0 || Buffer.alloc(0)]));
  let encrypted = rc4(encKey, digest);
  for (let i = 1; i <= 19; i++) {
    const iterKey = Buffer.alloc(encKey.length);
    for (let k = 0; k < encKey.length; k++) iterKey[k] = encKey[k] ^ i;
    encrypted = rc4(iterKey, encrypted);
  }
  return crypto.timingSafeEqual(encrypted.subarray(0, 16), meta.u.subarray(0, 16));
}

function verifyPdfR2ToR4OwnerPassword(ownerPasswordStr, meta) {
  if (!meta.o || meta.o.length < 32) return false;
  let digest = md5(padPdfPassword(ownerPasswordStr));
  const keyLenBytes = meta.r === 2 ? 5 : Math.max(5, Math.min(16, Math.floor((meta.keyLengthBits || 128) / 8)));

  if (meta.r >= 3) {
    for (let i = 0; i < 50; i++) digest = md5(digest);
  }
  const ownerKey = digest.subarray(0, keyLenBytes);

  let recoveredUserPad;
  if (meta.r === 2) {
    recoveredUserPad = rc4(ownerKey, meta.o.subarray(0, 32));
  } else {
    let curr = Buffer.from(meta.o.subarray(0, 32));
    for (let i = 19; i >= 0; i--) {
      const iterKey = Buffer.alloc(ownerKey.length);
      for (let k = 0; k < ownerKey.length; k++) iterKey[k] = ownerKey[k] ^ i;
      curr = rc4(iterKey, curr);
    }
    recoveredUserPad = curr;
  }
  return verifyPdfR2ToR4UserPassword(recoveredUserPad.toString('latin1'), meta);
}

function computeR6HardenedHash(passwordUtf8, validationSalt, userKeyBytes48 = Buffer.alloc(0)) {
  let k = crypto.createHash('sha256').update(Buffer.concat([passwordUtf8, validationSalt, userKeyBytes48])).digest();
  let round = 0;
  let lastByte = 0;
  while (round < 64 || lastByte > round - 32) {
    const k1Unit = Buffer.concat([passwordUtf8, k, userKeyBytes48]);
    const k1 = Buffer.concat(Array(64).fill(k1Unit));
    const cipher = crypto.createCipheriv('aes-128-cbc', k.subarray(0, 16), k.subarray(16, 32));
    cipher.setAutoPadding(false);
    const e = Buffer.concat([cipher.update(k1), cipher.final()]);

    let mod3 = 0;
    for (let i = 0; i < 16; i++) mod3 += e[i];
    mod3 %= 3;

    const alg = mod3 === 0 ? 'sha256' : mod3 === 1 ? 'sha384' : 'sha512';
    k = crypto.createHash(alg).update(e).digest();
    lastByte = e[e.length - 1];
    round++;
    if (round > 4096) break;
  }
  return k.subarray(0, 32);
}

function verifyPdfR5ToR6Password(passwordStr, meta) {
  const pwdUtf8 = Buffer.from(String(passwordStr || ''), 'utf8').subarray(0, 127);
  const check = (entryBytes, userKeyForOwner) => {
    if (!entryBytes || entryBytes.length < 40) return false;
    const expectedHash = entryBytes.subarray(0, 32);
    const validationSalt = entryBytes.subarray(32, 40);
    if (meta.r === 5) {
      const h = crypto
        .createHash('sha256')
        .update(Buffer.concat([pwdUtf8, validationSalt, userKeyForOwner]))
        .digest();
      return crypto.timingSafeEqual(h, expectedHash);
    }
    const h = computeR6HardenedHash(pwdUtf8, validationSalt, userKeyForOwner);
    return crypto.timingSafeEqual(h, expectedHash);
  };

  if (check(meta.u, Buffer.alloc(0))) return true;
  if (meta.u && meta.u.length >= 48 && check(meta.o, meta.u.subarray(0, 48))) return true;
  return false;
}

function verifyPdfPassword(pdfBuffer, passwordStr) {
  const meta = extractEncryptMetadata(pdfBuffer);
  if (!meta.isEncrypted) {
    return { isEncrypted: false, unlocked: true, needsPassword: false };
  }
  if (!passwordStr || typeof passwordStr !== 'string') {
    return { isEncrypted: true, unlocked: false, needsPassword: true, meta };
  }
  if (!meta.parseable) {
    return { isEncrypted: true, unlocked: false, needsPassword: true, meta };
  }

  let matched = false;
  if (meta.r >= 2 && meta.r <= 4) {
    matched =
      verifyPdfR2ToR4UserPassword(passwordStr, meta) ||
      verifyPdfR2ToR4OwnerPassword(passwordStr, meta);
  } else if (meta.r === 5 || meta.r === 6) {
    matched = verifyPdfR5ToR6Password(passwordStr, meta);
  }

  return {
    isEncrypted: true,
    unlocked: matched,
    needsPassword: !matched,
    meta,
  };
}

function estimatePdfPageCount(pdfBuffer) {
  const text = pdfBuffer.toString('latin1');
  // Look for /Type /Page (not /Pages)
  const pageMatches = text.match(/\/Type\s*\/Page\b(?!s)/g);
  if (pageMatches && pageMatches.length > 0) {
    return pageMatches.length;
  }
  // Fallback to root /Pages /Count N
  const countMatches = [...text.matchAll(/\/Count\s+(\d+)/g)].map((m) => Number(m[1]));
  if (countMatches.length > 0) {
    return Math.max(...countMatches);
  }
  return 1;
}

// ---------------------------------------------------------------------------
// Real Magic-Byte & Structural Container Validators
// ---------------------------------------------------------------------------
function validatePdfBuffer(buffer, password) {
  const headText = buffer.subarray(0, Math.min(64, buffer.length)).toString('latin1').trimStart();
  if (!headText.startsWith('%PDF-')) {
    return null;
  }
  const fullLatin1 = buffer.toString('latin1');
  if (!fullLatin1.includes('%%EOF') && !fullLatin1.includes('endobj') && !fullLatin1.includes('/Root')) {
    throw new StatementValidationError('CORRUPT_PDF', 'Uploaded PDF file appears truncated or corrupted.');
  }
  const pageCount = estimatePdfPageCount(buffer);
  if (pageCount > MAX_BATCH_PAGES) {
    throw new StatementValidationError(
      'TOO_MANY_PAGES',
      `PDF has ${pageCount} pages, exceeding the ${MAX_BATCH_PAGES}-page limit.`
    );
  }

  const pwdCheck = verifyPdfPassword(buffer, password);
  return {
    format: 'pdf',
    mimeType: FORMAT_CANONICAL_MIME.pdf,
    pageCount,
    isPasswordProtected: pwdCheck.isEncrypted,
    needsPassword: pwdCheck.needsPassword,
    unlocked: pwdCheck.unlocked,
    hadWrongPassword: Boolean(pwdCheck.isEncrypted && password && !pwdCheck.unlocked),
  };
}

function validatePngBuffer(buffer) {
  if (buffer.length < 24) return null;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buffer.subarray(0, 8).equals(sig)) return null;
  if (buffer.subarray(12, 16).toString('ascii') !== 'IHDR') {
    throw new StatementValidationError('CORRUPT_IMAGE', 'PNG image is missing valid IHDR header.');
  }
  return {
    format: 'png',
    mimeType: FORMAT_CANONICAL_MIME.png,
    pageCount: 1,
    isPasswordProtected: false,
    needsPassword: false,
    unlocked: true,
  };
}

function validateJpgBuffer(buffer) {
  if (buffer.length < 4) return null;
  if (buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) return null;
  return {
    format: 'jpg',
    mimeType: FORMAT_CANONICAL_MIME.jpg,
    pageCount: 1,
    isPasswordProtected: false,
    needsPassword: false,
    unlocked: true,
  };
}

function validateHeicBuffer(buffer) {
  if (buffer.length < 16) return null;
  if (buffer.subarray(4, 8).toString('ascii') !== 'ftyp') return null;
  const boxSize = Math.min(buffer.readUInt32BE(0), Math.min(buffer.length, 128));
  if (boxSize < 12) return null;
  const heicBrands = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1']);
  const majorBrand = buffer.subarray(8, 12).toString('ascii');
  let matched = heicBrands.has(majorBrand);
  for (let off = 16; !matched && off + 4 <= boxSize; off += 4) {
    if (heicBrands.has(buffer.subarray(off, off + 4).toString('ascii'))) {
      matched = true;
    }
  }
  if (!matched) return null;
  return {
    format: 'heic',
    mimeType: FORMAT_CANONICAL_MIME.heic,
    pageCount: 1,
    isPasswordProtected: false,
    needsPassword: false,
    unlocked: true,
  };
}

function validateXlsOle2Buffer(buffer) {
  if (buffer.length < 512) return null;
  const oleSig = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  if (!buffer.subarray(0, 8).equals(oleSig)) return null;

  // Validate sector shift and bounds
  const sectorShift = buffer.readUInt16LE(30);
  if (sectorShift !== 9 && sectorShift !== 12) {
    throw new StatementValidationError('CORRUPT_EXCEL', 'Invalid XLS container sector size.');
  }
  const sectorSize = 1 << sectorShift;
  const firstDirSector = buffer.readInt32LE(48);
  if (firstDirSector < 0) {
    throw new StatementValidationError('CORRUPT_EXCEL', 'XLS file has no directory stream.');
  }

  // Scan directory entries within bounded sectors for Workbook/Book & VBA macros
  const maxDirectoryBytes = Math.min(buffer.length, 2 * 1024 * 1024);
  let hasWorkbookStream = false;
  let hasMacroStream = false;

  // Scan 128-byte CFBF directory slots safely starting at sector offsets
  const dirOffset = 512 + firstDirSector * sectorSize;
  for (let pos = dirOffset; pos + 128 <= maxDirectoryBytes && pos - dirOffset < 256 * 128; pos += 128) {
    const nameLen = buffer.readUInt16LE(pos + 64);
    if (nameLen >= 4 && nameLen <= 64) {
      const entryName = buffer.subarray(pos, pos + nameLen - 2).toString('utf16le');
      const lower = entryName.toLowerCase();
      if (lower === 'workbook' || lower === 'book') {
        hasWorkbookStream = true;
      }
      if (lower.includes('vba') || lower === 'macros') {
        hasMacroStream = true;
      }
    }
  }

  if (hasMacroStream) {
    throw new StatementValidationError(
      'UNSAFE_SPREADSHEET_MACRO',
      'Macro-enabled XLS files are blocked for security.'
    );
  }
  if (!hasWorkbookStream) {
    throw new StatementValidationError(
      'INVALID_FILE_SIGNATURE',
      'OLE2 file does not contain an Excel Workbook stream.'
    );
  }

  return {
    format: 'xls',
    mimeType: FORMAT_CANONICAL_MIME.xls,
    pageCount: 1,
    isPasswordProtected: false,
    needsPassword: false,
    unlocked: true,
  };
}

function parseZipAndValidateXlsx(buffer) {
  if (buffer.length < 30) return null;
  if (buffer[0] !== 0x50 || buffer[1] !== 0x4b || buffer[2] !== 0x03 || buffer[3] !== 0x04) {
    return null;
  }

  // Locate End of Central Directory (PK\x05\x06) from end of buffer (max comment 65535)
  const searchStart = Math.max(0, buffer.length - 65557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= searchStart; i--) {
    if (
      buffer[i] === 0x50 &&
      buffer[i + 1] === 0x4b &&
      buffer[i + 2] === 0x05 &&
      buffer[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new StatementValidationError('CORRUPT_EXCEL', 'XLSX archive is missing central directory.');
  }

  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (entryCount > MAX_ZIP_ENTRIES) {
    throw new StatementValidationError(
      'UNSAFE_ARCHIVE_BOMB',
      `XLSX archive contains too many entries (${entryCount}).`
    );
  }
  if (cdOffset + cdSize > buffer.length || cdOffset > eocdOffset) {
    throw new StatementValidationError('CORRUPT_EXCEL', 'XLSX archive central directory is corrupt.');
  }

  let cursor = cdOffset;
  let totalUncompressed = 0;
  let hasContentTypes = false;
  let hasWorkbook = false;
  let totalCells = 0;
  let totalRows = 0;

  for (let idx = 0; idx < entryCount; idx++) {
    if (cursor + 46 > buffer.length) {
      throw new StatementValidationError('CORRUPT_EXCEL', 'Truncated XLSX central directory entry.');
    }
    if (
      buffer[cursor] !== 0x50 ||
      buffer[cursor + 1] !== 0x4b ||
      buffer[cursor + 2] !== 0x01 ||
      buffer[cursor + 3] !== 0x02
    ) {
      throw new StatementValidationError('CORRUPT_EXCEL', 'Invalid XLSX central directory signature.');
    }

    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    if (cursor + 46 + nameLen > buffer.length) {
      throw new StatementValidationError('CORRUPT_EXCEL', 'Invalid XLSX entry filename bounds.');
    }
    const entryName = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    const lowerName = entryName.toLowerCase();
    cursor += 46 + nameLen + extraLen + commentLen;

    if (entryName.includes('..') || path.isAbsolute(entryName)) {
      throw new StatementValidationError('UNSAFE_ARCHIVE_PATH', 'XLSX archive contains unsafe path traversal.');
    }
    if (lowerName.endsWith('vbaproject.bin') || lowerName.includes('macros/')) {
      throw new StatementValidationError(
        'UNSAFE_SPREADSHEET_MACRO',
        'Macro-enabled Excel archives are blocked for security.'
      );
    }
    if (lowerName.startsWith('xl/externallinks/')) {
      throw new StatementValidationError(
        'UNSAFE_EXTERNAL_LINK',
        'Excel files with external data links are blocked for security.'
      );
    }

    if (uncompressedSize > MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES) {
      throw new StatementValidationError(
        'UNSAFE_ARCHIVE_BOMB',
        'XLSX entry exceeds maximum safe uncompressed size.'
      );
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new StatementValidationError(
        'UNSAFE_ARCHIVE_BOMB',
        'XLSX archive exceeds maximum safe uncompressed total size (ZIP bomb guard).'
      );
    }
    if (
      uncompressedSize > 1024 * 1024 &&
      (compressedSize === 0 || uncompressedSize / compressedSize > MAX_ZIP_COMPRESSION_RATIO)
    ) {
      throw new StatementValidationError(
        'UNSAFE_ARCHIVE_BOMB',
        'XLSX archive compression ratio exceeds safe threshold (ZIP bomb guard).'
      );
    }

    if (lowerName === '[content_types].xml') hasContentTypes = true;
    if (lowerName === 'xl/workbook.xml') hasWorkbook = true;

    // Inflate XML & relationship entries with hard maxOutputLength to defeat spoofed headers
    if (lowerName.endsWith('.xml') || lowerName.endsWith('.rels')) {
      if (
        localHeaderOffset + 30 > buffer.length ||
        buffer[localHeaderOffset] !== 0x50 ||
        buffer[localHeaderOffset + 1] !== 0x4b ||
        buffer[localHeaderOffset + 2] !== 0x03 ||
        buffer[localHeaderOffset + 3] !== 0x04
      ) {
        throw new StatementValidationError('CORRUPT_EXCEL', 'Invalid XLSX local file header.');
      }
      const lhNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
      const lhExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > buffer.length) {
        throw new StatementValidationError('CORRUPT_EXCEL', 'Truncated XLSX entry payload.');
      }
      const payloadSlice = buffer.subarray(dataStart, dataEnd);
      let xmlBuf;
      try {
        if (compressionMethod === 0) {
          if (payloadSlice.length > MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES) {
            throw new StatementValidationError('UNSAFE_ARCHIVE_BOMB', 'XLSX XML entry too large.');
          }
          xmlBuf = payloadSlice;
        } else if (compressionMethod === 8) {
          xmlBuf = zlib.inflateRawSync(payloadSlice, {
            maxOutputLength: MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES,
          });
        } else {
          throw new StatementValidationError('CORRUPT_EXCEL', 'Unsupported XLSX compression method.');
        }
      } catch (zErr) {
        if (zErr instanceof StatementValidationError) throw zErr;
        if (zErr.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength/i.test(zErr.message)) {
          throw new StatementValidationError(
            'UNSAFE_ARCHIVE_BOMB',
            'XLSX entry expanded beyond safe limit (ZIP bomb guard).'
          );
        }
        throw new StatementValidationError('CORRUPT_EXCEL', 'Corrupted XLSX XML stream.');
      }

      const xmlText = xmlBuf.toString('utf8');
      if (/<!DOCTYPE\b|<!ENTITY\b/i.test(xmlText)) {
        throw new StatementValidationError(
          'UNSAFE_XML_ENTITY',
          'XLSX XML contains forbidden DOCTYPE/ENTITY declarations (XXE guard).'
        );
      }
      if (lowerName.endsWith('.rels') && /TargetMode\s*=\s*["']External["']/i.test(xmlText)) {
        throw new StatementValidationError(
          'UNSAFE_EXTERNAL_LINK',
          'XLSX relationships contain forbidden external targets.'
        );
      }
      if (/^xl\/worksheets\/sheet\d+\.xml$/.test(lowerName)) {
        const rowCount = (xmlText.match(/<row\b/g) || []).length;
        const cellCount = (xmlText.match(/<c\b/g) || []).length;
        totalRows += rowCount;
        totalCells += cellCount;
        if (totalRows > MAX_XLSX_ROWS || totalCells > MAX_XLSX_CELLS) {
          throw new StatementValidationError(
            'SPREADSHEET_TOO_COMPLEX',
            'Excel workbook exceeds safe row/cell count limits.'
          );
        }
      }
    }
  }

  if (!hasContentTypes || !hasWorkbook) {
    throw new StatementValidationError(
      'INVALID_FILE_SIGNATURE',
      'ZIP archive is not a valid Excel (.xlsx) workbook.'
    );
  }

  return {
    format: 'xlsx',
    mimeType: FORMAT_CANONICAL_MIME.xlsx,
    pageCount: 1,
    isPasswordProtected: false,
    needsPassword: false,
    unlocked: true,
  };
}

function validateCsvBuffer(buffer) {
  if (buffer.includes(0x00)) {
    return null; // Binary file
  }
  // Reject executable / archive / PDF signatures pretending to be CSV
  const head = buffer.subarray(0, 8);
  if (
    head.subarray(0, 5).toString('latin1') === '%PDF-' ||
    head.subarray(0, 2).toString('ascii') === 'MZ' ||
    head.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) ||
    head.subarray(0, 2).toString('ascii') === 'PK'
  ) {
    return null;
  }

  let text;
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    text = decoder.decode(buffer);
  } catch {
    return null;
  }

  if (text.startsWith('\uFEFF')) text = text.slice(1);
  const trimmed = text.trim();
  if (!trimmed) {
    throw new StatementValidationError('EMPTY_FILE', 'CSV file is empty.');
  }

  // Ensure printable ratio is high (reject opaque binary text)
  let printable = 0;
  const sampleLen = Math.min(text.length, 65536);
  for (let i = 0; i < sampleLen; i++) {
    const code = text.charCodeAt(i);
    if (code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127)) {
      printable++;
    }
  }
  if (printable / sampleLen < 0.85) {
    return null;
  }

  const lines = trimmed.split(/\r\n|\n|\r/);
  if (lines.length > MAX_CSV_LINES) {
    throw new StatementValidationError(
      'SPREADSHEET_TOO_COMPLEX',
      `CSV exceeds maximum line limit (${MAX_CSV_LINES}).`
    );
  }
  for (let i = 0; i < Math.min(lines.length, 2000); i++) {
    if (lines[i].length > MAX_CSV_LINE_CHARS) {
      throw new StatementValidationError(
        'SPREADSHEET_TOO_COMPLEX',
        'CSV contains an excessively long line.'
      );
    }
    const commaEstimate = lines[i].split(',').length;
    if (commaEstimate > MAX_CSV_COLUMNS) {
      throw new StatementValidationError(
        'SPREADSHEET_TOO_COMPLEX',
        'CSV exceeds maximum column count.'
      );
    }
  }

  return {
    format: 'csv',
    mimeType: FORMAT_CANONICAL_MIME.csv,
    pageCount: 1,
    isPasswordProtected: false,
    needsPassword: false,
    unlocked: true,
  };
}

function validateXlsTextOrHtmlFallbackBuffer(buffer) {
  if (buffer.includes(0x00)) {
    return null;
  }
  const head = buffer.subarray(0, 8);
  if (
    head.subarray(0, 5).toString('latin1') === '%PDF-' ||
    head.subarray(0, 2).toString('ascii') === 'MZ' ||
    head.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) ||
    head.subarray(0, 2).toString('ascii') === 'PK'
  ) {
    return null;
  }

  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    text = buffer.toString('latin1');
  }

  if (text.startsWith('\uFEFF')) text = text.slice(1);
  const trimmed = text.trim();
  if (!trimmed) {
    throw new StatementValidationError('EMPTY_FILE', 'XLS file is empty.');
  }

  let printable = 0;
  const sampleLen = Math.min(text.length, 65536);
  for (let i = 0; i < sampleLen; i++) {
    const code = text.charCodeAt(i);
    if (code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127)) {
      printable++;
    }
  }
  if (sampleLen === 0 || printable / sampleLen < 0.85) {
    return null;
  }

  const headLower = trimmed.slice(0, 8192).toLowerCase();
  const looksLikeHtml =
    headLower.includes('<table') ||
    headLower.includes('<html') ||
    headLower.includes('<!doctype html') ||
    headLower.includes('<tr');

  if (looksLikeHtml) {
    if (/<!ENTITY\b|<script\b|javascript:/i.test(text)) {
      throw new StatementValidationError(
        'UNSAFE_HTML_XLS',
        'HTML .xls export contains forbidden active scripts or XML entity declarations.'
      );
    }
    const lower = text.toLowerCase();
    if (!lower.includes('<table') || !lower.includes('<tr')) {
      return null;
    }
    return {
      format: 'xls',
      mimeType: FORMAT_CANONICAL_MIME.xls,
      pageCount: 1,
      isPasswordProtected: false,
      needsPassword: false,
      unlocked: true,
    };
  }

  // Tab-separated .xls bank export
  const lines = trimmed.split(/\r\n|\n|\r/);
  if (lines.length > MAX_CSV_LINES) {
    throw new StatementValidationError(
      'SPREADSHEET_TOO_COMPLEX',
      `TSV .xls exceeds maximum line limit (${MAX_CSV_LINES}).`
    );
  }
  const tabLines = lines.filter((ln) => ln.includes('\t'));
  if (tabLines.length >= 2) {
    for (let i = 0; i < Math.min(lines.length, 2000); i++) {
      if (lines[i].length > MAX_CSV_LINE_CHARS) {
        throw new StatementValidationError(
          'SPREADSHEET_TOO_COMPLEX',
          'TSV .xls contains an excessively long line.'
        );
      }
      if (lines[i].split('\t').length > MAX_CSV_COLUMNS) {
        throw new StatementValidationError(
          'SPREADSHEET_TOO_COMPLEX',
          'TSV .xls exceeds maximum column count.'
        );
      }
    }
    return {
      format: 'xls',
      mimeType: FORMAT_CANONICAL_MIME.xls,
      pageCount: 1,
      isPasswordProtected: false,
      needsPassword: false,
      unlocked: true,
    };
  }

  return null;
}

function inspectAndValidateUploadedFile({ buffer, originalFilename, password = null }) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new StatementValidationError('EMPTY_FILE', 'Uploaded file is empty.');
  }
  if (buffer.length > MAX_FILE_BYTES) {
    throw new StatementValidationError(
      'FILE_TOO_LARGE',
      `File exceeds maximum allowed per-file limit of ${MAX_FILE_BYTES / (1024 * 1024)} MB.`
    );
  }

  const safeName = sanitizeFilename(originalFilename);
  const ext = path.extname(safeName).toLowerCase();
  const expectedFormat = EXTENSION_TO_FORMAT[ext] || null;
  if (ext && !expectedFormat) {
    throw new StatementValidationError(
      'UNSUPPORTED_FILE_TYPE',
      `Unsupported file extension "${ext}". Allowed: PDF, JPG, PNG, HEIC, CSV, XLS, XLSX.`
    );
  }

  // Inspect actual binary signatures (ordered from strict magic-bytes to text CSV)
  const detected =
    validatePdfBuffer(buffer, password) ||
    validatePngBuffer(buffer) ||
    validateJpgBuffer(buffer) ||
    validateHeicBuffer(buffer) ||
    validateXlsOle2Buffer(buffer) ||
    parseZipAndValidateXlsx(buffer) ||
    (expectedFormat === 'xls' ? validateXlsTextOrHtmlFallbackBuffer(buffer) : null) ||
    (expectedFormat === 'csv' || !ext ? validateCsvBuffer(buffer) : null);

  if (!detected) {
    throw new StatementValidationError(
      'INVALID_FILE_SIGNATURE',
      `File "${safeName}" failed real file-type signature verification.`
    );
  }

  if (expectedFormat && expectedFormat !== detected.format) {
    throw new StatementValidationError(
      'FILE_TYPE_MISMATCH',
      `File "${safeName}" extension (${expectedFormat.toUpperCase()}) does not match actual content (${detected.format.toUpperCase()}).`
    );
  }

  return {
    ...detected,
    originalFilename: safeName,
    fileSizeBytes: buffer.length,
    fileSha256: sha256Hex(buffer),
  };
}

module.exports = {
  MAX_FILE_BYTES,
  MAX_BATCH_BYTES,
  MAX_BATCH_PAGES,
  ALLOWED_FORMATS,
  IMAGE_FORMATS,
  EXTENSION_TO_FORMAT,
  FORMAT_CANONICAL_MIME,
  StatementValidationError,
  sha256Hex,
  computePhotoGroupSha256,
  sanitizeFilename,
  verifyPdfPassword,
  inspectAndValidateUploadedFile,
};
