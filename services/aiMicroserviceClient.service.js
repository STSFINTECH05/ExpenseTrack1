/**
 * STS FINTECH PRIVATE LIMITED
 * AI Microservice Client Service (Step 7.4B-3 - Phase 1)
 *
 * Secure server-to-server HTTP client providing authenticated communication
 * between ExpenseTrack1 backend and the private FastAPI AI Financial Intelligence microservice.
 *
 * Cryptographic Protocol & Architecture:
 * - HMAC-SHA256 canonical request signature:
 *     METHOD\nPATH\nTIMESTAMP\nNONCE\nSHA256(BODY_BYTES)
 * - Headers: X-STS-Timestamp, X-STS-Nonce, X-STS-Signature
 * - Nonce generated using crypto.randomUUID()
 * - Timestamp generated using Math.floor(Date.now() / 1000)
 * - Single serialization of JSON payloads (hashes exact wire bytes)
 * - Native Node.js built-ins: crypto, fetch, AbortSignal.timeout
 * - Host confinement: credentials/headers strictly locked to configured AI microservice
 * - Privacy-hardened: zero logging of keys, secrets, request bodies, or financial data
 */

const crypto = require('crypto');

// Configuration defaults
const DEFAULT_MICROSERVICE_URL = 'http://127.0.0.1:8000';
const DEFAULT_TIMEOUT_MS = 10000;
const MIN_SECRET_KEY_LENGTH = 32;
const ALLOWED_METHODS = ['GET', 'POST'];

/**
 * Custom error class for AI Microservice operations
 */
class AiMicroserviceError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'AiMicroserviceError';
    this.code = options.code || 'AI_MICROSERVICE_ERROR';
    this.statusCode = options.statusCode || 500;
    this.endpoint = options.endpoint || null;
    this.details = options.details || null;
  }
}

/**
 * Normalizes and validates the base URL for the AI microservice.
 * Strictly permits only http: and https: protocols.
 *
 * @param {string} rawUrl
 * @returns {string} Normalized base URL without trailing slashes (e.g. "http://127.0.0.1:8000")
 */
function normalizeBaseUrl(rawUrl) {
  const urlStr = (rawUrl || DEFAULT_MICROSERVICE_URL).trim();
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch (err) {
    throw new AiMicroserviceError(
      `Configuration Error: Malformed STS_AI_MICROSERVICE_URL '${urlStr}': ${err.message}`,
      { code: 'CONFIG_ERROR', statusCode: 500 }
    );
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AiMicroserviceError(
      `Configuration Error: Unsupported protocol '${parsed.protocol}' in STS_AI_MICROSERVICE_URL. Only 'http:' and 'https:' are permitted.`,
      { code: 'CONFIG_ERROR', statusCode: 500 }
    );
  }

  return `${parsed.protocol}//${parsed.host}`;
}

/**
 * Retrieves client configuration from environment variables with safe defaults.
 * NOTE: Never returns or exposes the secret key in the returned config object.
 *
 * @returns {{ baseUrl: string, timeoutMs: number, hasKey: boolean }}
 */
function getConfig() {
  const baseUrl = normalizeBaseUrl(process.env.STS_AI_MICROSERVICE_URL);

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  const rawTimeout = process.env.STS_AI_MICROSERVICE_TIMEOUT_MS;
  if (rawTimeout !== undefined && rawTimeout !== null && rawTimeout !== '') {
    const parsed = parseInt(rawTimeout, 10);
    if (!Number.isNaN(parsed) && parsed > 0) {
      timeoutMs = parsed;
    }
  }

  const rawKey = (
    process.env.STS_AI_MICROSERVICE_KEY ||
    process.env.STS_INTERNAL_SERVICE_KEY ||
    ''
  ).trim();
  const hasKey = Boolean(rawKey && rawKey.length >= MIN_SECRET_KEY_LENGTH);

  return {
    baseUrl,
    timeoutMs,
    hasKey,
  };
}

/**
 * Retrieves the shared HMAC secret key from the environment.
 * Validates presence and minimum key length (>= 32 chars).
 *
 * @returns {string}
 */
