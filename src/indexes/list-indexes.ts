/**
 * The standard way to declare the indexes a paginated list needs (docs/pagination.md, "Indexes").
 *
 * Every paginated sort ends in the unique `_id` tiebreaker, so the index that serves a list page is ESR
 * (Equality, Sort, Range) and ENDS WITH `_id`: `{ status: 1, reportedAt: -1, _id: -1 }`. An index that stops
 * at the sort field (`{ status: 1, reportedAt: -1 }`) cannot serve `{ reportedAt: -1, _id: -1 }`, and the
 * server reads and sorts every matching row in memory on every page.
 *
 * A list states the shapes it serves (scope fields on every query, the equality filters clients send, the
 * sorts it offers); `recommendListIndexes` derives one index per unserved (filters, sort) shape, skipping
 * shapes an index already declared (or recommended earlier in the same call) serves; `declareListIndexes`
 * declares them on the schema. Pure: no connection. Building them is `ensureDeclaredIndexes` (boot) or
 * `autoIndex`.
 */

import type { SchemaIndexTuple } from '../pagination/utils/index-hint.js';
import { hasCompatibleKeysetIndex } from '../pagination/utils/index-hint.js';

/** Ascending or descending, as a MongoDB index or sort key. */
export type IndexDirection = 1 | -1;
export type ListSort = string | Readonly<Record<string, IndexDirection>>;

export interface ListIndexSpec {
  /**
   * Equality filters present on EVERY query of this list, in the order the index should lead with them:
   * the tenant field a multi-tenant plugin injects, a soft-delete flag (`deletedAt: null`). Default none.
   */
  scope?: readonly string[];
  /**
   * Equality filters a client sends ONE AT A TIME (`?status=reported`). Each gets an index per sort.
   * Range filters (dates with `[gte]`, `$in` over many values is fine) do not belong here: they trail the
   * sort and need no index of their own when an equality or the sort narrows the read.
   */
  filters?: readonly string[];
  /** Filters sent TOGETHER (`[['status', 'priority']]`): one index per combination per sort. */
  combinations?: readonly (readonly string[])[];
  /**
   * The sorts the list offers, the default sort FIRST: `'-reportedAt'`, `'name'`,
   * `{ priority: 1, reportedAt: -1 }`. One direction is enough: an index serves its exact inverse too.
   * `_id` is appended (the last key's direction) when absent.
   */
  sorts: readonly ListSort[];
  /** Also serve the list with no client filter (scope only). Default true. */
  unfiltered?: boolean;
  /** Options applied to every generated index (a `collation` the list queries with, a `partialFilterExpression`). */
  options?: Record<string, unknown>;
  /**
   * Name each generated index (default: MongoDB's own, `status_1_reportedAt_-1__id_-1`). For apps with a naming
   * convention or code that hints by name. Must differ from any existing index with other keys.
   */
  name?: (key: Record<string, 1 | -1>) => string;
  /**
   * Refuse a spec that derives more than this many NEW indexes (default 12). Every index costs every write
   * and MongoDB allows 64 per collection: narrow `filters`, or name the `combinations` clients really send.
   */
  maxIndexes?: number;
}

export interface RecommendedIndex {
  key: Record<string, IndexDirection>;
  options: Record<string, unknown>;
  /** The shapes this index serves, e.g. `status= sort -reportedAt`. */
  serves: string[];
}

export interface ListIndexReport {
  /** Indexes to declare (none already serves their shapes). */
  recommended: RecommendedIndex[];
  /** Shapes an index already declared serves, with that index's key. */
  served: Array<{ shape: string; by: Record<string, unknown> }>;
}

/** `'-reportedAt,name'` / `{ reportedAt: -1 }` → `{ reportedAt: -1, name: 1 }`. */
export function parseListSort(sort: ListSort): Record<string, IndexDirection> {
  if (typeof sort !== 'string') return { ...sort };
  const out: Record<string, IndexDirection> = {};
  for (const raw of sort.split(/[,\s]+/).filter(Boolean)) {
    const desc = raw.startsWith('-');
    const field = desc || raw.startsWith('+') ? raw.slice(1) : raw;
    out[field] = desc ? -1 : 1;
  }
  return out;
}

/** The sort the server receives: the caller's plus `_id` in the last key's direction. */
function withId(sort: Record<string, IndexDirection>): Record<string, IndexDirection> {
  const keys = Object.keys(sort);
  if (keys.length === 0 || '_id' in sort) return sort;
  return { ...sort, _id: sort[keys[keys.length - 1] as string] as IndexDirection };
}

function stable(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${k}:${stable(obj[k])}`)
    .join(',')}}`;
}

/**
 * Whether an index declared with `opts` can serve a list queried with `wanted` options. A sparse or
 * partial index misses rows, so the planner will not use it for an unfiltered sort; a collation must
 * match the query's for string keys to be ordered by it.
 */
function optionsServe(
  opts: Record<string, unknown> | undefined,
  wanted: Record<string, unknown> | undefined,
): boolean {
  const o = opts ?? {};
  const w = wanted ?? {};
  if (o.sparse === true && w.sparse !== true) return false;
  for (const name of ['partialFilterExpression', 'collation'] as const) {
    if (stable(o[name] ?? null) !== stable(w[name] ?? null)) return false;
  }
  return true;
}

function describe(equality: readonly string[], sort: Record<string, IndexDirection>): string {
  const eq = equality.length ? equality.map((f) => `${f}=`).join('&') : '(no filter)';
  const s = Object.entries(sort)
    .map(([k, d]) => (d === -1 ? `-${k}` : k))
    .join(',');
  return `${eq} sort ${s}`;
}

