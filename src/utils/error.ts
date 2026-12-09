/**
 * Error Utilities
 *
 * HTTP-compatible error creation for repository operations.
 * Handles Mongoose validation, cast, and MongoDB driver errors
 * with proper status codes and actionable messages.
 */

import type { HttpError } from '@classytic/repo-core/errors';

/** Optional structured fields for createError. */
export interface CreateErrorOptions {
  /** Stable machine-readable code (e.g. `SEARCH_NOT_CONFIGURED`). */
  code?: string;
  /** Diagnostic context — model name, configured modes, doc URL, etc. */
  meta?: Record<string, unknown>;
}

/**
 * Creates an error with HTTP status code, plus optional stable `code` /
 * `meta` so callers can `catch` on the code instead of regex-matching the
 * message string.
 *
 * @param status - HTTP status code
 * @param message - Error message
 * @param options - Optional `code` / `meta` for structured handling
 * @returns Error with status property
 *
 * @example
 * throw createError(404, 'Document not found');
 * throw createError(400, 'Invalid input', {
 *   code: 'SEARCH_NOT_CONFIGURED',
 *   meta: { model: 'Customer', availableModes: ['text', 'regex', 'auto'] },
 * });
 */
export function createError(
  status: number,
  message: string,
  options?: CreateErrorOptions,
): HttpError {
  const error = new Error(message) as HttpError;
  error.status = status;
  if (options?.code !== undefined) error.code = options.code;
  if (options?.meta !== undefined) error.meta = options.meta;
  return error;
}

/** MongoDB driver error shape (E11000, write errors, etc.) */
interface MongoServerError extends Error {
  code?: number;
  codeName?: string;
  keyPattern?: Record<string, number>;
  keyValue?: Record<string, unknown>;
}

/**
 * Boolean classifier: true when `err` is an authoritative MongoDB duplicate
 * key error — and ONLY then. Used by arc's outbox / idempotency adapters to
 * distinguish "write already landed (idempotent no-op)" from "transient DB
 * error (must retry)".
 *
 * Deliberately narrow — matches only:
 *   - `code === 11000`
 *   - `codeName === 'DuplicateKey'`
 *
 * Does NOT match `err.name === 'MongoServerError'`, which is also true for
 * WriteConflict (112), NotWritablePrimary (10107), ExceededTimeLimit, and
 * every other server-side error. Treating those as duplicate keys would
 * cause arc's outbox to silently swallow transactional retries and lose
 * events.
 */
export function isDuplicateKeyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    code?: number;
    codeName?: string;
    status?: number;
    duplicate?: { fields?: unknown };
  };
  // Raw mongo driver error (mongoose lets these through unwrapped on
  // direct `Model.create` failures).
  if (e.code === 11000 || e.codeName === 'DuplicateKey') return true;
  // Repository-wrapped HttpError. `_handleError` runs every thrown
  // error through `parseDuplicateKeyError`, which converts E11000 into
  // a 409 HttpError carrying a `.duplicate.fields` array. Without this
  // arm the predicate would say `false` for errors that arc actually
  // sees from `repo.create()` — defeating the whole idempotency story.
  if (e.status === 409 && e.duplicate !== undefined) return true;
  return false;
}

/**
 * Driver error classes that mean "no usable server right now": no primary
 * selectable, the connection dropped or timed out, the pool was cleared by a
 * failover, the client is not (or no longer) connected. Matched by `name`,
 * so a second copy of the driver in the tree is classified the same way.
 */
const UNAVAILABLE_ERROR_NAMES: ReadonlySet<string> = new Set([
  'MongoServerSelectionError',
  'MongooseServerSelectionError',
  'MongoNetworkError',
  'MongoNetworkTimeoutError',
  'MongoPoolClearedError',
  'MongoNotConnectedError',
  'MongoTopologyClosedError',
]);

/**
 * Server error codes of a replica-set state change or shutdown: the node that
 * answered is not (or no longer) the primary, or is going away. Retrying the
 * same request after the election succeeds.
 */
const UNAVAILABLE_SERVER_CODES: ReadonlySet<number> = new Set([
  6, // HostUnreachable
  7, // HostNotFound
  89, // NetworkTimeout
  91, // ShutdownInProgress
  189, // PrimarySteppedDown
  9001, // SocketException
  10107, // NotWritablePrimary
  11600, // InterruptedAtShutdown
  11602, // InterruptedDueToReplStateChange
  13435, // NotPrimaryNoSecondaryOk
  13436, // NotPrimaryOrSecondary
]);

