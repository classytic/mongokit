/**
 * Filter Utilities
 *
 * Build MongoDB filters for keyset pagination with proper cursor positioning.
 */

import type { AnyDocument, FilterQuery, ObjectId, SortSpec } from '../../types/core.js';

/**
 * Combine the caller's filters with the keyset position predicate.
 *
 * NEVER by spreading. `{ ...baseFilters, $or: position }` REPLACES a caller's own
 * `$or`, and `{ ...baseFilters, _id: { $lt } }` replaces a caller's `_id: { $in }` —
 * so page 1 honoured the filter and page 2 silently widened past it. Nothing threw;
 * the second page simply had rows the first page's filter excluded.
 *
 * `$and` composes without collision whatever keys either side uses. The spread is
 * kept only when no key is shared, because a flat filter is what every existing
 * test, index hint and explain plan was written against.
 */
function combine(
  baseFilters: FilterQuery<AnyDocument>,
  position: Record<string, unknown>,
): FilterQuery<AnyDocument> {
  const collides = Object.keys(position).some((key) => key in baseFilters);
  if (!collides) return { ...baseFilters, ...position } as FilterQuery<AnyDocument>;
  return { $and: [baseFilters, position] } as FilterQuery<AnyDocument>;
}

/**
 * The "strictly after this value" predicates for ONE field of the cascade,
 * with the null boundary handled on BOTH sides rather than emitted.
 *
 * BSON orders `null` (and a missing field, which sorts with it) below every
 * typed value, and `$gt`/`$lt` never cross that line: `{ $lt: 0 }` does not
 * match null, `{ $gt: null }` matches nothing. So a walk that reached the
 * boundary simply ended — `hasMore: false`, every null-valued row unread, and
 * no error. Four positions, four answers:
 *
 *   asc,  typed v → `{ $gt: v }`            nulls sorted BEFORE v; already passed
 *   asc,  null    → `{ $ne: null }`         every typed value comes after null
 *   desc, typed v → `{ $lt: v }` OR `null`  nulls sort AFTER every typed value
 *   desc, null    → nothing                 nulls are last; nothing follows
 *
 * A position can therefore need two branches (desc, typed) or none (desc,
 * null), which is why this returns a list and the cascade emits one `$or`
 * branch per entry. `{ field: null }` matches null AND missing — exactly the
 * set that sorts at that position.
 */
function afterValue(operator: '$gt' | '$lt', value: unknown): unknown[] {
  const isNull = value === null || value === undefined;
  if (operator === '$gt') return isNull ? [{ $ne: null }] : [{ $gt: value }];
  return isNull ? [] : [{ $lt: value }, null];
}

/**
 * Builds MongoDB filter for keyset pagination
 * Creates compound $or condition for proper cursor-based filtering
 *
 * Every field takes the operator from ITS OWN direction, so a mixed-direction
 * sort (`{ priority: 1, createdAt: -1 }`, the ESR-shaped index) paginates
 * correctly: "after (p, t)" is `p > p0 OR (p = p0 AND t < t0) OR (p = p0 AND
 * t = t0 AND _id < id0)`. The cascade is the tuple comparison; the directions
 * are per position in the tuple.
 *
 * @param baseFilters - Existing query filters
 * @param sort - Normalized sort specification (validated; `_id` present)
 * @param cursorValue - Primary field value from cursor
 * @param cursorId - _id value from cursor
 * @returns MongoDB filter with keyset condition
 *
 * @example
 * buildKeysetFilter(
 *   { status: 'active' },
 *   { createdAt: -1, _id: -1 },
 *   new Date('2024-01-01'),
 *   new ObjectId('...')
 * )
 * // Returns:
 * // {
 * //   status: 'active',
 * //   $or: [
 * //     { createdAt: { $lt: Date('2024-01-01') } },
 * //     { createdAt: Date('2024-01-01'), _id: { $lt: ObjectId('...') } }
 * //   ]
 * // }
 */