function getSecretKey() {
  const key = (
    process.env.STS_AI_MICROSERVICE_KEY ||
    process.env.STS_INTERNAL_SERVICE_KEY ||
    ''
  ).trim();
  if (!key) {
    throw new AiMicroserviceError(
      'Security Violation: STS_AI_MICROSERVICE_KEY is not configured in environment.',
      { code: 'MISSING_SECRET_KEY', statusCode: 500 }
    );
  }
  if (key.length < MIN_SECRET_KEY_LENGTH) {
    throw new AiMicroserviceError(
      `Security Violation: STS_AI_MICROSERVICE_KEY is too short (${key.length} characters). Minimum ${MIN_SECRET_KEY_LENGTH} characters required.`,
      { code: 'WEAK_SECRET_KEY', statusCode: 500 }
    );
  }
  return key;
}

/**
 * Validates HTTP method against allowed methods.
 *
 * @param {string} method
 * @returns {string} Uppercase HTTP method
 */
function validateMethod(method) {
  if (!method || typeof method !== 'string') {
    throw new AiMicroserviceError(
      'Invalid HTTP method: Method must be a non-empty string.',
      { code: 'INVALID_METHOD', statusCode: 400 }
    );
  }
  const upper = method.toUpperCase().trim();
  if (!ALLOWED_METHODS.includes(upper)) {
    throw new AiMicroserviceError(
      `Unsupported HTTP method '${method}'. Allowed methods: ${ALLOWED_METHODS.join(', ')}.`,
      { code: 'UNSUPPORTED_METHOD', statusCode: 400 }
    );
  }
  return upper;
}

/**
 * Validates the internal API path and strictly confines requests to the microservice origin.
 * Prevents SSRF, schema confusion, path traversal, and external destination redirection.
 *
 * @param {string} rawPath
 * @param {string} baseUrl
 * @returns {{ pathname: string, fullUrl: string }}
 */
function validatePath(rawPath, baseUrl) {
  if (!rawPath || typeof rawPath !== 'string') {
    throw new AiMicroserviceError(
      'Invalid path: Internal API path must be a non-empty string.',
      { code: 'INVALID_PATH', statusCode: 400 }
    );
  }

  const trimmed = rawPath.trim();

  // Reject schema prefixes or double slashes (e.g., "https://evil.com" or "//evil.com")
  if (trimmed.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    throw new AiMicroserviceError(
      'Security Violation: External absolute URLs or protocol schemas are rejected. Path must be a relative internal path.',
      { code: 'INVALID_PATH_SECURITY', statusCode: 400 }
    );
  }

  // Reject path traversal attempts
  if (trimmed.includes('..')) {
    throw new AiMicroserviceError(
      'Security Violation: Path traversal sequences (..) are strictly prohibited.',
      { code: 'PATH_TRAVERSAL_DETECTED', statusCode: 400 }
    );
  }

  const normalizedPath = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;

  try {
    const resolvedUrl = new URL(normalizedPath, baseUrl);
    const expectedOrigin = new URL(baseUrl).origin;

    // Strict origin confinement check
    if (resolvedUrl.origin !== expectedOrigin) {
      throw new Error(`Origin mismatch: expected '${expectedOrigin}', got '${resolvedUrl.origin}'`);
    }

    return {
      pathname: resolvedUrl.pathname,
      fullUrl: resolvedUrl.toString(),
    };
  } catch (err) {
    throw new AiMicroserviceError(
      `Security Violation: Destination path failed origin confinement: ${err.message}`,
      { code: 'HOST_CONFINE_VIOLATION', statusCode: 400 }
    );
  }
}

/**
 * Prepares the request body with exactly once serialization.
 * Returns the exact wire Buffer, the value to pass to fetch, and content-type.
 *
 * @param {*} body
 * @returns {{ bodyBytes: Buffer, bodyToSend: string|Buffer|undefined, contentType: string|undefined }}
 */
function prepareRequestBody(body) {
  if (body === undefined || body === null) {
    return {
      bodyBytes: Buffer.alloc(0),
      bodyToSend: undefined,
      contentType: undefined,
    };
  }

  if (Buffer.isBuffer(body)) {
    return {
      bodyBytes: body,
      bodyToSend: body,
      contentType: 'application/octet-stream',
    };
  }

  if (typeof body === 'string') {
    const bodyBytes = Buffer.from(body, 'utf8');
    return {
      bodyBytes,
      bodyToSend: body,
      contentType: 'application/json',
    };
  }

  // Exactly single serialization of JSON payload
  const serialized = JSON.stringify(body);
  const bodyBytes = Buffer.from(serialized, 'utf8');
  return {
    bodyBytes,
    bodyToSend: serialized,
    contentType: 'application/json',
  };
}

