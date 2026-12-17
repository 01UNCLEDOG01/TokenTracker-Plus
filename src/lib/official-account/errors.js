'use strict';

/**
 * Error categories for the isolated OpenAI official account adapter.
 * Messages must never include credentials, raw tokens, email addresses or
 * unredacted provider payloads.
 */
const ERROR_CATEGORIES = Object.freeze({
  CODEX_NOT_FOUND: 'codex_not_found',
  VERSION_PROBE_FAILED: 'version_probe_failed',
  SPAWN_ERROR: 'spawn_error',
  INITIALIZE_FAILED: 'initialize_failed',
  METHOD_NOT_FOUND: 'method_not_found',
  AUTH_REQUIRED: 'auth_required',
  API_KEY_ACCOUNT: 'api_key_account',
  AUTH_EXPIRED: 'auth_expired',
  FORBIDDEN: 'forbidden',
  RATE_LIMITED: 'rate_limited',
  TIMEOUT: 'timeout',
  CANCELLED: 'cancelled',
  PROCESS_EXIT: 'process_exit',
  INVALID_JSON: 'invalid_json',
  SCHEMA_MISMATCH: 'schema_mismatch',
  INTEGER_OUT_OF_RANGE: 'integer_out_of_range',
  RESPONSE_TOO_LARGE: 'response_too_large',
  IDENTITY_UNVERIFIED: 'identity_unverified',
  DISABLED: 'disabled',
  STALE_GENERATION: 'stale_generation',
  ACCOUNT_CONTEXT_CHANGED: 'account_context_changed',
  LEDGER_IO_ERROR: 'ledger_io_error',
  CORRUPT_CACHE: 'corrupt_cache',
  UNKNOWN: 'unknown'
});

const VALID_CATEGORIES = new Set(Object.values(ERROR_CATEGORIES));

// Only explicitly known, non-sensitive detail codes may cross the adapter ->
// sync-service -> local API boundary. Arbitrary system error codes/messages
// (which could contain paths or credentials) are never echoed.
const SAFE_ERROR_DETAIL_CODES = Object.freeze(new Set([
  'LOCK_TIMEOUT',
  'CONTROL_STATE_CONFLICT',
  'INSTALLATION_ANCHOR_PERSIST_FAILED',
  'EACCES',
  'EAGAIN',
  'EBUSY',
  'EEXIST',
  'EINVAL',
  'EIO',
  'EISDIR',
  'EMFILE',
  'ENFILE',
  'ENOENT',
  'ENOSPC',
  'ENOTDIR',
  'ENOTSUP',
  'EOPNOTSUPP',
  'ENOSYS',
  'EPERM',
  'EROFS',
  'ETXTBSY',
  'EWOULDBLOCK',
  'EXDEV'
]));

function sanitizeErrorDetailCode(code) {
  if (typeof code !== 'string') return null;
  return SAFE_ERROR_DETAIL_CODES.has(code) ? code : null;
}

class OfficialAccountError extends Error {
  constructor(category, message, details) {
    super(message || category);
    this.name = 'OfficialAccountError';
    this.category = VALID_CATEGORIES.has(category)
      ? category
      : ERROR_CATEGORIES.UNKNOWN;
    this.details = details && typeof details === 'object' ? details : undefined;
  }
}

function isOfficialAccountError(err) {
  return err instanceof OfficialAccountError;
}

function categoryOf(err) {
  if (err && typeof err.category === 'string') return err.category;
  if (err && err.code === 'ENOENT') return ERROR_CATEGORIES.CODEX_NOT_FOUND;
  return ERROR_CATEGORIES.UNKNOWN;
}

/**
 * Pull only the numeric JSON-RPC error code, never the raw message. The raw
 * server message is intentionally dropped because it is not whitelisted.
 */
function classifyJsonRpcError(error) {
  const code = error && Number.isInteger(error.code) ? error.code : null;
  const rawMessage = error && typeof error.message === 'string' ? error.message : '';
  // Inspect only to classify; never retain or expose the raw message.
  if (/rate.?limit|too many requests/i.test(rawMessage)) return ERROR_CATEGORIES.RATE_LIMITED;
  if (/forbidden|permission denied/i.test(rawMessage)) return ERROR_CATEGORIES.FORBIDDEN;
  if (/expired|invalid.*token|unauthori[sz]ed|re-?login/i.test(rawMessage)) return ERROR_CATEGORIES.AUTH_EXPIRED;
  if (/auth|login|sign.?in/i.test(rawMessage)) return ERROR_CATEGORIES.AUTH_REQUIRED;
  if (code === -32601) return ERROR_CATEGORIES.METHOD_NOT_FOUND;
  if (code === -32600) return ERROR_CATEGORIES.SCHEMA_MISMATCH;
  if (code === -32602) return ERROR_CATEGORIES.SCHEMA_MISMATCH;
  if (code === -32603) return ERROR_CATEGORIES.INITIALIZE_FAILED;
  if (code === -32000) return ERROR_CATEGORIES.UNKNOWN;
  return ERROR_CATEGORIES.UNKNOWN;
}

module.exports = {
  ERROR_CATEGORIES,
  SAFE_ERROR_DETAIL_CODES,
  sanitizeErrorDetailCode,
  OfficialAccountError,
  isOfficialAccountError,
  categoryOf,
  classifyJsonRpcError
};