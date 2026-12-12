/**
 * Cursor Utilities
 *
 * Encoding and decoding of cursor tokens for keyset pagination.
 * Cursors are base64-encoded JSON containing position data and metadata.
 */

import mongoose from 'mongoose';
import type { ObjectId, SortSpec } from '../../types/core.js';
import type { CursorPayload, DecodedCursor, ValueType } from '../../types/pagination.js';
import {
  attachSignature,
  type CursorSecret,
  resolveCursorSecrets,
  verifySignature,
} from './cursor-signing.js';
import { buildKeysetFilter, buildKeysetSegments, type KeysetSegment } from './filter.js';
import { cursorScopeMismatch, invalidCursor, unsupportedSortValue } from './guards.js';

/**
 * Encodes document values and sort metadata into a base64 cursor token
 *
 * @param doc - Document to extract cursor values from
 * @param primaryField - Primary sort field name
 * @param sort - Normalized sort specification
 * @param version - Cursor version for forward compatibility
 * @returns Base64-encoded cursor token
 */
export function encodeCursor(
  doc: Record<string, unknown>,
  primaryField: string,
  sort: SortSpec,
  version: number,
  /** Scope fingerprint (`cursorScope`): the cursor is only valid for this collection + filter + collation. */
  scope: string,
  /** When set, the token carries an HMAC. See `./cursor-signing`. */
  secret?: CursorSecret,
): string {
  const primaryValue = readSortValue(doc, primaryField);
  const idValue = doc._id;
  // A value the predicate cannot order (an array: the sort uses its min or max element while `$lt`
  // matches ANY element; a subdocument; Binary) would mint a cursor that skips or repeats rows.
  // Refuse it at the page that would mint it, naming the field.
  for (const field of [...Object.keys(sort).filter((k) => k !== '_id'), '_id']) {
    const value = field === '_id' ? idValue : readSortValue(doc, field);
    if (getValueType(value) === 'unknown') throw unsupportedSortValue(field, value);
  }

  // Build compound sort values for multi-field keyset
  const sortFields = Object.keys(sort).filter((k) => k !== '_id');
  const vals: Record<string, string | number | boolean | null> = {};
  const types: Record<string, ValueType> = {};
  for (const field of sortFields) {
    const value = readSortValue(doc, field);
    vals[field] = serializeValue(value);
    types[field] = getValueType(value);
  }

  const payload: CursorPayload = {
    v: serializeValue(primaryValue),
    t: getValueType(primaryValue),
    id: serializeValue(idValue) as string,
    idType: getValueType(idValue),
    sort,
    ver: version,
    fp: scope,
    ...(sortFields.length > 1 && { vals, types }),
  };

  /**
   * `base64url`, not `base64`: a cursor rides in `?after=`, and standard base64
   * puts `+` in it — which a query-string parser reads as a SPACE, so the token
   * fails to decode unless every client remembers to percent-encode it. The
   * URL-safe alphabet (`-` `_`, no padding) survives the round trip as-is, and
   * matches what `@classytic/repo-core`'s codec emits.
   *
   * Decoding accepts BOTH alphabets (Node's decoder does), so a token issued
   * before this change keeps working.
   */
  return attachSignature(
    Buffer.from(JSON.stringify(payload)).toString('base64url'),
    resolveCursorSecrets(secret),
  );
}

/**
 * Decodes a cursor token back into document values and sort metadata
 *
 * @param token - Base64-encoded cursor token
 * @returns Decoded cursor data
 * @throws Error if token is invalid or malformed
 */