/**
 * Builds the canonical string according to the strict microservice specification:
 *   METHOD\n
 *   PATH\n
 *   TIMESTAMP\n
 *   NONCE\n
 *   SHA256(BODY_BYTES)
 *
 * @param {string} method HTTP method (e.g. "GET", "POST")
 * @param {string} path Request URL pathname (e.g. "/internal/v2/health")
 * @param {string|number} timestamp Unix epoch in seconds (e.g. "1740000000")
 * @param {string} nonce Unique request nonce
 * @param {Buffer} [bodyBytes] Exact request body bytes (defaults to empty buffer)
 * @returns {string} The canonical string to sign
 */
function buildCanonicalString(method, path, timestamp, nonce, bodyBytes) {
  const normalizedMethod = String(method || '').toUpperCase().trim();
  const normalizedPath = String(path || '').trim();
  const normalizedTimestamp = String(timestamp || '').trim();
  const normalizedNonce = String(nonce || '').trim();
  const bodySha256 = crypto
    .createHash('sha256')
    .update(bodyBytes || Buffer.alloc(0))
    .digest('hex');

  return [
    normalizedMethod,
    normalizedPath,
    normalizedTimestamp,
    normalizedNonce,
    bodySha256,
  ].join('\n');
}

/**
 * Generates a hex-encoded HMAC-SHA256 signature for the request.
 *
 * @param {string} secretKey Shared HMAC secret key
 * @param {string} method HTTP method
 * @param {string} path Request URL pathname
 * @param {string|number} timestamp Unix epoch timestamp
 * @param {string} nonce Fresh unique nonce
 * @param {Buffer} [bodyBytes] Exact request body bytes
 * @returns {string} Hex-encoded HMAC-SHA256 signature
 */
function generateHmacSignature(secretKey, method, path, timestamp, nonce, bodyBytes) {
  if (!secretKey || typeof secretKey !== 'string') {
    throw new AiMicroserviceError(
      'Cannot generate HMAC signature: Secret key is missing or invalid.',
      { code: 'MISSING_SECRET_KEY', statusCode: 500, endpoint: path }
    );
  }
  const cleanKey = secretKey.trim();
  if (cleanKey.length < MIN_SECRET_KEY_LENGTH) {
    throw new AiMicroserviceError(
      `Cannot generate HMAC signature: Secret key is too short (minimum ${MIN_SECRET_KEY_LENGTH} characters).`,
      { code: 'WEAK_SECRET_KEY', statusCode: 500, endpoint: path }
    );
  }

  const canonicalString = buildCanonicalString(method, path, timestamp, nonce, bodyBytes);
  return crypto
    .createHmac('sha256', cleanKey)
    .update(canonicalString, 'utf8')
    .digest('hex');
}

/**
 * Generates the required authentication headers for an outgoing microservice request:
 * - X-STS-Timestamp
 * - X-STS-Nonce
 * - X-STS-Signature
 *
 * @param {string} method HTTP method
 * @param {string} path Endpoint pathname
 * @param {Buffer} [bodyBytes] Wire body bytes
 * @param {string} [customSecretKey] Optional secret key override (defaults to env key)
 * @returns {{ 'X-STS-Timestamp': string, 'X-STS-Nonce': string, 'X-STS-Signature': string }}
 */
function generateAuthHeaders(method, path, bodyBytes, customSecretKey = null) {
  const secretKey = customSecretKey || getSecretKey();
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = crypto.randomUUID();
  const signature = generateHmacSignature(secretKey, method, path, timestamp, nonce, bodyBytes);

  return {
    'X-STS-Timestamp': String(timestamp),
    'X-STS-Nonce': nonce,
    'X-STS-Signature': signature,
  };
}