export function buildKeysetFilter(
  baseFilters: FilterQuery<AnyDocument>,
  sort: SortSpec,
  cursorValue: unknown,
  cursorId: ObjectId | string,
  /** Compound sort values for multi-field keyset (field → rehydrated value) */
  cursorValues?: Record<string, unknown>,
): FilterQuery<AnyDocument> {
  const sortFields = Object.keys(sort).filter((k) => k !== '_id');
  const idOperator = (sort._id ?? sort[sortFields[0]] ?? -1) === 1 ? '$gt' : '$lt';

  // Single-field keyset — one sort field plus the `_id` tiebreaker.
  if (sortFields.length <= 1 && !cursorValues) {
    const primaryField = sortFields[0] || '_id';
    if (primaryField === '_id') {
      return combine(baseFilters, { _id: { [idOperator]: cursorId } });
    }
    const operator = sort[primaryField] === 1 ? '$gt' : '$lt';
    const ranges = afterValue(operator, cursorValue).map((r) => ({ [primaryField]: r }));
    const tie = { [primaryField]: cursorValue ?? null, _id: { [idOperator]: cursorId } };
    return combine(baseFilters, ranges.length ? { $or: [...ranges, tie] } : tie);
  }

  // Compound keyset: build cascading $or for N sort fields + _id tie-breaker
  // For { a: -1, b: -1, _id: -1 } with cursor {a: 5, b: date, _id: id}:
  // $or: [
  //   { a: { $lt: 5 } },
  //   { a: 5, b: { $lt: date } },
  //   { a: 5, b: date, _id: { $lt: id } }
  // ]
  const values = cursorValues || { [sortFields[0]]: cursorValue };
  const allFields = [...sortFields, '_id'];
  const allValues: Record<string, unknown> = { ...values, _id: cursorId };
  const orConditions: Record<string, unknown>[] = [];

  for (let i = 0; i < allFields.length; i++) {
    const field = allFields[i];
    const operator = field === '_id' ? idOperator : sort[field] === 1 ? '$gt' : '$lt';
    // Equality on all preceding fields (null here matches null AND missing,
    // which is the set that sorts at that position).
    const prefix: Record<string, unknown> = {};
    for (let j = 0; j < i; j++) {
      prefix[allFields[j]] = allValues[allFields[j]] ?? null;
    }
    // Zero, one or two branches — see `afterValue`. `_id` is never null, so it
    // gets the plain operator: a `{ _id: null }` branch would ride every
    // descending query and match nothing.
    const ranges =
      field === '_id' ? [{ [idOperator]: cursorId }] : afterValue(operator, allValues[field]);
    for (const range of ranges) {
      orConditions.push({ ...prefix, [field]: range });
    }
  }

  // Every branch dropped means the cursor sits past the last reachable row.
  // Match nothing — explicitly, rather than by returning the unfiltered base.
  if (orConditions.length === 0) return combine(baseFilters, { _id: { $in: [] } });
  return combine(baseFilters, { $or: orConditions });
}

/** One query of a keyset continuation: run in order, each filling what the previous left of the page. */
export interface KeysetSegment {
  filter: FilterQuery<AnyDocument>;
  sort: SortSpec;
}

/**
 * The continuation after a cursor as ORDERED query segments, correct where MongoDB's merge is not.
 *
 * The cascade `$or` (`buildKeysetFilter`) is answered by the planner with one index scan per branch and a
 * `SORT_MERGE` of their outputs. Each scan orders null and missing values as equal (the documented sort
 * order), but the merge compares documents and puts a MISSING value BEFORE null (observed on MongoDB 9.0.4;
 * `tests/integration/pagination-total-order.test.ts`). When the cursor holds null at a sort position that
 * has later positions, every branch after it shares that null prefix, and rows where the field is missing
 * jump ahead of rows where it is null: a page repeats rows and the walk skips others.
 *
 * So a null at position p (not the last) splits the continuation in two:
 *   1. the rest of the cursor's null group: the prefix PINNED by equality (`fields 0..p`), sorted by the
 *      remaining keys only (the merge never compares the pinned ones; an equality prefix leaves the index
 *      serving that sort), split again recursively at the next null;
 *   2. the rows after the group: the cascade branches at positions 0..p, full sort (they never share a
 *      null prefix).
 * Segment 1 rows all sort before segment 2 rows. A cursor with no such null is ONE segment, the cascade.
 */
export function buildKeysetSegments(
  baseFilters: FilterQuery<AnyDocument>,
  sort: SortSpec,
  cursorId: ObjectId | string,
  cursorValues: Record<string, unknown>,
): KeysetSegment[] {
  const fields = Object.keys(sort).filter((k) => k !== '_id');
  const isNull = (v: unknown) => v === null || v === undefined;
  // A null at the LAST key needs no split: only the `_id` tie branch shares that prefix.
  const p = fields.findIndex((f, i) => i < fields.length - 1 && isNull(cursorValues[f]));
  if (p === -1) {
    return [
      {
        filter: buildKeysetFilter(
          baseFilters,
          sort,
          cursorValues[fields[0] as string],
          cursorId,
          fields.length > 1 ? { ...cursorValues } : undefined,
        ),
        sort,
      },
    ];
  }

  // 1. The rest of the null group at p, sorted by what follows p.
  const pinned: Record<string, unknown> = {};
  for (let j = 0; j <= p; j++)
    pinned[fields[j] as string] = cursorValues[fields[j] as string] ?? null;
  const restSort: SortSpec = {};
  for (const key of Object.keys(sort).slice(p + 1)) restSort[key] = sort[key] as 1 | -1;
  if (!('_id' in restSort)) restSort._id = (sort._id ?? 1) as 1 | -1;
  const restValues: Record<string, unknown> = {};
  for (const f of fields.slice(p + 1)) restValues[f] = cursorValues[f];
  const group = buildKeysetSegments(combine(baseFilters, pinned), restSort, cursorId, restValues);

  // 2. The rows after the group: branches 0..p of the cascade.
  const branches: Record<string, unknown>[] = [];
  for (let i = 0; i <= p; i++) {
    const field = fields[i] as string;
    const prefix: Record<string, unknown> = {};
    for (let j = 0; j < i; j++)
      prefix[fields[j] as string] = cursorValues[fields[j] as string] ?? null;
    const operator = sort[field] === 1 ? '$gt' : '$lt';
    for (const range of afterValue(operator, cursorValues[field])) {
      branches.push({ ...prefix, [field]: range });
    }
  }
  if (branches.length === 0) return group;
  const after =
    branches.length === 1
      ? combine(baseFilters, branches[0] as Record<string, unknown>)
      : combine(baseFilters, { $or: branches });
  return [...group, { filter: after, sort }];
}