export function decodeCursor(token: string, secret?: CursorSecret): DecodedCursor {
  // Integrity BEFORE parsing: a payload that failed to verify must never reach
  // the rehydrator, however well-formed it looks.
  let verified: string;
  try {
    verified = verifySignature(token, resolveCursorSecrets(secret));
  } catch (err) {
    throw invalidCursor(err instanceof Error ? err.message : 'signature check failed');
  }

  let payload: CursorPayload;
  try {
    payload = JSON.parse(Buffer.from(verified, 'base64').toString('utf-8')) as CursorPayload;
  } catch {
    throw invalidCursor('not a cursor token');
  }

  // Validate required payload structure
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('v' in payload) ||
    !('t' in payload) ||
    !('id' in payload) ||
    !('idType' in payload) ||
    !payload.sort ||
    typeof payload.sort !== 'object' ||
    typeof payload.ver !== 'number' ||
    typeof payload.fp !== 'string'
  ) {
    throw invalidCursor('malformed payload');
  }

  const VALID_TYPES: ValueType[] = [
    'date',
    'objectid',
    'decimal',
    'boolean',
    'number',
    'string',
    'null',
    'unknown',
  ];
  if (!VALID_TYPES.includes(payload.t) || !VALID_TYPES.includes(payload.idType)) {
    throw invalidCursor('unrecognized value type');
  }

  try {
    // Rehydrate compound sort values if present
    let values: Record<string, unknown> | undefined;
    if (payload.vals && payload.types) {
      values = {};
      for (const [field, serialized] of Object.entries(payload.vals)) {
        values[field] = rehydrateValue(serialized, payload.types[field]);
      }
    }

    return {
      value: rehydrateValue(payload.v, payload.t),
      id: rehydrateValue(payload.id, payload.idType) as ObjectId | string,
      sort: payload.sort,
      version: payload.ver,
      scope: payload.fp,
      ...(values && { values }),
    };
  } catch {
    throw invalidCursor('failed to rehydrate values');
  }
}

/**
 * Validates that cursor sort matches current query sort
 *
 * @param cursorSort - Sort specification from cursor
 * @param currentSort - Sort specification from query
 * @throws Error if sorts don't match
 */
export function validateCursorSort(cursorSort: SortSpec, currentSort: SortSpec): void {
  const cursorSortStr = JSON.stringify(cursorSort);
  const currentSortStr = JSON.stringify(currentSort);

  if (cursorSortStr !== currentSortStr) {
    throw invalidCursor('its sort does not match the query sort');
  }
}

/**
 * Validates cursor version against the server's expected range.
 *
 * - Cursors newer than `expectedVersion` are rejected (client ahead of server).
 * - Cursors older than `minVersion` are rejected (client cached a cursor from
 *   a pre-breaking-change deploy). Default `minVersion = 1` keeps the legacy
 *   "accept anything <= expected" behavior; bump it when you ship a breaking
 *   cursor format change so old clients restart pagination cleanly instead of
 *   silently paginating from the wrong position.
 */
export function validateCursorVersion(
  cursorVersion: number,
  expectedVersion: number,
  minVersion: number = 1,
): void {
  if (cursorVersion > expectedVersion) {
    throw invalidCursor(
      `version ${cursorVersion} is newer than expected version ${expectedVersion}`,
    );
  }
  if (cursorVersion < minVersion) {
    throw invalidCursor(
      `version ${cursorVersion} is older than minimum supported ${minVersion}; restart pagination`,
    );
  }
}

/**
 * Read a sort field off the last document of a page, following a dotted path.
 *
 * A sort key is a Mongo PATH (`metadata.progressPct`), and the query side has always
 * treated it as one: `buildKeysetFilter` emits `{ 'metadata.progressPct': { $lt } }`,
 * which Mongo resolves into the subdocument. The encode side read `doc[field]`, a
 * property named with a literal dot, which no document has. So a keyset sort on any
 * nested field encoded `v: null`, and page two came back through the null branch of
 * the filter: only rows whose sort field IS null, silently, with no error. Exported
 * for the unit test; not part of the public surface.
 */
