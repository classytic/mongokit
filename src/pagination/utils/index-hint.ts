/**
 * Schema index compatibility check for keyset pagination.
 *
 * Keyset (cursor) pagination with filters + sort performs well only when a
 * compound index exists whose key ordering matches MongoDB's ESR rule:
 *
 *   Equality fields → Sort fields
 *
 * An index `{ a:1, b:1, c:-1 }` efficiently serves:
 *   - filter: { a, b }, sort: { c: -1 }
 *   - filter: { a, b }, sort: { c: 1 }   (index walked in reverse)
 *
 * The warning emitted by PaginationEngine.stream() is only useful when no
 * such index exists. This module inspects the schema's declared indexes and
 * answers the question cheaply.
 *
 * Caveat: schema.indexes() does NOT return indexes created directly on the
 * underlying collection (e.g. via migrations or db.collection.createIndex()).
 * Callers should phrase any warning as "no matching schema-declared index"
 * to avoid a second class of false positives.
 */

import type { Model } from 'mongoose';

/** Raw schema index tuple shape. */
export type SchemaIndexTuple = [Record<string, unknown>, Record<string, unknown>?];

/**
 * The only operators that give the query planner a *bounded equality* it can
 * lead an index with. Everything else (`$ne`, `$nin`, `$gt(e)`, `$lt(e)`,
 * `$all`, `$elemMatch`, `$regex`, `$exists`, …) is a range predicate and, per ESR,
 * must come AFTER the sort keys — never in the leading prefix.
 *
 * `$all` is intentionally excluded: although it combines equality matches,
 * it targets multikey data, whose bounded index prefix cannot generally
 * provide a subsequent index sort. Treating it as residual avoids claiming
 * that a multikey-prefix compound index satisfies the sort.
 */
const EQUALITY_OPERATORS = new Set(['$eq', '$in']);

/**
 * Is a top-level filter value a RANGE predicate (as opposed to equality)?
 *
 * Only a plain operator object — one whose own keys start with `$` — can be a
 * range. Scalars, `Date`, `ObjectId`, arrays, and embedded-doc equality
 * matches (`{ nested: { a: 1 } }`) are all equality for index-leading
 * purposes. An operator object is equality iff every `$`-operator it uses is
 * in {@link EQUALITY_OPERATORS}.
 */
function isRangePredicate(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const operatorKeys = Object.keys(value as Record<string, unknown>).filter((k) =>
    k.startsWith('$'),
  );
  if (operatorKeys.length === 0) return false; // embedded-doc / value equality
  return operatorKeys.some((k) => !EQUALITY_OPERATORS.has(k));
}

/**
 * Split top-level filter fields into ESR equality vs range predicates.
 *
 * The keyset index check follows MongoDB's ESR rule (Equality → Sort →
 * Range). Only equality predicates belong in an index's leading prefix; a
 * range predicate placed there stops the planner from using any later key for
 * bounds OR for satisfying the sort. So the compatibility check and the
 * recommended-index shape must treat the two classes differently — a field
 * filtered by a range should TRAIL the sort keys, not lead them.
 *
 * `$`-prefixed top-level keys (`$and`/`$or`/…) are ignored (the caller decides
 * how to handle logical combinators).
 */
export function classifyFilterFields(filters: Record<string, unknown>): {
  equality: string[];
  range: string[];
} {
  const equality: string[] = [];
  const range: string[] = [];
  for (const [key, value] of Object.entries(filters)) {
    if (key.startsWith('$')) continue;
    if (isRangePredicate(value)) range.push(key);
    else equality.push(key);
  }
  return { equality, range };
}

/**
 * The ESR index to recommend for a keyset query: equality → sort (incl. the `_id`
 * tiebreaker) → range, each field ONCE. A filtered field that is also a sort key
 * takes its sort position — Mongo rejects an index naming a key twice.
 */
export function recommendKeysetIndex(
  filters: Record<string, unknown>,
  sort: Record<string, 1 | -1>,
): Array<[string, 1 | -1]> {
  const { equality, range } = classifyFilterFields(filters);
  const notSorted = (f: string) => !Object.hasOwn(sort, f);
  return [
    ...equality.filter(notSorted).map((f): [string, 1 | -1] => [f, 1]),
    ...Object.entries(sort),
    ...range.filter(notSorted).map((f): [string, 1 | -1] => [f, 1]),
  ];
}

/**
 * Is `sort` ALREADY a total order over the rows `filters` selects, through a declared unique index?
 *
 * A unique index (not partial, not sparse, no collation: each of those lets two rows share the key as the
 * sort sees it) whose every key is either a sort key or pinned by a scalar equality in the filter admits
 * no two rows that tie on the sort: `{ incidentId: 1, seq: 1 }` unique, `filter { incidentId }`,
 * `sort { seq: 1 }`. Then the unique key IS the tiebreaker, and appending `_id` would only stop the
 * index serving the sort. `$in` does not pin (rows of two incident ids can share a `seq`).
 */