/**
 * The ESR + `_id` indexes a list needs, given the indexes already declared (`schema.indexes()`).
 * Throws when the spec would add more than `maxIndexes`.
 */
export function recommendListIndexes(
  spec: ListIndexSpec,
  existing: readonly SchemaIndexTuple[] = [],
): ListIndexReport {
  if (!spec.sorts || spec.sorts.length === 0) {
    throw new Error('[mongokit] recommendListIndexes: a list needs at least one sort');
  }
  const scope = [...(spec.scope ?? [])];
  const groups: string[][] = [];
  if (spec.unfiltered !== false) groups.push([]);
  for (const f of spec.filters ?? []) groups.push([f]);
  for (const combo of spec.combinations ?? []) groups.push([...combo]);

  const known: SchemaIndexTuple[] = [...existing];
  const recommended: RecommendedIndex[] = [];
  const served: ListIndexReport['served'] = [];

  for (const rawSort of spec.sorts) {
    const sort = withId(parseListSort(rawSort));
    for (const group of groups) {
      const equality = [...new Set([...scope, ...group])].filter((f) => f !== '_id');
      const shape = describe(equality, sort);
      const servedBy = known.find(
        ([key, opts]) =>
          optionsServe(opts, spec.options) && hasCompatibleKeysetIndex([[key]], equality, sort),
      );
      if (servedBy) {
        const ownIdx = recommended.find((r) => r.key === servedBy[0]);
        if (ownIdx) ownIdx.serves.push(shape);
        else served.push({ shape, by: servedBy[0] });
        continue;
      }
      // Equality first (scope order, then the group), then the sort ending in `_id`. A filtered field
      // that is also a sort key takes its sort position (an index names a key once).
      const key: Record<string, IndexDirection> = {};
      for (const f of equality) if (!(f in sort)) key[f] = 1;
      Object.assign(key, sort);
      const options = { ...(spec.options ?? {}), ...(spec.name ? { name: spec.name(key) } : {}) };
      known.push([key, options]);
      recommended.push({ key, options, serves: [shape] });
    }
  }

  const max = spec.maxIndexes ?? 12;
  if (recommended.length > max) {
    throw new Error(
      `[mongokit] recommendListIndexes: this list would add ${recommended.length} indexes (max ${max}). ` +
        'Every index costs every write; name the filter combinations clients really send ' +
        '(`combinations`), drop filters that a scope or another filter already narrows, or raise `maxIndexes`.',
    );
  }
  return { recommended, served };
}

/** The slice of a Mongoose schema this needs. */
export interface IndexDeclaringSchema {
  indexes(): Array<[Record<string, unknown>, Record<string, unknown>?]>;
  index(fields: Record<string, unknown>, options?: Record<string, unknown>): unknown;
}

/**
 * Declare on `schema` the ESR + `_id` indexes `spec` needs and no declared index already serves. Call it
 * where the schema is built (before the model compiles, so `autoIndex` and `ensureDeclaredIndexes` see
 * them). Returns what it declared. Idempotent: a second call over the same spec declares nothing.
 *
 * ```ts
 * declareListIndexes(schema, {
 *   scope: ['organizationId'],
 *   filters: ['status', 'stationId'],
 *   sorts: ['-reportedAt'],
 * });
 * // declares { organizationId: 1, reportedAt: -1, _id: -1 },
 * //          { organizationId: 1, status: 1, reportedAt: -1, _id: -1 },
 * //          { organizationId: 1, stationId: 1, reportedAt: -1, _id: -1 }
 * ```
 */
export function declareListIndexes(
  schema: IndexDeclaringSchema,
  spec: ListIndexSpec,
): RecommendedIndex[] {
  const { recommended } = recommendListIndexes(spec, schema.indexes() as SchemaIndexTuple[]);
  for (const r of recommended) schema.index(r.key, r.options);
  return recommended;
}

/**
 * A spec from a query parser's allowlists (arc resources: `queryParser.allowedFilterFields`,
 * `allowedSortFields`, the resource's `defaultSort`). Unique and range fields should be listed in
 * `exclude` (an `_id` / `number` lookup returns one row; a date range trails the sort).
 */
export function listIndexSpecFrom(input: {
  allowedFilterFields?: readonly string[];
  allowedSortFields?: readonly string[];
  defaultSort?: string;
  scope?: readonly string[];
  exclude?: readonly string[];
  options?: Record<string, unknown>;
  maxIndexes?: number;
}): ListIndexSpec {
  const exclude = new Set(['_id', ...(input.exclude ?? [])]);
  const sorts: ListSort[] = [];
  const seenSort = new Set<string>();
  for (const s of [input.defaultSort, ...(input.allowedSortFields ?? [])]) {
    if (!s) continue;
    const parsed = parseListSort(s);
    const sig = Object.keys(parsed).join(',');
    if (seenSort.has(sig)) continue;
    seenSort.add(sig);
    sorts.push(parsed);
  }
  return {
    ...(input.scope ? { scope: input.scope } : {}),
    filters: (input.allowedFilterFields ?? []).filter((f) => !exclude.has(f)),
    sorts: sorts.length ? sorts : ['-createdAt'],
    ...(input.options ? { options: input.options } : {}),
    ...(input.maxIndexes !== undefined ? { maxIndexes: input.maxIndexes } : {}),
  };
}