/**
 * Sends an HMAC-authenticated HTTP request to the AI microservice using native fetch and AbortSignal.timeout.
 *
 * Handles:
 * - Method and internal path validation
 * - Strict destination host confinement
 * - Single JSON payload serialization
 * - Exact body bytes SHA-256 and HMAC-SHA256 signing
 * - AbortSignal.timeout request expiration
 * - Connection and network failures
 * - Invalid JSON responses
 * - HTTP status errors (4xx / 5xx)
 *
 * Never logs credentials, full request bodies, or confidential financial details.
 *
 * @param {string} method HTTP method ("GET" or "POST")
 * @param {string} endpointPath Relative internal endpoint path (e.g. "/internal/v2/health")
 * @param {object} [options]
 * @param {*} [options.body] Request payload (object, string, Buffer)
 * @param {number} [options.timeoutMs] Optional per-request timeout override in milliseconds
 * @param {object} [options.headers] Optional additional HTTP headers
 * @param {string} [options.secretKey] Optional secret key override (defaults to env key)
 * @param {boolean} [options.throwOnError=true] Whether to throw on error or return structured error object
 * @returns {Promise<*>} Parsed JSON response payload (or structured status object if throwOnError=false)
 */
async function sendAuthenticatedRequest(method, endpointPath, options = {}) {
  const { throwOnError = true } = options;

  try {
    const validatedMethod = validateMethod(method);
    const config = getConfig();
    const { pathname, fullUrl } = validatePath(endpointPath, config.baseUrl);

    const timeoutMs =
      typeof options.timeoutMs === 'number' && options.timeoutMs > 0
        ? options.timeoutMs
        : config.timeoutMs;

    const { bodyBytes, bodyToSend, contentType } = prepareRequestBody(options.body);

    const authHeaders = generateAuthHeaders(
      validatedMethod,
      pathname,
      bodyBytes,
      options.secretKey
    );

    const requestHeaders = {
      'Accept': 'application/json',
      ...authHeaders,
      ...(options.headers || {}),
    };

    if (contentType && !requestHeaders['Content-Type']) {
      requestHeaders['Content-Type'] = contentType;
    }

    const fetchOptions = {
      method: validatedMethod,
      headers: requestHeaders,
      signal: AbortSignal.timeout(timeoutMs),
    };

    if (validatedMethod !== 'GET' && bodyToSend !== undefined) {
      fetchOptions.body = bodyToSend;
    }

    let response;
    try {
      response = await fetch(fullUrl, fetchOptions);
    } catch (err) {
      const causeCode = err?.cause?.code || err?.code || null;
      if (
        err.name === 'TimeoutError' ||
        err.name === 'AbortError' ||
        causeCode === 'ETIMEDOUT' ||
        causeCode === 'UND_ERR_CONNECT_TIMEOUT'
      ) {
        throw new AiMicroserviceError(
          `AI microservice request timed out after ${timeoutMs}ms [${validatedMethod} ${pathname}]`,
          { code: 'REQUEST_TIMEOUT', statusCode: 504, endpoint: pathname, details: causeCode }
        );
      }
      throw new AiMicroserviceError(
        `AI microservice connection failure: ${err.message} [${validatedMethod} ${pathname}]`,
        { code: 'CONNECTION_FAILED', statusCode: 503, endpoint: pathname, details: causeCode }
      );
    }

    // Read and parse response
    const rawText = await response.text();
    let responseData = null;

    if (rawText && rawText.trim().length > 0) {
      try {
        responseData = JSON.parse(rawText);
      } catch (parseErr) {
        throw new AiMicroserviceError(
          `AI microservice returned invalid JSON response (HTTP ${response.status}) [${validatedMethod} ${pathname}]`,
          { code: 'INVALID_JSON_RESPONSE', statusCode: 502, endpoint: pathname }
        );
      }
    }

    if (!response.ok) {
      const detailObj = responseData && typeof responseData.detail === 'object' ? responseData.detail : null;
      const errorCode = detailObj?.error_code || responseData?.error_code || 'HTTP_ERROR';
      const errorMessage =
        detailObj?.message ||
        (typeof responseData?.detail === 'string' ? responseData.detail : null) ||
        responseData?.message ||
        `AI microservice returned HTTP ${response.status}`;

      throw new AiMicroserviceError(
        `AI microservice HTTP error ${response.status}: ${errorMessage} [${validatedMethod} ${pathname}]`,
        {
          code: errorCode,
          statusCode: response.status,
          endpoint: pathname,
          details: detailObj || responseData,
        }
      );
    }

    return throwOnError ? responseData : { success: true, data: responseData };
  } catch (err) {
    if (throwOnError) {
      throw err;
    }
    const isClientError = err instanceof AiMicroserviceError;
    return {
      success: false,
      error: isClientError ? err.code : 'AI_MICROSERVICE_ERROR',
      message: err.message,
      statusCode: isClientError ? err.statusCode : 500,
      endpoint: isClientError ? err.endpoint : endpointPath,
      details: isClientError ? err.details : null,
    };
  }
}