const UNAVAILABLE_CODE_NAMES: ReadonlySet<string> = new Set([
  'HostUnreachable',
  'HostNotFound',
  'NetworkTimeout',
  'ShutdownInProgress',
  'PrimarySteppedDown',
  'SocketException',
  'NotWritablePrimary',
  'InterruptedAtShutdown',
  'InterruptedDueToReplStateChange',
  'NotPrimaryNoSecondaryOk',
  'NotPrimaryOrSecondary',
]);

/** Seconds a client should wait before retrying after {@link isMongoUnavailableError} (a typical election). */
export const DB_UNAVAILABLE_RETRY_AFTER_SECONDS = 2;

/**
 * Boolean classifier: true when `err` says the database is TRANSIENTLY
 * unreachable (primary lost, election in progress, network drop, pool
 * cleared, shutdown) — the request is fine and the same request will succeed
 * once a primary is back. Structural only: the error's class `name`, its
 * numeric server `code` / `codeName`, or the driver's `RetryableWriteError`
 * label. Never reads the message text.
 *
 * Deliberately excludes `TransientTransactionError` /
 * `UnknownTransactionCommitResult` (the transaction runner retries those and
 * must receive them untouched), `MongoOperationTimeoutError` (a `timeoutMS`
 * expiry whose write may have committed), WriteConflict (112) and
 * ExceededTimeLimit (262) — none of those is "the database is down".
 */
export function isMongoUnavailableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    name?: unknown;
    code?: unknown;
    codeName?: unknown;
    errorLabels?: unknown;
    hasErrorLabel?: unknown;
  };
  if (typeof e.name === 'string' && UNAVAILABLE_ERROR_NAMES.has(e.name)) return true;
  if (typeof e.code === 'number' && UNAVAILABLE_SERVER_CODES.has(e.code)) return true;
  if (typeof e.codeName === 'string' && UNAVAILABLE_CODE_NAMES.has(e.codeName)) return true;
  if (Array.isArray(e.errorLabels) && e.errorLabels.includes('RetryableWriteError')) return true;
  if (typeof e.hasErrorLabel === 'function') {
    try {
      const hasLabel = e.hasErrorLabel as (label: string) => boolean;
      return hasLabel.call(err, 'RetryableWriteError') === true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Convert a transient database outage ({@link isMongoUnavailableError}) into
 * a 503 HttpError with repo-core's `service_unavailable` code and a
 * `retryAfter` hint in seconds (arc writes it as `Retry-After`). The driver
 * error stays on `cause` for logs; its message (host names, replica-set
 * topology) never becomes the wire message. Returns `null` for anything else.
 */
export function parseUnavailableError(error: unknown): HttpError | null {
  if (!isMongoUnavailableError(error)) return null;
  const httpError = createError(503, 'Database temporarily unavailable; retry shortly', {
    code: 'service_unavailable',
  }) as HttpError & { retryAfter?: number; cause?: unknown };
  httpError.retryAfter = DB_UNAVAILABLE_RETRY_AFTER_SECONDS;
  httpError.cause = error;
  return httpError;
}

/** Options for parseDuplicateKeyError */
export interface ParseDuplicateKeyOptions {
  /**
   * Include the offending values inline in the error message and under
   * `error.duplicate.values`. Default is `false` because those values can be
   * PII (emails, tokens, phone numbers) and end up in logs/crash reports.
   * Enable in dev or for trusted internal tools only.
   */
  exposeValues?: boolean;
}

/**
 * Detect and convert a MongoDB E11000 duplicate-key error into
 * a 409 HttpError with an actionable message.
 *
 * PII-safe by default: the error message lists only the conflicting field
 * names, never the values. Structured field names are attached under
 * `error.duplicate.fields` for downstream handlers. Pass
 * `{ exposeValues: true }` to opt into including the values (dev or trusted
 * server-to-server contexts only).
 *
 * Returns `null` when the error is not a duplicate-key error.
 */
export function parseDuplicateKeyError(
  error: unknown,
  options: ParseDuplicateKeyOptions = {},
): HttpError | null {
  if (!isDuplicateKeyError(error)) return null;
  const mongoErr = error as MongoServerError;

  const fields = mongoErr.keyPattern ? Object.keys(mongoErr.keyPattern) : [];
  const exposed = options.exposeValues === true;

  const valuesString =
    exposed && mongoErr.keyValue
      ? Object.entries(mongoErr.keyValue)
          .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
          .join(', ')
      : '';

  const detail = fields.length
    ? `Duplicate value for ${fields.join(', ')}${valuesString ? ` (${valuesString})` : ''}`
    : 'Duplicate key error';

  const httpError = createError(409, detail);
  httpError.duplicate = {
    fields,
    ...(exposed && mongoErr.keyValue ? { values: { ...mongoErr.keyValue } } : {}),
  };
  return httpError;
}