export function readSortValue(doc: Record<string, unknown>, field: string): unknown {
  if (!field.includes('.')) return doc[field];
  let current: unknown = doc;
  for (const segment of field.split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** A BSON Decimal128 from any driver copy (lean reads return the driver's own class). */
function isDecimal(value: unknown): value is { toString(): string } {
  return (
    value instanceof mongoose.Types.Decimal128 ||
    (typeof value === 'object' &&
      value !== null &&
      (value as { _bsontype?: string })._bsontype === 'Decimal128')
  );
}

/**
 * Serializes a value for cursor storage
 */
function serializeValue(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return null;
  // JSON has no NaN / Infinity (`JSON.stringify(Infinity)` is `null`): keep them as text, `Number()` reads them back.
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  if (value instanceof Date) return value.toISOString();
  if (value instanceof mongoose.Types.ObjectId) return value.toString();
  if (isDecimal(value)) return value.toString();
  return value as string | number | boolean;
}

/**
 * Gets the type identifier for a value
 */
function getValueType(value: unknown): ValueType {
  if (value === null || value === undefined) return 'null' as ValueType;
  if (value instanceof Date) return 'date';
  if (value instanceof mongoose.Types.ObjectId) return 'objectid';
  if (isDecimal(value)) return 'decimal';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'string') return 'string';
  return 'unknown';
}

/**
 * Rehydrates a serialized value back to its original type
 */
function rehydrateValue(serialized: unknown, type: ValueType): unknown {
  if (type === ('null' as ValueType) || serialized === null) return null;
  switch (type) {
    case 'date':
      return new Date(serialized as string);
    case 'objectid':
      return new mongoose.Types.ObjectId(serialized as string);
    case 'decimal':
      return mongoose.Types.Decimal128.fromString(serialized as string);
    case 'boolean':
      return serialized === true || serialized === 'true';
    case 'number':
      return Number(serialized);
    default:
      return serialized;
  }
}

/**
 * Resolve a cursor token into the keyset query filter. Shared by `PaginationEngine.stream()` and
 * `Repository.lookupPopulate()`. The token must carry the SAME scope fingerprint as this call
 * (`cursorScope`), else it is refused: a position is only meaningful within the collection,
 * filter and collation that produced it. Every refusal is a 400 with a closed code.
 */
export function resolveCursorFilter(
  after: string,
  sort: SortSpec,
  cursorVersion: number,
  baseFilters: Record<string, unknown>,
  minCursorVersion: number,
  /** Direction to build the predicate in (a `before` walk runs inverted); validated against `sort`. */
  buildSort: SortSpec,
  /** This call's scope fingerprint. */
  scope: string,
  /** When set, every cursor must carry a valid HMAC. See `./cursor-signing`. */
  secret?: CursorSecret,
): Record<string, unknown> {
  const cursor = decodeCursor(after, secret);
  if (cursor.scope !== scope) throw cursorScopeMismatch();
  validateCursorVersion(cursor.version, cursorVersion, minCursorVersion);
  // Validated against the minting sort, built in the walking direction.
  validateCursorSort(cursor.sort, sort);
  return buildKeysetFilter(baseFilters, buildSort, cursor.value, cursor.id, cursor.values);
}

/**
 * {@link resolveCursorFilter} as ordered query segments (`buildKeysetSegments`): one segment unless the
 * cursor holds null at a sort key followed by another, where MongoDB's `SORT_MERGE` would misorder
 * missing against null. Same validation, same refusals.
 */
export function resolveCursorSegments(
  after: string,
  sort: SortSpec,
  cursorVersion: number,
  baseFilters: Record<string, unknown>,
  minCursorVersion: number,
  buildSort: SortSpec,
  scope: string,
  secret?: CursorSecret,
): KeysetSegment[] {
  const cursor = decodeCursor(after, secret);
  if (cursor.scope !== scope) throw cursorScopeMismatch();
  validateCursorVersion(cursor.version, cursorVersion, minCursorVersion);
  validateCursorSort(cursor.sort, sort);
  const fields = Object.keys(buildSort).filter((k) => k !== '_id');
  const values: Record<string, unknown> =
    cursor.values ?? (fields.length === 1 ? { [fields[0] as string]: cursor.value } : {});
  return buildKeysetSegments(baseFilters, buildSort, cursor.id, values);
}