/**
 * Generic request helper function.
 *
 * @param {string} method HTTP method ("GET" or "POST")
 * @param {string} endpointPath Endpoint path
 * @param {object} [options] Request options
 * @returns {Promise<*>}
 */
async function request(method, endpointPath, options = {}) {
  return sendAuthenticatedRequest(method, endpointPath, options);
}

/**
 * Performs an authenticated GET request to the microservice.
 *
 * @param {string} endpointPath Endpoint path (e.g. "/internal/v2/health")
 * @param {object} [options] Additional request options
 * @returns {Promise<*>}
 */
async function get(endpointPath, options = {}) {
  return sendAuthenticatedRequest('GET', endpointPath, options);
}

/**
 * Performs an authenticated POST request to the microservice.
 *
 * @param {string} endpointPath Endpoint path (e.g. "/internal/v2/classify")
 * @param {*} body Request body payload
 * @param {object} [options] Additional request options
 * @returns {Promise<*>}
 */
async function post(endpointPath, body, options = {}) {
  return sendAuthenticatedRequest('POST', endpointPath, { ...options, body });
}

/**
 * Probes the protected internal health and readiness endpoint (/internal/v2/health).
 * By default uses throwOnError: false for safe non-throwing health checks.
 *
 * @param {object} [options]
 * @returns {Promise<object>} Status object with health details or error summary
 */
async function checkHealth(options = {}) {
  return sendAuthenticatedRequest('GET', '/internal/v2/health', {
    throwOnError: false,
    ...options,
  });
}

/**
 * Probes the public microservice liveness endpoint (/health/live).
 * Does not require HMAC authentication, but verifies process responsiveness.
 *
 * @param {object} [options]
 * @returns {Promise<object>}
 */
