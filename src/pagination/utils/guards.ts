/**
 * Pagination guards shared by every paged read: the deep-offset refusal, the unique `_id`
 * tiebreaker that makes a sort a total order, and the cursor SCOPE fingerprint — a hash of
 * (collection, post-policy filter, collation) carried in every cursor, so a cursor replayed
 * against another collection, tenant, filter or collation is refused, never re-anchored.
 */

import { createHash } from 'node:crypto';
import type { HttpError } from '@classytic/repo-core/errors';
import { CURSOR_ERROR_CODES } from '@classytic/repo-core/pagination';
import type { SortSpec } from '../../types/core.js';
import { createError } from '../../utils/error.js';
import { warnOnce } from '../../utils/logger.js';

export const PAGINATION_ERROR_CODES = {
  OFFSET_TOO_DEEP: 'mongokit.pagination.offset_too_deep',
  /** repo-core's shared cursor vocabulary (one code set across kits and merged cursors). */
  CURSOR_INVALID: CURSOR_ERROR_CODES.INVALID,
  CURSOR_SCOPE_MISMATCH: CURSOR_ERROR_CODES.SCOPE_MISMATCH,
  /** A keyset sort key holds an array, a subdocument or Binary: no cursor can order it. */
  CURSOR_UNSUPPORTED_SORT_VALUE: 'mongokit.pagination.cursor_unsupported_sort_value',
} as const;

/** Refuse an offset page whose skip exceeds the cap: the scan cost grows with the skip. */
export function assertOffsetWithinCap(skip: number, maxOffset: number): void {
  if (skip > maxOffset) {
    throw createError(
      400,
      `Offset ${skip} exceeds the deepest allowed offset (${maxOffset}); page with keyset (sort + after) instead`,
      { code: PAGINATION_ERROR_CODES.OFFSET_TOO_DEEP, meta: { skip, maxOffset } },
    );
  }
}

/** Append `_id` (in the last key's direction) unless the sort already ends on it. */
export function withIdTiebreak(sort: SortSpec): SortSpec {
  const keys = Object.keys(sort);
  if (keys.length === 0 || keys.includes('_id')) return sort;
  return { ...sort, _id: sort[keys[keys.length - 1] as string] ?? 1 };
}

/** Append each group key (ascending) that the sort does not already name: IR rows are unique per group. */
export function withGroupTiebreak(
  sort: Record<string, 1 | -1>,
  groupKeys: readonly string[],
): Record<string, 1 | -1> {
  const out = { ...sort };
  for (const key of groupKeys) if (!(key in out)) out[key] = 1;
  return out;
}

export function invalidCursor(message: string): HttpError {
  return createError(400, `Invalid cursor: ${message}`, {
    code: PAGINATION_ERROR_CODES.CURSOR_INVALID,
  });
}

/**
 * A keyset sort key holding a value no cursor predicate can order: an array (multikey: the sort takes the
 * min or max element, `$gt` matches any element), a subdocument, Binary. Values only by TYPE, never content.
 */
export function unsupportedSortValue(field: string, value: unknown): HttpError {
  const kind = Array.isArray(value)
    ? 'an array'
    : ((value as { _bsontype?: string } | null)?._bsontype ?? typeof value);
  return createError(
    400,
    `Keyset pagination cannot sort on '${field}': a row holds ${kind}, and a cursor can only order ` +
      'null/missing, numbers, strings, dates, ObjectIds, Decimal128 and booleans (one type per field). ' +
      'Sort on a scalar field, or page with offset.',
    { code: PAGINATION_ERROR_CODES.CURSOR_UNSUPPORTED_SORT_VALUE, meta: { field } },
  );
}

export function cursorScopeMismatch(): HttpError {
  return createError(
    400,
    'Invalid cursor: it was issued for a different collection, tenant, filter or collation',
    { code: PAGINATION_ERROR_CODES.CURSOR_SCOPE_MISMATCH },
  );
}

function canonical(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return { $date: value.toISOString() };
  if (value instanceof RegExp) return { $regex: value.toString() };
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === 'object') {
    const hex = (value as { toHexString?: () => string }).toHexString;
    if (typeof hex === 'function') return { $oid: hex.call(value) };
    const bsontype = (value as { _bsontype?: string })._bsontype;
    if (bsontype) return { [`$${bsontype}`]: String(value) };
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

/** 16-hex fingerprint of what a cursor's position is relative to. */
export function cursorScope(collection: string, filters: unknown, collation: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify([collection, canonical(filters), canonical(collation)]))
    .digest('hex')
    .slice(0, 16);
}

/** Stages after which `_id` no longer identifies one output row (or no longer exists as given). */
const IDENTITY_CHANGING = new Set([
  '$unwind',
  '$group',
  '$replaceRoot',
  '$replaceWith',
  '$unionWith',
  '$bucket',
  '$bucketAuto',
  '$sortByCount',
  '$facet',
  '$densify',
  '$fill',
  '$documents',
]);

function rewritesId(stage: Record<string, unknown>): boolean {
  for (const op of ['$project', '$addFields', '$set'] as const) {
    const body = stage[op];
    if (body && typeof body === 'object' && '_id' in body) return true;
  }
  return stage.$unset === '_id' || (Array.isArray(stage.$unset) && stage.$unset.includes('_id'));
}

/**
 * Whether an offset page over `pipeline` is PROVABLY totally ordered: its last `$sort` contains
 * `_id`, and no stage before that sort changes what `_id` identifies. A heuristic: a sort can be
 * total by domain knowledge (`{ date, entry, line }`), which only the caller can state.
 */
function pipelineSortIsTotal(pipeline: readonly unknown[]): boolean {
  let lastSort = -1;
  pipeline.forEach((s, i) => {
    if (s && typeof s === 'object' && '$sort' in s) lastSort = i;
  });
  if (lastSort === -1) return false;
  const sort = (pipeline[lastSort] as { $sort: Record<string, unknown> }).$sort;
  if (!('_id' in sort)) return false;
  return pipeline.slice(0, lastSort).every((s) => {
    const stage = (s ?? {}) as Record<string, unknown>;
    return !Object.keys(stage).some((k) => IDENTITY_CHANGING.has(k)) && !rewritesId(stage);
  });
}

/** Warn once per call site (model + pipeline shape) that an offset aggregate page may repeat or skip rows. */
export function warnIfSortNotTotal(model: string, pipeline: readonly unknown[]): void {
  if (pipelineSortIsTotal(pipeline)) return;
  const site = `${model}:${JSON.stringify(pipeline.map((s) => (s && typeof s === 'object' ? Object.keys(s) : s)))}:${JSON.stringify(
    pipeline.filter((s) => s && typeof s === 'object' && '$sort' in s),
  )}`;
  warnOnce(
    `sort-not-total:${site}`,
    `[mongokit] aggregatePipelinePaginate on '${model}': the page sort is not provably total, so rows that tie ` +
      'can repeat or be skipped across pages. End the $sort on a key unique per output row, then pass ' +
      '`sortIsTotal: true` (or sort on _id with no $unwind/$group/_id rewrite before the sort).',
  );
}