export function sortIsTotalByUniqueIndex(
  indexes: SchemaIndexTuple[],
  filters: Record<string, unknown>,
  sort: Record<string, 1 | -1>,
): boolean {
  const pinned = new Set(
    Object.entries(filters)
      .filter(([k, v]) => {
        if (k.startsWith('$')) return false;
        if (v === null || typeof v !== 'object' || Array.isArray(v)) return v !== null;
        const ops = Object.keys(v as Record<string, unknown>);
        if (ops.length === 0 || !ops.every((o) => o.startsWith('$'))) {
          return !(v instanceof RegExp);
        }
        return ops.length === 1 && ops[0] === '$eq' && (v as { $eq: unknown }).$eq !== null;
      })
      .map(([k]) => k),
  );
  for (const [spec, options] of indexes) {
    const o = (options ?? {}) as Record<string, unknown>;
    if (o.unique !== true || o.sparse === true || o.partialFilterExpression || o.collation)
      continue;
    const keys = Object.entries(spec ?? {});
    if (keys.length === 0 || keys.some(([, d]) => typeof d !== 'number')) continue;
    if (keys.every(([k]) => k in sort || pinned.has(k))) return true;
  }
  return false;
}

/**
 * Read a Mongoose schema's declared indexes, defensively.
 * Returns an empty array on any introspection failure.
 */
export function readSchemaIndexes(
  Model: Model<unknown> | { schema?: unknown },
): SchemaIndexTuple[] {
  try {
    const schema = (Model as { schema?: { indexes?: () => SchemaIndexTuple[] } }).schema;
    if (!schema || typeof schema.indexes !== 'function') return [];
    const raw = schema.indexes();
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

/**
 * Does any schema-declared compound index satisfy ESR for the given
 * equality filter fields + sort?
 *
 * Rules:
 *   1. The first N keys of the index (N = filterFields.length) must be
 *      exactly the equality filter fields in any order (set equality).
 *   2. The next M keys (M = sortKeys.length) must match the sort keys in
 *      exact declared order.
 *   3. Directions must all match OR all be inverse (MongoDB can walk an
 *      index in reverse, but only if every sort field flips together).
 *   4. Indexes with more total keys than needed are still accepted when
 *      the above prefix holds — Mongo just ignores trailing fields.
 *
 * Notes:
 *   - Hashed / text / 2dsphere indexes are skipped (not usable for sort).
 *   - Unique, partial, sparse options don't affect compatibility.
 *   - When `filterFields` is empty, a sort-only prefix match is sufficient.
 *
 * @param indexes      Raw `[spec, options?]` tuples from `schema.indexes()`.
 * @param filterFields Top-level equality filter keys (already stripped of `$*`).
 * @param sort         Normalized sort spec `{ field: 1 | -1 }`.
 */
export function hasCompatibleKeysetIndex(
  indexes: SchemaIndexTuple[],
  filterFields: string[],
  sort: Record<string, 1 | -1>,
): boolean {
  const sortKeys = Object.keys(sort);
  if (sortKeys.length === 0) return true; // degenerate — caller wouldn't warn

  // A filtered field that is also a sort key is served by its sort position;
  // demanding it in the prefix too would require a key repeated in one index.
  const prefixFields = filterFields.filter((f) => !Object.hasOwn(sort, f));
  const filterSet = new Set(prefixFields);
  const prefixLen = prefixFields.length;

  for (const [spec] of indexes) {
    if (!spec || typeof spec !== 'object') continue;

    const entries = Object.entries(spec);
    if (entries.length < prefixLen + sortKeys.length) continue;

    // Skip non-btree indexes — "text", "2dsphere", "hashed" directions can't
    // serve an ordered sort.
    const hasNonBtree = entries.some(([, dir]) => typeof dir !== 'number');
    if (hasNonBtree) continue;

    // 1. Equality prefix: first `prefixLen` keys must equal filterFields as a set.
    const equalityPrefix = entries.slice(0, prefixLen).map(([k]) => k);
    if (equalityPrefix.length !== prefixLen) continue;
    const prefixOk =
      equalityPrefix.every((k) => filterSet.has(k)) && new Set(equalityPrefix).size === prefixLen;
    if (!prefixOk) continue;

    // 2. Sort suffix: next `sortKeys.length` entries must match sort keys in order.
    const sortSuffix = entries.slice(prefixLen, prefixLen + sortKeys.length);
    if (sortSuffix.length !== sortKeys.length) continue;

    let namesMatch = true;
    for (let i = 0; i < sortKeys.length; i++) {
      if (sortSuffix[i][0] !== sortKeys[i]) {
        namesMatch = false;
        break;
      }
    }
    if (!namesMatch) continue;

    // 3. Direction: all match, or all inverse.
    const forward = sortKeys.every((k, i) => sortSuffix[i][1] === sort[k]);
    const reverse = sortKeys.every((k, i) => sortSuffix[i][1] === -sort[k]);
    if (forward || reverse) return true;
  }

  return false;
}