async function checkLiveness(options = {}) {
  const config = getConfig();
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : config.timeoutMs;
  const targetUrl = `${config.baseUrl}/health/live`;

  try {
    const res = await fetch(targetUrl, {
      method: 'GET',
      headers: { 'Accept': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      return {
        available: false,
        error: 'LIVENESS_FAILED',
        statusCode: res.status,
        message: `Liveness probe returned HTTP ${res.status}`,
      };
    }

    const data = await res.json();
    return {
      available: true,
      service_status: data.service_status || 'ALIVE',
      timestamp: data.timestamp,
    };
  } catch (err) {
    const isTimeout = err.name === 'TimeoutError' || err.name === 'AbortError' || err.code === 'ETIMEDOUT';
    return {
      available: false,
      error: isTimeout ? 'REQUEST_TIMEOUT' : 'CONNECTION_FAILED',
      statusCode: isTimeout ? 504 : 503,
      message: err.message,
    };
  }
}

const PERSONAL_CLASSIFY_TIMEOUT_MS = 2500;
const STATEMENT_EXTRACT_TIMEOUT_MS = 60000;

/**
 * Retrieves the detailed model registry status (/internal/v2/models/status).
 * Details approved, deferred, and excluded models.
 *
 * @param {object} [options]
 * @returns {Promise<object>}
 */
async function getModelRegistryStatus(options = {}) {
  return sendAuthenticatedRequest('GET', '/internal/v2/models/status', options);
}

/**
 * Requests a personal finance category suggestion from POST /internal/v1/personal/classify.
 * Enforces a strict allowlisted 4-field payload and a short interactive timeout (2500ms)
 * with throwOnError: false so transaction entry never stalls.
 *
 * @param {object} params
 * @param {string} params.description Sanitized transaction narrative
 * @param {number} params.amount_inr Non-negative INR amount
 * @param {'income'|'expense'} params.transaction_direction Transaction direction
 * @param {string} params.transaction_date ISO-8601 date (YYYY-MM-DD)
 * @param {object} [options]
 * @returns {Promise<object>}
 */
async function classifyPersonalTransaction(
  { description, amount_inr, transaction_direction, transaction_date } = {},
  options = {}
) {
  const payload = {
    transaction_direction,
    description,
    amount_inr,
    transaction_date,
  };

  return sendAuthenticatedRequest('POST', '/internal/v1/personal/classify', {
    timeoutMs: PERSONAL_CLASSIFY_TIMEOUT_MS,
    throwOnError: false,
    ...options,
    body: payload,
  });
}

function isLoopbackBaseUrl(rawUrl) {
  try {
    const parsed = new URL((rawUrl || DEFAULT_MICROSERVICE_URL).trim());
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

const UNREACHABLE_MICROSERVICE_CODES = new Set([
  'CONNECTION_FAILED',
  'REQUEST_TIMEOUT',
  'MISSING_SECRET_KEY',
  'WEAK_SECRET_KEY',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ECONNRESET',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function isMicroserviceUnreachableError(errOrResp) {
  if (!errOrResp) return false;
  const code = String(
    errOrResp.code ||
      errOrResp.error ||
      errOrResp.cause?.code ||
      errOrResp.details?.code ||
      (typeof errOrResp.details === 'string' ? errOrResp.details : '') ||
      ''
  ).toUpperCase();
  if (UNREACHABLE_MICROSERVICE_CODES.has(code)) {
    return true;
  }
  const status = Number(errOrResp.statusCode || errOrResp.status || 0);
  if (status === 404 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  const msg = String(errOrResp.message || '');
  if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|ECONNRESET|fetch failed/i.test(msg)) {
    return true;
  }
  return false;
}

/**
 * Sends an encrypted/decrypted statement buffer (as base64 JSON) to the local Python
 * extraction route POST /internal/v1/statements/extract over loopback HMAC auth.
 *
 * @param {object} params
 * @param {Buffer} params.fileBuffer
 * @param {string} params.fileFormat
 * @param {string|null} [params.password]
 * @param {object} [options]
 * @returns {Promise<object>}
 */
async function extractStatementViaService(
  { fileBuffer, fileFormat, password = null } = {},
  options = {}
) {
  if (!Buffer.isBuffer(fileBuffer) || fileBuffer.length === 0) {
    throw new AiMicroserviceError('Statement buffer is empty.', {
      code: 'EMPTY_STATEMENT_BUFFER',
      statusCode: 400,
    });
  }

  const config = getConfig();
  const isProdRuntime =
    process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER);
  if (
    isProdRuntime &&
    isLoopbackBaseUrl(config.baseUrl) &&
    process.env.STS_ALLOW_LOCALHOST_MICROSERVICE !== 'true'
  ) {
    return {
      success: false,
      error: 'CONNECTION_FAILED',
      statusCode: 503,
      endpoint: '/internal/v1/statements/extract',
      message: 'Localhost AI microservice URL is unavailable in production.',
      details: 'PRODUCTION_LOCALHOST_UNAVAILABLE',
    };
  }

  const payload = {
    file_format: String(fileFormat || '').trim().toLowerCase(),
    file_base64: fileBuffer.toString('base64'),
  };
  if (typeof password === 'string' && password.length > 0) {
    payload.password = password;
  }

  return sendAuthenticatedRequest('POST', '/internal/v1/statements/extract', {
    timeoutMs: STATEMENT_EXTRACT_TIMEOUT_MS,
    throwOnError: false,
    ...options,
    body: payload,
  });
}

module.exports = {
  // Error class
  AiMicroserviceError,

  // Configuration
  getConfig,
  isLoopbackBaseUrl,
  isMicroserviceUnreachableError,

  // Cryptographic primitives
  buildCanonicalString,
  generateHmacSignature,
  generateAuthHeaders,

  // Core HTTP execution
  sendAuthenticatedRequest,
  request,
  get,
  post,

  // Health and inspection helpers
  checkHealth,
  checkLiveness,
  getModelRegistryStatus,
  classifyPersonalTransaction,
  extractStatementViaService,

  // Constants
  DEFAULT_MICROSERVICE_URL,
  DEFAULT_TIMEOUT_MS,
  PERSONAL_CLASSIFY_TIMEOUT_MS,
  STATEMENT_EXTRACT_TIMEOUT_MS,
  MIN_SECRET_KEY_LENGTH,
  ALLOWED_METHODS,
};
