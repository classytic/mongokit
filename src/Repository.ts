/**
 * Repository Pattern - Data Access Layer
 *
 * Event-driven, plugin-based abstraction for MongoDB operations
 * Inspired by Meta & Stripe's repository patterns
 *
 * @example
 * ```typescript
 * const userRepo = new Repository(UserModel, [
 *   timestampPlugin(),
 *   softDeletePlugin(),
 * ]);
 *
 * // Create
 * const user = await userRepo.create({ name: 'John', email: 'john@example.com' });
 *
 * // Read with pagination
 * const users = await userRepo.getAll({ page: 1, limit: 20, filters: { status: 'active' } });
 *
 * // Update
 * const updated = await userRepo.update(user._id, { name: 'John Doe' });
 *
 * // Delete
 * await userRepo.delete(user._id);
 * ```
 */

import type { RepositoryCacheHandle } from '@classytic/repo-core/cache';
import type { HttpError } from '@classytic/repo-core/errors';
import {
  conservativeMongoIsTransientConflict,
  VersionConflictError,
} from '@classytic/repo-core/errors';
import type { Filter } from '@classytic/repo-core/filter';
import { isFilter } from '@classytic/repo-core/filter';
import { HOOK_PRIORITY as RC_HOOK_PRIORITY } from '@classytic/repo-core/hooks';
import type { IdentityMapHandle, IdentityMapKit } from '@classytic/repo-core/identity-map';
import type {
  AggregatePaginationResult,
  KeysetPaginationResult,
  OffsetPaginationResult,
  OffsetPaginationResultCore,
} from '@classytic/repo-core/pagination';
import type {
  AggPaginationRequest,
  AggRequest,
  AggResult,
  ArchiveOptions,
  ArchiveResult,
  ArchiveSink,
  ChangeEvent,
  FacetCountsRequest,
  FacetCountsResult,
  FilterInput,
  KeysetAggPaginationResult,
  QueryOptions as RcQueryOptions,
  RepoCapabilities,
  TenantPurgeResult,
  TenantPurgeStrategy,
  WatchOptions,
} from '@classytic/repo-core/repository';
import {
  BULK_UPSERT_ERROR_CODES,
  type BulkUpsertOptions,
  type BulkUpsertResult,
  bulkUpsertOptionsError,
  createDistributionGuard,
  type PaginationParams,
  type PluginType as RcPluginType,
  RepositoryBase,
  type RetryPolicy,
  runChunkedArchive,
  runChunkedPurge,
  summarizeBulkUpsert,
  throwIfAborted,
  validatePluginOrder,
  withRetry,
} from '@classytic/repo-core/repository';
import {
  compileUpdateSpecToMongo,
  isUpdateSpec,
  type UpdateInput,
} from '@classytic/repo-core/update';
import type { CollationOptions as MongoCollationOptions } from 'mongodb';
import type { ClientSession, Model, PipelineStage, PopulateOptions } from 'mongoose';
import mongoose from 'mongoose';
import * as aggregateActions from './actions/aggregate.js';
import { type AggRunOptions, prepareAgg } from './actions/aggregate-ir/execute.js';
import * as aggregateIrActions from './actions/aggregate-ir/index.js';
import { normalizeGroupBy } from './actions/aggregate-ir/normalize.js';
import { createMongoArchiveRun } from './actions/archive.js';
import { executeUpserts, keyIsUnique, planUpserts } from './actions/bulk-upsert.js';
import * as createActions from './actions/create.js';
import * as deleteActions from './actions/delete.js';
import {
  createMongoPurgePort,
  createMongoPurgePortFromFilter,
  purgePortOptions,
  type RetentionTenantPurgeOptions,
} from './actions/purge.js';
import * as readActions from './actions/read.js';
import * as updateActions from './actions/update.js';
import { resolveMongoCapabilities } from './capabilities.js';
import { compileFilterToMongo } from './filter/compile.js';
import {
  ALL_OPERATIONS,
  MUTATING_OPERATIONS,
  OP_REGISTRY,
  operationsByPolicyKey,
} from './operations.js';
import { PaginationEngine } from './pagination/PaginationEngine.js';
import { encodeCursor, resolveCursorFilter } from './pagination/utils/cursor.js';
import {
  assertOffsetWithinCap,
  cursorScope,
  withGroupTiebreak,
  withIdTiebreak,
} from './pagination/utils/guards.js';
import { calculateTotalPages } from './pagination/utils/limits.js';
import { getPrimaryField, validateKeysetSort } from './pagination/utils/sort.js';
import {
  assertRetentionPurgeShape,
  type RetentionPurgeRequest,
} from './plugins/retention-purge.js';
import { searchKeysPlugin } from './plugins/search-keys.plugin.js';
import { AggregationBuilder } from './query/AggregationBuilder.js';
import { LookupBuilder, type LookupOptions } from './query/LookupBuilder.js';
import { hasNearOperator, rewriteNearForCount } from './query/primitives/geo.js';
import { markGoverned, scopeJoins } from './repository/join-scope.js';
import {
  appendLookupStages as appendLookupStagesPure,
  buildLookupProjection,
} from './repository/lookup-populate.js';
import {
  type AggregateDefaults,
  applyToAggregate,
  applyToQuery,
  type CommandKind,
  type PerCallQueryOptions,
  type QueryDefaults,
  type ResolvedQueryOptions,
  resolveQueryOptions,
} from './repository/query-defaults.js';
import { DEFAULT_SEARCH_KEYS_FIELD, prefixSearchFilter } from './search/prefix.js';
import { withTransaction as withTransactionHelper } from './transaction.js';
import { createTxBoundRepo } from './tx-bound.js';
import type {
  ObjectId,
  PopulateSpec,
  ReadPreferenceType,
  SelectSpec,
  SortSpec,
} from './types/core.js';
import type {
  AggregateCallOptions,
  AggregateOptions,
  CacheableOptions,
  CreateOptions,
  DeleteManyResult,
  DeleteResult,
  FindOneAndUpdateOptions,
  GetByIdsOptions,
  LookupPopulateOptions,
  LookupPopulateResult,
  LookupRow,
  OperationOptions,
  ReadOptions,
  SessionOptions,
  UpdateManyResult,
  UpdateOptions,
  WithTransactionOptions,
} from './types/operations.js';
import type {
  AggregatePaginationOptions,
  CountStrategy,
  MongokitPageExtras,
  PaginationConfig,
} from './types/pagination.js';
import type {
  Middleware,
  MinimalRepoView,
  PluginType,
  PrioritizedHook,
  RepositoryContext,
  RepositoryOperation,
  RepositoryOptions,
} from './types/repository.js';
import {
  createError,
  isDuplicateKeyError as isDuplicateKeyErrorUtil,
  parseDuplicateKeyError,
  parseUnavailableError,
} from './utils/error.js';
import { DEFAULT_ID_CHUNK, idChunks } from './utils/id-chunks.js';
import {
  canonicalMongoId,
  clusterIdentity,
  getSchemaIdType,
  isValidIdForType,
} from './utils/id-resolution.js';
import { refuseIfVersion } from './utils/if-version.js';
import { warn, warnOnce } from './utils/logger.js';

/**
 * A filter input as Mongo: a Filter IR compiled, a plain record (Mongo operators) as is. A raw IR
 * node spread into a query matches `doc.op === 'eq'`, so nothing matches and nothing says why.
 */
function toMongoFilter(where: FilterInput | undefined): Record<string, unknown> {
  if (where === undefined) return {};
  return isFilter(where)
    ? (compileFilterToMongo(where) as Record<string, unknown>)
    : (where as Record<string, unknown>);
}

/**
 * Validates that an update patch is homogeneous — either all top-level
 * keys are `$`-prefixed Mongo operators OR none are. Mixed shapes (e.g.
 * `{ $set: {...}, status: 'x' }`) cause Mongo to **silently drop** the
 * flat keys, which is the kind of write-loss bug we won't ship.
 *
 * Hoisted into a named helper so the error stack trace points directly
 * at this function — debugging a "patch mixes operators" failure is now
 * trivial without needing to read the call site.
 *
 * @throws TypeError-style HttpError(400) when the patch is mixed.
 */
function assertNoMixedPatchShape(opName: string, patch: Record<string, unknown>): void {
  const patchKeys = Object.keys(patch);
  const operatorKeys = patchKeys.filter((k) => k.startsWith('$'));
  if (operatorKeys.length === 0 || operatorKeys.length === patchKeys.length) return;
  const flatKeys = patchKeys.filter((k) => !k.startsWith('$'));
  throw createError(
    400,
    `[${opName}] assertNoMixedPatchShape: patch mixes Mongo operators (${operatorKeys.join(', ')}) with raw field keys (${flatKeys.join(', ')}). ` +
      `Mongo would silently DROP the flat keys — that's a write-loss bug we refuse to forward. ` +
      `Either wrap the flat keys in $set explicitly, or remove the operator keys.`,
  );
}

/**
 * Under `ifVersion`, the CAS owns the version field EXCLUSIVELY.
 *
 * The write merges `$inc: { [versionField]: 1 }` into the caller's payload, so
 * a payload that also touches the version field produces one of two silent
 * wrongs: Mongo rejects the whole update with a path-conflict error that names
 * an internal field the caller never wrote (`$set: { __v }`, `$unset`,
 * `$rename`), or the merge quietly overrides the caller's intent (`$inc: { __v: 5 }`
 * becomes `1`). Neither is a failure a caller can act on, so the payload is
 * refused up front and the reason is named.
 *
 * `$inc: { [versionField]: 1 }` is permitted: it is exactly what the CAS does
 * anyway, so a caller declaring it redundantly is stating the truth.
 */
function assertCasOwnsVersionField(
  opName: string,
  patch: Record<string, unknown>,
  versionField: string,
): void {
  for (const [op, value] of Object.entries(patch)) {
    if (!op.startsWith('$')) {
      // Flat-shape payload: the field itself is the key.
      if (op === versionField) {
        throw createError(
          400,
          `[${opName}] payload sets '${versionField}' directly, but the optimistic-concurrency ` +
            `CAS owns that field — it increments it as part of the same write. Remove it; the ` +
            `expected value belongs in \`options.ifVersion\`, not the payload.`,
        );
      }
      continue;
    }
    if (typeof value !== 'object' || value === null) continue;
    const fields = value as Record<string, unknown>;
    if (!(versionField in fields)) continue;
    // The one legal declaration: the increment the CAS performs regardless.
    if (op === '$inc' && fields[versionField] === 1) continue;
    throw createError(
      400,
      `[${opName}] payload's ${op} targets '${versionField}', but the optimistic-concurrency ` +
        `CAS owns that field — it increments it as part of the same write. ` +
        (op === '$inc'
          ? `Only \`$inc: { ${versionField}: 1 }\` is accepted (it matches what the CAS does); ` +
            `any other increment would be silently overridden. `
          : `A conflicting ${op} would either fail the update with a Mongo path conflict or be ` +
            `silently overridden. `) +
        `Remove it; the expected version belongs in \`options.ifVersion\`.`,
    );
  }
}

/** Mongo change-stream document — the subset `watch()` consumes. */
interface MongoChangeDoc {
  /** The event's resume token — opaque BSON; round-trips via `resumeAfter` / `startAfter`. */
  _id?: unknown;
  operationType: string;
  documentKey?: { _id?: unknown };
  fullDocument?: unknown;
  /** Driver ≥6 exposes the commit wall-clock time. */
  wallTime?: Date;
  /** BSON Timestamp — seconds since epoch in the high 32 bits. */
  clusterTime?: { getHighBits?: () => number };
}

/**
 * Event surface `watch()` consumes — satisfied by mongoose's ChangeStream
 * wrapper AND the raw driver ChangeStream.
 */
interface WatchEventStream {
  on(event: 'change', listener: (change: MongoChangeDoc) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  removeListener(event: string, listener: (...args: never[]) => void): unknown;
  close(): Promise<unknown>;
}

/** Filter-bearing ops — those a policy plugin can inject a scope into. */
function carriesAFilter(op: RepositoryOperation): boolean {
  const policyKey = OP_REGISTRY[op].policyKey;
  return policyKey === 'query' || policyKey === 'filters';
}

/**
 * Shapes the guard can never say anything useful about, whatever the key:
 * `watch` (a change stream is cluster-wide however it is filtered) and
 * `getOrCreate` (its filter is the unique key by construction, and a unique
 * index on a sharded collection must already contain the shard key).
 */
const DISTRIBUTION_EXEMPT_SHAPES: ReadonlySet<string> = new Set(['watch', 'getOrCreate']);

/**
 * Verbs the distribution guard inspects — every op whose filter the CALLER
 * assembles and can therefore omit the shard key.
 *
 * DERIVED from `OP_REGISTRY`, not hardcoded: a future query-shaped op is
 * covered by its one registry entry, which is the same rule the strict-query
 * diagnostic below follows and the redundancy the registry exists to remove.
 */
const DISTRIBUTION_GUARDED_OPERATIONS: ReadonlySet<string> = new Set(
  ALL_OPERATIONS.filter(
    (op) =>
      carriesAFilter(op) && !OP_REGISTRY[op].hasIdContext && !DISTRIBUTION_EXEMPT_SHAPES.has(op),
  ),
);

/**
 * Id-addressed verbs (`getById`, `update`, `delete`, `claim*`, `restore`) —
 * guarded ONLY when the distribution key is not the id field.
 *
 * The reasoning they were first excluded under — "the `_id` match is routed,
 * not scattered" — holds only when `_id` IS the shard key. Sharded on anything
 * else (`organizationId`, the tenant-prefixed design this guard mostly exists
 * for), a by-id update is a broadcast to every shard; MongoDB before 7.0
 * rejected `updateOne`/`deleteOne` without the shard key outright. These verbs
 * all take a filter slot too, which is where tenant scope lands — so a scoped
 * write satisfies the guard and only a `bypassTenant` one is flagged, exactly
 * the call that deserves the scrutiny.
 */
const ID_ADDRESSED_OPERATIONS: ReadonlySet<string> = new Set(
  ALL_OPERATIONS.filter(
    (op) =>
      carriesAFilter(op) && OP_REGISTRY[op].hasIdContext && !DISTRIBUTION_EXEMPT_SHAPES.has(op),
  ),
);

/** Mongo `operationType` → portable `ChangeEvent.operation`. */
const CHANGE_OPERATION_MAP: Record<string, ChangeEvent['operation'] | undefined> = {
  insert: 'create',
  update: 'update',
  replace: 'replace',
  delete: 'delete',
};

/**
 * Re-root a compiled Mongo match document under a prefix (`fullDocument`)
 * so a caller filter like `{ status: 'pending' }` matches the change
 * stream's post-image. Logical operators (`$and` / `$or` / `$nor`)
 * recurse; `$`-prefixed top-level operators ($expr etc.) pass through
 * unprefixed — they reference paths explicitly.
 */
function prefixMatchPaths(match: Record<string, unknown>, prefix: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(match)) {
    if (key === '$and' || key === '$or' || key === '$nor') {
      out[key] = (value as Record<string, unknown>[]).map((clause) =>
        prefixMatchPaths(clause, prefix),
      );
    } else if (key.startsWith('$')) {
      out[key] = value;
    } else {
      out[`${prefix}.${key}`] = value;
    }
  }
  return out;
}

/** Best-available commit timestamp for a change-stream document. */
function changeEventTimestamp(change: MongoChangeDoc): Date {
  if (change.wallTime instanceof Date) return change.wallTime;
  const highBits = change.clusterTime?.getHighBits?.();
  if (typeof highBits === 'number' && highBits > 0) return new Date(highBits * 1000);
  return new Date();
}

/**
 * Plugin phase priorities (lower = runs first).
 *
 * Re-exported from `@classytic/repo-core/hooks` so mongokit 3.10 callers see
 * the same constant whether they import from mongokit or directly from
 * repo-core — priorities are identical (POLICY=100, CACHE=200,
 * OBSERVABILITY=300, DEFAULT=500) and the two refs are reference-equal.
 */
export const HOOK_PRIORITY = RC_HOOK_PRIORITY;

/**
 * Production-grade repository for MongoDB.
 *
 * Extends `@classytic/repo-core/repository`'s `RepositoryBase` for the
 * driver-agnostic hook + plugin plumbing (context builder, priority-sorted
 * event engine, plugin-order validator) while layering every Mongo-specific
 * concern — populate, aggregate, lookup, keyset + cursor pagination, $near
 * rewriting — on top.
 *
 * Public surface is byte-stable with mongokit 3.9 (the `_hooks` property is
 * preserved as a live read-through getter; all CRUD, event, and plugin method
 * signatures unchanged). 3.10 is an internal re-plumbing release; consumers
 * upgrading from 3.9 need no code changes.
 */

/**
 * Structural contract {@link Repository.applyTransition} requires of a state
 * machine. `defineStateMachine()` from
 * `@classytic/primitives/state-machine` satisfies it as-is — mongokit
 * deliberately does NOT import primitives; compatibility is structural,
 * the same policy as the arc event-shape mirror. `assertTransition`
 * MUST throw (the domain's typed error) on an illegal `from → to`.
 */
export interface TransitionMachine {
  /** Aggregate name — surfaces in race/missing error messages. */
  readonly name: string;
  assertTransition(entityId: string, from: string, to: string): void;
}

/**
 * `capped` needs an envelope that can say "this total is a FLOOR".
 *
 * `paginate()` and `aggregatePaginate()` carry `totalIsLowerBound` through
 * mongokit's `TExtra` slot. `lookupPopulate` and the aggregate-IR offset path
 * return repo-core's CORE envelope, which has no such slot — so a bounded count
 * there would be indistinguishable from a real one, and a caller would render a
 * ceiling as a total. That is the failure the strategy exists to prevent.
 *
 * So they count exactly, and SAY they did. A deployment-wide `capped` policy
 * keeps working (an exact count is slower, never wrong); the log line is what
 * makes the one path that ignored the policy findable instead of mysterious.
 */
/** Operations whose `lean` defaults to `RepositoryOptions.lean` (`create` is not one). */
const LEAN_DEFAULT_OPS: ReadonlySet<string> = new Set([
  'getById',
  'getByQuery',
  'getOne',
  'update',
]);

function downgradeCappedCount(
  strategy: CountStrategy,
  model: string,
  where: string,
): CountStrategy {
  if (strategy !== 'capped') return strategy;
  warnOnce(
    `capped-downgrade:${model}:${where}`,
    `[mongokit] countStrategy 'capped' is not supported by ${where} on '${model}' — counting exactly. ` +
      'Group counts are exact here: a bounded group count would need its own estimate flag. ' +
      'Use getAll()/aggregatePaginate() where a bounded count matters.',
  );
  return 'exact';
}

/** `Repository.getAll` parameters. */
export type GetAllParams = {
  /** repo-core's: a Mongo record or a Filter IR; `_buildContext` compiles the IR before any hook runs. */
  filters?: PaginationParams['filters'];
  sort?: SortSpec | string;
  cursor?: string;
  after?: string;
  /** Cursor for the PREVIOUS page. Mutually exclusive with `after`/`cursor`. */
  before?: string;
  page?: number;
  pagination?: { page?: number; limit?: number };
  limit?: number;
  search?: string;
  mode?: 'offset' | 'keyset';
  hint?: string | Record<string, 1 | -1>;
  maxTimeMS?: number;
  countStrategy?: CountStrategy;
  /** Ceiling for `countStrategy: 'capped'`. */
  countLimit?: number;
  readPreference?: ReadPreferenceType;
  /** Advanced populate options (from QueryParser or Arc's BaseController) */
  populateOptions?: PopulateOptions[];
  /** Collation for locale-aware string comparison */
  collation?: import('./types/pagination.js').CollationOptions;
  /** Lookup configurations for $lookup joins (from QueryParser or manual) */
  lookups?: LookupOptions[];
  /** Skip pagination entirely — returns raw TDoc[] (same as findAll) */
  noPagination?: boolean;
};

export class Repository<TDoc = unknown> extends RepositoryBase {
  /**
   * Cache handle ATTACHED BY the unified cache plugin at wiring time —
   * `undefined` when no cache is configured. Declared (optional) so
   * consumers and this class's own methods read `this.cache` typed instead
   * of probing through `as unknown as { cache?: … }` — mongokit itself
   * carried that erasure in `invalidateAggregateCache`, and every host that
   * wanted the handle copied it. The plugin's `Object.assign` keeps working
   * unchanged; nothing here constructs the handle.
   */
  declare cache?: RepositoryCacheHandle;
  /** Set by `identityMapPlugin` (`@classytic/repo-core/identity-map`); its reads go through the unit's map. */
  declare identityMap?: IdentityMapHandle;

  /**
   * Runtime capability descriptor required by `StandardRepo<TDoc>`
   * (repo-core 0.6.0). Hosts feature-detect once at boot instead of
   * try/catching `UnsupportedOperationError` per call.
   *
   * **OBSERVED, not declared** (changed 2026-08-05). Until then this was a
   * class field pointing at the static `MONGOKIT_CAPABILITIES`, so
   * `transactions` read `true` for every mongoose-backed repository —
   * including one pointed at a standalone `mongod`, which cannot run a
   * transaction at all. Every kernel boot gate that reads it (wallet, party,
   * invoice, purchase, flow, …) was therefore unfalsifiable decoration
   * (AGENTS.md FAIL LOUD rule 4).
   *
   * Now it derives the deployment-dependent flags (`transactions`,
   * `nestedTransactions`, `changeStreams`) from THIS model's connection and
   * its live SDAM topology. A getter rather than a constructor snapshot on
   * purpose: a repository built before `mongoose.connect()` resolves upgrades
   * its own answer the moment the connection is up, with no invalidation step.
   * When the topology cannot be read the answer is `transactions: false` +
   * `transactionsResolution: 'unknown'` — fail closed, never an optimistic
   * yes (rule 3). See `capabilities.ts` and `probeMongoCapabilities`.
   *
   * `options.capabilities` overrides the whole descriptor for hosts/tests that
   * genuinely know better (a proxied connection, a non-mongoose driver seam).
   */
  get capabilities(): RepoCapabilities {
    return this._capabilitiesOverride ?? resolveMongoCapabilities(this.Model?.db);
  }
  private readonly _capabilitiesOverride: RepoCapabilities | undefined;
  public readonly Model: Model<TDoc>;
  /**
   * Mongoose model name. Duplicated on the instance for BC — arc / catalog /
   * user code read `repo.model`. `RepositoryBase.modelName` points to the
   * same string; prefer `modelName` in new code.
   */
  public readonly model: string;
  public readonly _pagination: PaginationEngine<TDoc>;
  public readonly idField: string;
  /** Version field for `ifVersion` CAS writes. Default '__v'. */
  public readonly versionField: string;
  public readonly searchMode: 'text' | 'regex' | 'auto' | 'prefix';
  public readonly searchFields: string[] | undefined;
  /** Field holding the prefix-search keys (`searchMode: 'prefix'`). Default `'_searchKeys'`. */
  public readonly searchKeysField: string;
  [key: string]: unknown;
  private _hasTextIndex: boolean | null = null;
  /**
   * Wrap-style middleware chain. Composed around every `_runOp`
   * invocation in registration order — earlier-registered middlewares
   * are outer (run first / unwind last). See `useMiddleware()` and
   * the `Middleware<TDoc>` type for the protocol.
   */
  private readonly _middlewares: Middleware<TDoc>[] = [];
  /**
   * Shard-key guard built once from `options.distribution`; `undefined`
   * when not configured so the per-op check is a single falsy test.
   */
  private readonly _checkDistribution:
    | ((operation: string, filter: FilterInput | undefined) => void)
    | undefined;
  /**
   * Whether id-addressed verbs are guarded too — true unless the
   * distribution key IS the id field, where an `_id` match is genuinely
   * routed and guarding would flag every by-id call. See
   * {@link ID_ADDRESSED_OPERATIONS}.
   */
  private readonly _guardIdAddressed: boolean = false;
  /** `RepositoryOptions.lean`: the single-document read / update default. */
  private readonly _leanDefault: boolean = false;
  /** This repository's own `queryDefaults` / `aggregateDefaults` (deployment ones fill the gaps). */
  private readonly _queryDefaults: { query?: QueryDefaults; aggregate?: AggregateDefaults };

  constructor(
    // Accept Mongoose models with methods/statics/virtuals: Model<TDoc, QueryHelpers, Methods, Virtuals>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    Model: Model<TDoc, any, any, any>,
    plugins: PluginType[] = [],
    paginationConfig: PaginationConfig = {},
    options: RepositoryOptions = {},
  ) {
    // Initialize repo-core's hook engine, but defer plugin installation
    // until after Mongo-specific fields exist — several plugins
    // (softDelete, cascade, audit-trail) read `repo.Model` during their
    // `apply()`. Plugin-order validation runs separately below so its
    // warnings fire at the same point mongokit ≤3.9 emitted them.
    super({
      name: Model.modelName,
      hooks: options.hooks ?? 'async',
      pluginOrderChecks: 'off',
      // Standard Schema validation (HOOK_PRIORITY.VALIDATION) + domain-event
      // emission (`<resource>.<verb>` via any EventTransport) are wired by
      // RepositoryBase when these are present — mongokit just forwards them.
      schema: options.schema,
      updateSchema: options.updateSchema,
      events: options.events,
    });
    validatePluginOrder(
      plugins as unknown as readonly RcPluginType[],
      Model.modelName,
      options.pluginOrderChecks ?? 'warn',
      (m) => {
        warn(m);
      },
    );
    this.Model = Model as Model<TDoc>;
    markGoverned(Model);
    this._queryDefaults = { query: options.queryDefaults, aggregate: options.aggregateDefaults };
    this._capabilitiesOverride = options.capabilities;
    this.model = Model.modelName;
    this._pagination = new PaginationEngine(Model, paginationConfig);
    this.idField = options.idField ?? '_id';
    this._leanDefault = options.lean ?? false;
    this.versionField = options.versionField ?? '__v';
    this.searchMode = options.searchMode ?? 'text';
    this.searchFields = options.searchFields;
    this.searchKeysField = options.searchKeysField ?? DEFAULT_SEARCH_KEYS_FIELD;
    this._wireStrictQueryStripDiagnostic(options.warnOnStrictQueryStrip === true);
    this._checkDistribution = options.distribution
      ? createDistributionGuard(
          options.distribution,
          options.distribution.onMiss ??
            ((info) => {
              warn(
                `[mongokit] Repository "${this.model}": ${info.operation} filter omits the distribution key "${info.key}" — ` +
                  `this fans out across every shard. Include the key, list the op in distribution.exemptOperations, or set onMissingKey: 'off'.`,
              );
            }),
        )
      : undefined;
    // Sharded ON the id field → a by-id match is routed and the id-addressed
    // verbs need no filter of their own. Sharded on anything else, they are
    // broadcasts and must carry the key like any other op.
    this._guardIdAddressed =
      options.distribution !== undefined && options.distribution.key !== this.idField;
    if (this.searchMode === 'regex' && (!this.searchFields || this.searchFields.length === 0)) {
      warn(
        `[mongokit] Repository "${this.model}" configured with searchMode: 'regex' but no searchFields provided. getAll({ search }) will throw until searchFields is set.`,
      );
    }
    // Prefix mode derives its keys on every write: the plugin is part of the mode, so it is
    // installed here (unless the caller already listed one) and its preconditions fail boot.
    if (this.searchMode === 'prefix') {
      plugins = [...plugins, ...this._prefixSearchPlugins(plugins)];
    }
    // Now safe to install plugins — Model / idField / _pagination are live.
    // Structural compatibility: mongokit's Plugin<RepositoryInstance> apply
    // signature accepts any object with `use`/`on`/`_buildContext`, which
    // RepositoryBase provides. The cast is runtime-safe since `use()` only
    // calls `plugin(repo)` or `plugin.apply(repo)` without probing generics.
    for (const plugin of plugins as unknown as readonly RcPluginType[]) {
      this.use(plugin);
    }

    // Plugin-presence assertion. Convention-by-documentation isn't
    // enforceable; listing required plugins at the boot boundary fails
    // closed when one is forgotten. Error message lists every missing
    // name so the host fixes them all in one round-trip rather than
    // bisecting through repeated boot failures.
    if (options.requirePlugins && options.requirePlugins.length > 0) {
      const installedNames = new Set(
        (plugins as Array<{ name?: string }>).map((p) => p?.name).filter(Boolean) as string[],
      );
      const missing = options.requirePlugins.filter((name) => !installedNames.has(name));
      if (missing.length > 0) {
        throw new TypeError(
          `[mongokit] Repository "${Model.modelName}" requires plugin(s) that are not installed: ` +
            `${missing.join(', ')}. ` +
            `Add the missing plugin(s) to the constructor's \`plugins\` array, or remove the ` +
            `name from \`options.requirePlugins\`. ` +
            `Installed plugins: ${[...installedNames].join(', ') || '(none)'}.`,
        );
      }
    }
  }

  /**
   * What `identityMapPlugin` needs from this repository: the collection's namespace, the canonical `_id`, the
   * transaction attempt a session is in, the paths a full read omits, and the ops that write.
   */
  get identityMapKit(): IdentityMapKit {
    const Model = this.Model;
    const idType = getSchemaIdType(Model.schema);
    const hiddenPaths = new Set<string>();
    for (const [path, type] of Object.entries(Model.schema.paths)) {
      if ((type as { options?: { select?: unknown } }).options?.select === false)
        hiddenPaths.add(path);
    }
    return {
      namespace: () => `${clusterIdentity(Model.db)}/${Model.db.name}.${Model.collection.name}`,
      idField: '_id',
      canonicalId: (value) => canonicalMongoId(value, idType),
      transactionOf: (session) => {
        const s = session as { inTransaction?: () => boolean; transaction?: object } | undefined;
        if (!s || typeof s.inTransaction !== 'function' || !s.inTransaction() || !s.transaction)
          return undefined;
        const attempt = s.transaction;
        return {
          attempt,
          active: () => s.transaction === attempt && (s.inTransaction?.() ?? false),
        };
      },
      hiddenPaths,
      writeOps: [...MUTATING_OPERATIONS, 'getOrCreate'],
    };
  }

  /**
   * Live read-through view of the hook engine's listener registry.
   *
   * Preserved as a public field on the Repository for back-compat with
   * mongokit ≤3.9 — existing tests and observability code pattern-match
   * `repo._hooks.get('before:getAll')` / `repo._hooks.size`. Each access
   * returns a fresh snapshot of the underlying HookEngine state.
   *
   * Read-only. To register listeners use `repo.on(event, listener, { priority })`.
   */
  get _hooks(): Map<string, PrioritizedHook[]> {
    return this.hooks.listeners() as Map<string, PrioritizedHook[]>;
  }

  /**
   * Fire-and-forget emit aliased through RepositoryBase's async path so
   * error hooks converted to/from sync mode still route uniformly. Mongokit
   * ≤3.9 made this a private method on its subclass; the base class exposes
   * it publicly and wraps it in `_emitHook` below for internal use.
   */
  private async _emitHook(event: string, data: unknown): Promise<void> {
    await this.hooks.emitAccordingToMode(event, data);
  }

  private async _emitErrorHook(event: string, data: unknown): Promise<void> {
    try {
      await this._emitHook(event, data);
    } catch (hookError) {
      // Error hooks must not swallow or override the primary error — log so
      // telemetry failures remain debuggable.
      warn(
        `[${this.model}] Error hook '${event}' threw: ${hookError instanceof Error ? hookError.message : String(hookError)}`,
      );
    }
  }

  /**
   * Wire the `warnOnStrictQueryStrip` diagnostic. When enabled, every
   * filter-shaped op (`getById`, `getByQuery`, `getOne`, `findAll`,
   * `count`, `exists`, `update`, `delete`, `findOneAndUpdate`,
   * `updateMany`, `deleteMany`, `claim`, `claimVersion`, `cursor`)
   * checks its `context.query` keys against the cached set of schema
   * paths. Top-level keys not on the schema get logged once per
   * `(model, key)` pair — so a single bad caller surfaces in dev /
   * staging instead of returning the wrong row in prod.
   *
   * Only runs when `strictQuery !== false` is in effect — if mongoose's
   * strictQuery is off, unknown keys flow through to the driver and
   * the trap doesn't apply.
   */
  private _wireStrictQueryStripDiagnostic(enabled: boolean): void {
    if (!enabled) return;

    // Cache the schema's declared paths once at construction. Includes
    // `_id` and dotted parent prefixes so `address.city` against an
    // `address` Mixed path doesn't false-positive.
    const schema = this.Model.schema;
    const declaredPaths = new Set<string>(['_id']);
    for (const path of Object.keys(schema.paths)) {
      declaredPaths.add(path);
      // Also add each dotted prefix — `a.b.c` declared means `a` and
      // `a.b` count as known parents (Mongo accepts queries on parents).
      const segments = path.split('.');
      for (let i = 1; i < segments.length; i++) {
        declaredPaths.add(segments.slice(0, i).join('.'));
      }
    }

    const modelName = this.model;

    const checkFilter = (filter: unknown): void => {
      // Mongoose stores effective `strictQuery` per schema; off-by-default
      // path means undeclared keys flow through, no trap.
      const strictQuery =
        (schema.options as { strictQuery?: boolean }).strictQuery ??
        ((mongoose as { get?: (k: string) => unknown }).get?.('strictQuery') as
          | boolean
          | 'throw'
          | undefined);
      if (strictQuery === false) return;
      if (!filter || typeof filter !== 'object') return;

      for (const key of Object.keys(filter as Record<string, unknown>)) {
        // Skip top-level Mongo operators ($and / $or / $expr / etc.) —
        // those are syntax, not field paths.
        if (key.startsWith('$')) continue;
        // Take the first segment for dotted paths so `address.city.foo`
        // matches against `address` (parent declared).
        const head = key.split('.')[0];
        if (declaredPaths.has(head) || declaredPaths.has(key)) continue;
        warnOnce(
          `strict-query-strip:${modelName}.${key}`,
          `[mongokit] '${modelName}.${key}' filter key not on schema — strictQuery will silently strip it. ` +
            `Add the field to the schema, or use 'strict: false' / 'strictQuery: false' if you intend dynamic keys.`,
        );
      }
    };

    // Hook every filter-shaped op. Priority: OBSERVABILITY (300) — runs
    // AFTER policy plugins inject their scope, so we check the actual
    // post-policy filter (avoids false-positives on plugin-injected keys
    // that the host's schema does declare). The check is read-only; it
    // never mutates context.
    //
    // Op coverage is derived from `OP_REGISTRY` by `policyKey` — the
    // single source of truth for which bag carries the user's filter.
    // Adding a new query-shaped op (e.g. a future `findCursor`) means
    // one map entry in operations.ts and the diagnostic auto-includes
    // it. Hardcoding the list here was the exact redundancy the
    // registry was meant to eliminate.
    const observabilityPriority = { priority: 300 };
    for (const op of operationsByPolicyKey('query')) {
      this.on(
        `before:${op}`,
        (context: RepositoryContext) => {
          checkFilter(context.query);
        },
        observabilityPriority,
      );
    }
    for (const op of operationsByPolicyKey('filters')) {
      this.on(
        `before:${op}`,
        (context: RepositoryContext) => {
          checkFilter(context.filters);
        },
        observabilityPriority,
      );
    }
  }

  /**
   * Register a wrap-style middleware. Middleware composes AROUND every
   * `_runOp` invocation — it sees the operation name, the live
   * `RepositoryContext`, and a `next()` continuation that runs the
   * remaining chain + the actual op + after/error hooks.
   *
   * **Composes with `repo.on()` and plugins, doesn't replace them.**
   * Middleware is for ergonomics (timing, short-circuit, input/output
   * mutation in a single closure) — NOT for security policy. Use the
   * `before:*` hook engine for tenant scope, soft-delete filtering,
   * cache invalidation, and audit; those plugins MUST run before
   * middleware sees the op.
   *
   * **Execution order on every call** (build/before hooks fire BEFORE
   * the middleware chain dispatches, so middleware cannot wrap a
   * before-hook failure):
   *
   * ```text
   *   _buildContext + before:<op>   ← repo.on('before:*') hooks
   *     [outer middleware pre]      ← repo.useMiddleware() registrations
   *       [...inner middleware pre]
   *         fn (driver call)
   *         after:<op> | error:<op> ← repo.on('after:*' / 'error:*')
   *       [...inner middleware post]
   *     [outer middleware post]
   * ```
   *
   * Why this order matters: a `before:create` hook that injects a
   * tenant filter into `context.query` runs BEFORE the middleware chain
   * is composed. Middleware sees a context that was already scoped by
   * the policy plugins — it never has the authority to short-circuit a
   * tenant check, because the throw from a `before:*` policy hook
   * unwinds before middleware ever fires. That's by design — middleware
   * as a security boundary would be impossible to audit, since
   * registration order would determine whether scope wins.
   *
   * Practical consequence: if you want middleware to observe a policy
   * failure (e.g. metric a tenant-scope rejection), use `repo.on('error:
   * <op>', ...)` instead — that fires from inside the middleware chain
   * and is reachable.
   *
   * Registration order = composition order: the first middleware
   * registered runs outermost (wraps everything else).
   *
   * @example Time every op
   * ```ts
   * repo.useMiddleware(async ({ operation, next }) => {
   *   const start = performance.now();
   *   try { return await next(); }
   *   finally { metrics.record(operation, performance.now() - start); }
   * });
   * ```
   *
   * @example Inject `tenantId` on every create
   * ```ts
   * repo.useMiddleware(async ({ operation, context, next }) => {
   *   if (operation === 'create' && context.data) {
   *     context.data.tenantId = currentTenant();
   *   }
   *   return next();
   * });
   * ```
   *
   * @example Short-circuit (return without `next()` to skip the actual op)
   * ```ts
   * repo.useMiddleware(async ({ operation, context, next }) => {
   *   if (operation === 'getById' && readOnlyMaintenance) {
   *     return cachedReadOnlyResponse(context.id);
   *   }
   *   return next();
   * });
   * ```
   */
  useMiddleware(middleware: Middleware<TDoc>): this {
    this._middlewares.push(middleware);
    return this;
  }

  /**
   * Compose the registered middleware chain around `exec`. Outermost
   * middleware (first registered) wraps innermost. Each middleware sees
   * the live `RepositoryContext` (already populated + run through
   * `before:*` hooks at the call site — see `useMiddleware` JSDoc for
   * the exact order). `after:` / `error:` hooks fire from inside
   * `exec`, so middleware composes WITH plugins, not instead of them.
   *
   * `_runOp` calls this with its standard try/catch envelope; inline-try
   * methods (`getById`, `update`, `delete`, `deleteMany`, `aggregatePaginate`,
   * `lookupPopulate`, plus `getOne`/`getAll` cache-hit branches) call it
   * directly so middleware sees every op — including cached reads — not
   * just the ones routed through `_runOp`.
   */
  private _composeMiddleware<T>(
    op: string,
    context: RepositoryContext,
    exec: () => Promise<T>,
  ): Promise<T> {
    if (this._middlewares.length === 0) return exec();

    let chain: () => Promise<T> = exec;
    for (let i = this._middlewares.length - 1; i >= 0; i--) {
      const mw = this._middlewares[i] as Middleware<TDoc>;
      const next = chain;
      chain = async () =>
        (await mw({
          operation: op,
          context,
          repo: this as unknown as MinimalRepoView<TDoc>,
          next: next as () => Promise<unknown>,
        })) as T;
    }
    return chain();
  }

  /**
   * Standard operation envelope: compose middleware around an exec that
   * runs `fn`, emits `after:<op>` on success or `error:<op>` on failure.
   * Methods with branched in-try logic that emit `after:*` from multiple
   * paths (`getById`, `update`, `delete`, `deleteMany`, `aggregatePaginate`,
   * `lookupPopulate`) keep their inline try/catch and call
   * `_composeMiddleware` directly instead of being forced through this
   * single-result helper.
   */
  private async _runOp<T>(
    op: string,
    context: RepositoryContext,
    fn: () => Promise<T>,
  ): Promise<T> {
    return this._composeMiddleware(op, context, async () => {
      try {
        const result = await this._withResilience(context, fn);
        await this._emitHook(`after:${op}`, { context, result });
        return result;
      } catch (error) {
        await this._emitErrorHook(`error:${op}`, { context, error });
        throw this._handleError(error as Error);
      }
    });
  }

  /**
   * Resilience envelope around the DRIVER round-trip only — the repo-core
   * 0.6.0 `QueryOptions.signal` / `QueryOptions.retryPolicy` contract.
   *
   * `throwIfAborted` stops a cancelled request before the next driver call;
   * `withRetry` retries transient failures with exponential backoff (and is
   * a zero-cost passthrough when no policy was passed, so we wrap
   * unconditionally). Crucially this wraps `fn` AFTER `_buildContext` ran —
   * before-hooks (validation, tenant scope, audit, events) execute exactly
   * once per logical call and are NEVER re-run on retry; only the driver
   * call repeats.
   *
   * Both knobs are read from the context (the options bag is spread into
   * `_buildContext` inputs), so every op routed through `_runOp` — and the
   * inline-try methods that call this directly — honors them uniformly.
   */
  /** One command's time bound and concerns: per call, then this repository, then the deployment. */
  private _opts(kind: CommandKind, perCall: PerCallQueryOptions): ResolvedQueryOptions {
    return resolveQueryOptions(kind, perCall, this._queryDefaults);
  }

  /** How an IR request runs: per-call hints, then this repository's and the deployment's defaults. */
  private _aggRun(req: AggRequest, context: RepositoryContext): AggRunOptions {
    return {
      session: context.session,
      queryOptions: this._opts('aggregate', {
        ...context,
        maxTimeMS: req.executionHints?.maxTimeMs ?? context.maxTimeMS,
        allowDiskUse: req.executionHints?.allowDiskUse ?? context.allowDiskUse,
      }),
      finalize: (stages) => this._scopeJoins(stages, context),
    };
  }

  /** Scope every join in `pipeline` under its owning collection's policy (see `join-scope.ts`). */
  private _scopeJoins(pipeline: readonly unknown[], context: RepositoryContext): PipelineStage[] {
    return scopeJoins(pipeline, {
      connection: this.Model.db,
      context,
      operation: context.operation,
      unscopedJoins: context.unscopedJoins,
    });
  }

  private _withResilience<T>(context: RepositoryContext, fn: () => Promise<T>): Promise<T> {
    const signal = context.signal as AbortSignal | undefined;
    const retryPolicy = context.retryPolicy as RetryPolicy | undefined;
    throwIfAborted(signal);
    return withRetry(fn, retryPolicy, signal);
  }

  /**
   * Create single document
   */
  async create(data: Record<string, unknown>, options: CreateOptions = {}): Promise<TDoc> {
    const context = await this._buildContext('create', { data, ...options });
    return this._runOp('create', context, () =>
      createActions.create(this.Model, context.data || data, {
        ...options,
        queryOptions: this._opts('write', context),
      }),
    );
  }

  /**
   * Create multiple documents
   */
  async createMany(
    dataArray: Record<string, unknown>[],
    options: CreateOptions = {},
  ): Promise<TDoc[]> {
    const context = await this._buildContext('createMany', {
      dataArray,
      ...options,
    });
    return this._runOp('createMany', context, () =>
      createActions.createMany(this.Model, context.dataArray || dataArray, {
        ...options,
        queryOptions: this._opts('write', context),
      }),
    );
  }

  /**
   * Get document by ID
   */
  async getById(id: string | ObjectId, options: CacheableOptions = {}): Promise<TDoc | null> {
    // Prioritize populateOptions over populate for consistency with getAll
    const populateSpec = options.populateOptions || options.populate;
    const context = await this._buildContext('getById', {
      id,
      ...options,
      populate: populateSpec,
    });

    return this._composeMiddleware('getById', context, async () => {
      // Check if cache plugin returned a cached result
      if ((context as Record<string, unknown>)._cacheHit) {
        const cachedResult = (context as Record<string, unknown>)._cachedResult as TDoc | null;
        // Emit after:* hooks so observability, user hooks, etc. still fire on cache hits
        await this._emitHook('after:getById', { context, result: cachedResult, fromCache: true });
        return cachedResult;
      }

      try {
        // Resolve idField: per-call override > repo config > default '_id'
        const effectiveIdField = options.idField ?? this.idField;
        const wantsThrow = context.throwOnNotFound === true || options.throwOnNotFound === true;

        // The driver read alone; a miss is `null` here and the throw is decided once, below.
        const fetch = async (): Promise<TDoc | null> => {
          // Custom idField: query by that field instead of _id
          if (effectiveIdField !== '_id') {
            return this._withResilience(context, () =>
              readActions.getByQuery(
                this.Model,
                { [effectiveIdField]: id, ...(context.query || {}) },
                { ...context, throwOnNotFound: false, queryOptions: this._opts('read', context) },
              ),
            );
          }
          // A structurally invalid id (wrong ObjectId shape, non-numeric for a Number _id) cannot exist:
          // a miss without a round trip. The after-hook still fires below, so a cache claim is released.
          if (!isValidIdForType(id, getSchemaIdType(this.Model.schema))) return null;
          return this._withResilience(context, () =>
            readActions.getById(this.Model, id, {
              ...context,
              throwOnNotFound: false,
              queryOptions: this._opts('read', context),
            }),
          );
        };

        // The unit of work's identity map, when one is installed and this is an identity read.
        const plan = this.identityMap?.plan(context as Record<string, unknown>, {
          field: effectiveIdField,
          value: id,
        });
        let result: TDoc | null;
        let fromIdentityMap = false;
        if (plan) {
          const read = await plan.read(fetch);
          result = read.value as TDoc | null;
          fromIdentityMap = read.hit;
        } else {
          result = await fetch();
        }
        if (!result && wantsThrow) {
          throw createError(404, 'Document not found');
        }
        await this._emitHook(
          'after:getById',
          fromIdentityMap
            ? { context, result, fromCache: true, fromIdentityMap: true }
            : { context, result },
        );
        return result;
      } catch (error) {
        await this._emitErrorHook('error:getById', { context, error });
        throw this._handleError(error as Error);
      }
    });
  }

  /**
   * Batch point-read — the `$in` counterpart to {@link getById}. Fetches every
   * doc whose id (the repo's `idField`, default `_id`) is in `ids` in ONE query,
   * routed through `findAll` so tenant + soft-delete scoping and hooks apply
   * exactly as a single read would. Returns a Map keyed by the stringified id;
   * ids are de-duplicated and ids with no matching doc are simply absent (no
   * throw — mirrors `getById(..., { throwOnNotFound: false })`). Structurally
   * INVALID ids (wrong ObjectId shape, non-numeric for a Number id field, ...)
   * are dropped the same way — an id that cannot exist in the collection is
   * unambiguously a miss, and one malformed id must never poison the rest of
   * the batch. Lean by default (findAll semantics) — pass `{ lean: false }`
   * for hydrated docs.
   *
   * The N+1 killer for hosts that resolve many ids in one tick (order-line
   * snapshotting, availability matrices, dashboard row enrichment):
   *
   * @example
   * const byId = await repo.getByIds(offerIds, ctx);
   * const doc = byId.get(offerId); // O(1); undefined if not found
   *
   * Chunking: ids are split into `$in` slices of `chunkSize` (default `DEFAULT_ID_CHUNK`), one
   * command each — sequential inside a session (a transaction runs one operation at a time),
   * at most `concurrency` (default 4) in flight outside one. `preserveOrder: true` returns an
   * array aligned with `ids` (`undefined` for a miss). Don't exclude the id field via `select`.
   */
  async getByIds(
    ids: ReadonlyArray<string | ObjectId>,
    options: GetByIdsOptions & { preserveOrder: true },
  ): Promise<Array<TDoc | undefined>>;
  async getByIds(
    ids: ReadonlyArray<string | ObjectId>,
    options?: GetByIdsOptions,
  ): Promise<Map<string, TDoc>>;
  async getByIds(
    ids: ReadonlyArray<string | ObjectId>,
    options: GetByIdsOptions = {},
  ): Promise<Map<string, TDoc> | Array<TDoc | undefined>> {
    const {
      chunkSize = DEFAULT_ID_CHUNK,
      concurrency = 4,
      preserveOrder,
      ...readOptions
    } = options;
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new TypeError(
        `getByIds: concurrency must be a positive integer, got ${String(concurrency)}`,
      );
    }
    // Per-call override > repo config > default '_id' — parity with getById.
    const field = options.idField ?? this.idField;
    // Validate against the id FIELD's schema type (not blanket `_id`) so
    // custom-idField repos with String/UUID keys aren't over-filtered.
    const idType = getSchemaIdType(this.Model.schema, field);
    const unique = [...new Set(ids.map((id) => String(id)))].filter((id) =>
      isValidIdForType(id, idType),
    );
    const fetchAll = async (wanted: string[]): Promise<TDoc[]> => {
      const out: TDoc[] = [];
      const chunks = [...idChunks(wanted, chunkSize)];
      const load = async (chunk: string[]) => {
        out.push(...(await this.findAll({ [field]: { $in: chunk } }, readOptions)));
      };
      if (readOptions.session) {
        for (const chunk of chunks) await load(chunk);
      } else {
        for (let i = 0; i < chunks.length; i += concurrency) {
          await Promise.all(chunks.slice(i, i + concurrency).map(load));
        }
      }
      return out;
    };
    const byId = new Map<string, TDoc>();
    // The unit's identity map serves the ids it holds and joins reads in flight; only the rest are fetched.
    // The probe runs the read's policy hooks once (no driver call) so the key carries the branch and visibility.
    const requested = { $in: unique };
    const plan =
      this.identityMap && readOptions.lean !== false && unique.length > 0
        ? this.identityMap.planMany(
            (await this._buildContext('findAll', {
              query: { [field]: requested },
              ...readOptions,
              lean: true,
            })) as Record<string, unknown>,
            field,
            requested,
          )
        : undefined;
    if (plan) {
      const rows = await plan.read(
        unique,
        async (missing) => (await fetchAll(missing)) as unknown as Record<string, unknown>[],
      );
      for (const row of rows.values()) byId.set(String(row[field]), row as TDoc);
    } else {
      for (const d of await fetchAll(unique))
        byId.set(String((d as Record<string, unknown>)[field]), d);
    }
    return preserveOrder ? ids.map((id) => byId.get(String(id))) : byId;
  }

  /**
   * Get single document by query
   */
  async getByQuery(
    query: Record<string, unknown>,
    options: CacheableOptions & { sort?: SortSpec } = {},
  ): Promise<TDoc | null> {
    // Prioritize populateOptions over populate for consistency with getAll
    const populateSpec = options.populateOptions || options.populate;
    const context = await this._buildContext('getByQuery', {
      query,
      ...options,
      populate: populateSpec,
    });

    // Check if cache plugin returned a cached result
    if ((context as Record<string, unknown>)._cacheHit) {
      const cachedResult = (context as Record<string, unknown>)._cachedResult as TDoc | null;
      await this._emitHook('after:getByQuery', { context, result: cachedResult, fromCache: true });
      return cachedResult;
    }

    // Use context.query (which may have been modified by plugins) instead of original query
    const finalQuery = context.query || query;
    // A query on the id or a declared alias alone is an identity read: the unit's map answers it once.
    const plan = this.identityMap?.plan(context as Record<string, unknown>);
    if (plan) {
      const wantsThrow = context.throwOnNotFound === true;
      return this._composeMiddleware('getByQuery', context, async () => {
        try {
          const read = await plan.read(() =>
            this._withResilience(context, () =>
              readActions.getByQuery(this.Model, finalQuery, {
                ...context,
                throwOnNotFound: false,
                queryOptions: this._opts('read', context),
              }),
            ),
          );
          const result = read.value as TDoc | null;
          if (!result && wantsThrow) throw createError(404, 'Document not found');
          await this._emitHook(
            'after:getByQuery',
            read.hit
              ? { context, result, fromCache: true, fromIdentityMap: true }
              : { context, result },
          );
          return result;
        } catch (error) {
          await this._emitErrorHook('error:getByQuery', { context, error });
          throw this._handleError(error as Error);
        }
      });
    }
    return this._runOp('getByQuery', context, () =>
      readActions.getByQuery(this.Model, finalQuery, {
        ...context,
        queryOptions: this._opts('read', context),
      }),
    );
  }

  /**
   * Get single document by arbitrary filter.
   * Unlike getByQuery, this method is designed for Arc/controller use where
   * compound filters (org scope + policy + id) are pre-built.
   *
   * @example
   * const product = await repo.getOne({ slug: 'laptop', organizationId: 'org_1' });
   */
  async getOne(
    query: Record<string, unknown>,
    options: CacheableOptions & { sort?: SortSpec } = {},
  ): Promise<TDoc | null> {
    const populateSpec = options.populateOptions || options.populate;
    const context = await this._buildContext('getOne', {
      query,
      ...options,
      populate: populateSpec,
    });

    return this._composeMiddleware('getOne', context, async () => {
      // Cache-hit path lives INSIDE the middleware composition so wrap-
      // style middleware (timing, audit, custom transformers) sees cached
      // reads exactly the same as DB-backed ones. Mirrors `getById`'s
      // pattern (cache-hit also wrapped) — without this, cached reads
      // were a silent gap in middleware coverage.
      if ((context as Record<string, unknown>)._cacheHit) {
        const cachedResult = (context as Record<string, unknown>)._cachedResult as TDoc | null;
        await this._emitHook('after:getOne', { context, result: cachedResult, fromCache: true });
        return cachedResult;
      }

      const finalQuery = context.query || query;
      try {
        const result = await this._withResilience(context, () =>
          readActions.getByQuery(this.Model, finalQuery, {
            ...context,
            queryOptions: this._opts('read', context),
          }),
        );
        await this._emitHook('after:getOne', { context, result });
        return result;
      } catch (error) {
        await this._emitErrorHook('error:getOne', { context, error });
        throw this._handleError(error as Error);
      }
    });
  }

  /**
   * Fetch ALL documents matching filters without pagination.
   * Use for background jobs, exports, batch processing where you need every doc.
   *
   * @example
   * const all = await repo.findAll({ status: 'active' });
   * const allLean = await repo.findAll({}, { select: 'name email', lean: true });
   */
  async findAll(
    filters: Record<string, unknown> = {},
    options: OperationOptions & { sort?: SortSpec | string; limit?: number } = {},
  ): Promise<TDoc[]> {
    // findAll's first arg is a filter (same shape as update/findOneAndUpdate/getOne).
    // We expose it on the context as `query` so plugins use the single, dominant
    // convention: `context.query` for any op whose primary input is a filter.
    // List-shaped ops with a paginated `{ filters, page, limit, ... }` options
    // bag (getAll, aggregatePaginate, lookupPopulate) keep `context.filters`.
    //
    // `limit` is optional — when omitted, returns all matching docs (the
    // historic behavior). Provide a number to cap the read at the driver
    // level. This is the path callers want when they need a bounded
    // non-paginated find (e.g. removal-strategy candidate fetches inside
    // hot reservation transactions): `getAll({ noPagination: true })`
    // delegates here and would otherwise drop a passed limit, while
    // `getAll({ limit, page })` returns a paginated envelope plus a
    // count round-trip the caller doesn't need.
    const context = await this._buildContext('findAll', { query: filters, ...options });
    const resolvedFilters = (context.query as Record<string, unknown> | undefined) ?? filters;

    return this._runOp('findAll', context, async () => {
      const query = this.Model.find(resolvedFilters);
      const sortSpec = context.sort || options.sort;
      if (sortSpec) query.sort(this._parseSort(sortSpec));
      const selectSpec = context.select || options.select;
      if (selectSpec) query.select(selectSpec);
      if (options.populate || context.populate)
        query.populate(this._parsePopulate(context.populate || options.populate));
      if (context.lean ?? options.lean ?? true) query.lean();
      if (options.session) query.session(options.session as ClientSession);
      applyToQuery(query, this._opts('read', context));
      const limitSpec = (context.limit as number | undefined) ?? options.limit;
      if (typeof limitSpec === 'number' && limitSpec > 0) query.limit(limitSpec);

      return (await query.exec()) as TDoc[];
    });
  }

  /**
   * The keyset cursor `getAll({ sort, filters, mode: 'keyset' })` would mint for `row`, under the
   * same policy scope, so a page resumes AFTER it. For composing keyset walks (repo-core
   * `mergeKeysetPages` via `keysetSource`), where the last CONSUMED row is not a page's last row.
   */
  async keysetCursor(
    row: unknown,
    options: ReadOptions & {
      sort: SortSpec | string;
      filters?: Record<string, unknown>;
      collation?: import('./types/pagination.js').CollationOptions;
    },
  ): Promise<string> {
    if (typeof row !== 'object' || row === null || !('_id' in row)) {
      throw createError(400, 'keysetCursor: the row must be a document carrying _id');
    }
    const { sort, filters = {}, collation, ...rest } = options;
    const context = await this._buildContext('getAll', { filters, sort, ...rest });
    const scoped = (context.filters as Record<string, unknown> | undefined) ?? filters;
    const cfg = this._pagination.config;
    const normalized = validateKeysetSort(this._parseSort(sort), cfg.strictKeysetSortFields);
    return encodeCursor(
      Object.fromEntries(Object.entries(row)),
      getPrimaryField(normalized),
      normalized,
      cfg.cursorVersion,
      cursorScope(this.Model.collection.collectionName, scoped, collation),
      cfg.cursorSecret,
    );
  }

  /**
   * Resumable keyset batches over `_id`: each batch is ONE bounded `find` (no long-lived server
   * cursor, so no cursor timeout and a bound on every batch), memory is one batch, and every
   * batch carries a `checkpoint`. Pass a checkpoint back as `after` to resume: rows written
   * behind it are not revisited, rows ahead of it are reached. A checkpoint is bound to the
   * collection, the post-policy filter (tenant included) and is refused elsewhere.
   */
  async *iterate(
    filter: Record<string, unknown> = {},
    options: ReadOptions & { after?: string; batchSize?: number; select?: SelectSpec } = {},
  ): AsyncIterableIterator<{ docs: TDoc[]; checkpoint: string }> {
    const { after, batchSize = 500, select, ...rest } = options;
    if (!Number.isInteger(batchSize) || batchSize < 1) {
      throw createError(
        400,
        `iterate: batchSize must be a positive integer, got ${String(batchSize)}`,
      );
    }
    const context = await this._buildContext('iterate', { query: filter, ...rest });
    const scoped = (context.query as Record<string, unknown> | undefined) ?? filter;
    const sort = { _id: 1 as const };
    const scope = cursorScope(this.Model.collection.collectionName, scoped, undefined);
    const cfg = this._pagination.config;
    let position = after
      ? resolveCursorFilter(
          after,
          sort,
          cfg.cursorVersion,
          scoped,
          cfg.minCursorVersion,
          sort,
          scope,
          cfg.cursorSecret,
        )
      : scoped;
    const opts = this._opts('read', context);
    for (;;) {
      const query = this.Model.find(position).sort(sort).limit(batchSize).lean();
      if (select) query.select(select);
      if (context.session) query.session(context.session as ClientSession);
      applyToQuery(query, opts);
      const docs = (await this._withResilience(context, () => query.exec())) as unknown as TDoc[];
      if (docs.length === 0) return;
      const last = docs[docs.length - 1] as Record<string, unknown>;
      if (last._id === undefined) {
        throw createError(400, 'iterate: the checkpoint needs _id; do not exclude it with select');
      }
      const checkpoint = encodeCursor(
        last,
        '_id',
        sort,
        cfg.cursorVersion,
        scope,
        cfg.cursorSecret,
      );
      yield { docs, checkpoint };
      if (docs.length < batchSize) return;
      position = resolveCursorFilter(
        checkpoint,
        sort,
        cfg.cursorVersion,
        scoped,
        cfg.minCursorVersion,
        sort,
        scope,
        cfg.cursorSecret,
      );
    }
  }

  /**
   * Streaming reads — async iterator over data, suitable for migrations,
   * backfills, schema audits, and any once-a-quarter "touch every row"
   * job. Goes through the standard `before:cursor` hook pipeline so
   * multi-tenant scope, soft-delete filter, and access-control plugins
   * inject scope BEFORE the underlying mongoose cursor is built.
   *
   * Replaces direct `Model.find().cursor()` usage which bypasses every
   * plugin — that's how cross-tenant data ends up in migrations.
   *
   * Returns an `AsyncIterableIterator<TDoc>` — drive it with `for await`.
   * The mongoose cursor is closed when iteration completes or breaks.
   *
   * @example Backfill a missing field across the whole tenant scope
   * ```ts
   * for await (const doc of repo.cursor({ filter: { migrated: { $ne: true }}}, { batchSize: 1000 })) {
   *   await transformer(doc);
   *   await repo.update(doc._id, { migrated: true });
   * }
   * ```
   *
   * @example Audit unscoped — opt out of multi-tenant for global sweeps
   * ```ts
   * for await (const doc of repo.cursor({}, { batchSize: 500, organizationId: undefined })) {
   *   audit(doc);
   * }
   * ```
   */
  async *cursor(
    filter: Record<string, unknown> = {},
    options: ReadOptions & {
      sort?: SortSpec | string;
      batchSize?: number;
      select?: SelectSpec;
      lean?: boolean;
    } = {},
  ): AsyncIterableIterator<TDoc> {
    const context = await this._buildContext('cursor', { query: filter, ...options });
    const resolvedFilter = (context.query as Record<string, unknown> | undefined) ?? filter;

    // Build the mongoose cursor inside a `_composeMiddleware` so wrap-
    // style middleware sees the op start. We can't run `_runOp` here —
    // its `after:` emit fires once with a single result, but a cursor's
    // result is a stream. Emit `after:cursor` once when the iteration
    // completes (consumer break / drain) and `error:cursor` on rejection.
    // The middleware closure resolves when the cursor is fully closed.
    const query = this.Model.find(resolvedFilter);
    const sortSpec = context.sort || options.sort;
    if (sortSpec) query.sort(this._parseSort(sortSpec));
    if (options.select) query.select(options.select as string | Record<string, 0 | 1>);
    if (options.batchSize) query.batchSize(options.batchSize);
    if (context.lean ?? options.lean ?? true) query.lean();
    if (options.session) query.session(options.session as ClientSession);
    const cursorOpts = this._opts('read', context);
    applyToQuery(query, cursorOpts);
    // `maxTimeMS` bounds the initial find only; later batches (getMore) are not server-bounded.
    // A sweep that needs a bound per batch uses `iterate()`, one bounded find per batch.

    const stream = query.cursor();
    let yieldedCount = 0;
    try {
      for await (const doc of stream) {
        yieldedCount++;
        yield doc as TDoc;
      }
      await this._emitHook('after:cursor', { context, result: { count: yieldedCount } });
    } catch (error) {
      await this._emitErrorHook('error:cursor', { context, error });
      throw this._handleError(error as Error);
    } finally {
      // Mongoose cursors auto-close on drain, but explicit close on early
      // break (caller's `break` inside `for await`) prevents the cursor
      // from sitting open until GC.
      if (typeof (stream as { close?: () => Promise<void> }).close === 'function') {
        await (stream as { close: () => Promise<void> }).close().catch(() => {
          // Cursor close errors are diagnostic-only — don't override the
          // primary error or the drain-success path.
        });
      }
    }
  }

  /**
   * Portable change feed — `StandardRepo.watch()` over Mongo change
   * streams (`Model.watch`). Requires a replica set (or mongos); a
   * standalone mongod rejects change streams at open time — gate on
   * `repo.capabilities.changeStreams` plus your deployment topology.
   *
   * Semantics:
   *   - **Plugin-routed like every other read.** The filter goes through
   *     the standard `before:watch` hook pipeline (`OP_REGISTRY.watch`,
   *     policyKey `'query'`) BEFORE the change-stream pipeline is built —
   *     `multiTenantPlugin` injects the tenant scope (and throws under
   *     `required: true` exactly like other reads), `softDeletePlugin`
   *     injects the deletion-state predicate. A tenant-scoped repo never
   *     streams cross-tenant changes.
   *   - `fullDocument: 'updateLookup'` — update events carry the post-
   *     image document when it still exists at lookup time.
   *   - `filter` (record or Filter IR) is compiled with the standard
   *     filter compiler and applied against `fullDocument.*` paths, so
   *     `watch({ status: 'pending' })` matches the post-image. Delete
   *     events have no `fullDocument` and therefore don't match a
   *     non-empty post-policy filter — use `bypassTenant` / an unscoped
   *     repo without a filter to observe deletes.
   *   - `options.signal` ends the iterator (closes the stream). A
   *     pre-aborted signal rejects at the op boundary like every other op.
   *   - Every yielded event carries `resumeToken` (the change document's
   *     `_id`). Persist the last one you finished processing and pass it
   *     back as `options.resumeAfter` — or `options.startAfter` to also
   *     step past an invalidate event — for at-least-once consumption
   *     across restarts. Setting both is rejected up front (Mongo forbids
   *     the combination; the driver error is far less legible).
   *
   * Context keys for policy plugins (`organizationId`, `bypassTenant`,
   * `includeDeleted`, ...) ride the options bag at runtime — same as every
   * other op. The contract's `WatchOptions` type doesn't declare an index
   * signature, so typed callers widen at the call site (or rely on an
   * ALS `resolveContext` so no per-call tenant key is needed).
   *
   * @example
   * ```ts
   * const ac = new AbortController();
   * for await (const change of repo.watch({ status: 'pending' }, { signal: ac.signal })) {
   *   if (change.operation === 'create') enqueue(change.doc!);
   * }
   * ```
   */
  async *watch(filter?: FilterInput, options: WatchOptions = {}): AsyncIterable<ChangeEvent<TDoc>> {
    if (options.resumeAfter !== undefined && options.startAfter !== undefined) {
      throw createError(
        400,
        'watch() accepts either `resumeAfter` or `startAfter`, not both — they are alternative resume positions for the same stream.',
      );
    }

    // Route through the standard hook pipeline FIRST — policy plugins
    // (multi-tenant, soft-delete, access control) mutate `context.query`,
    // and the required-tenant throw fires here, before any stream opens.
    // `_buildContext` also runs the abort guard (pre-aborted signal
    // rejects) and normalizes Filter IR in the `query` slot.
    const context = await this._buildContext('watch', { query: filter ?? {}, ...options });

    // `Model.watch` takes plain stage records (not mongoose's
    // `PipelineStage` union — change-stream stages like the
    // `operationType` $match aren't representable in it).
    const pipeline: Record<string, unknown>[] = [
      { $match: { operationType: { $in: ['insert', 'update', 'replace', 'delete'] } } },
    ];

    // Compile the POST-POLICY query (caller filter + tenant scope +
    // soft-delete predicate) against fullDocument.* paths.
    const compiled = compileFilterToMongo(context.query ?? {});
    if (Object.keys(compiled).length > 0) {
      pipeline.push({ $match: prefixMatchPaths(compiled, 'fullDocument') });
    }

    // Mongoose's `Model.watch()` returns its ChangeStream wrapper — an
    // EventEmitter (`change` / `error` / `close`), NOT an async iterable.
    // Consume it event-style and bridge into the AsyncIterable contract
    // through a pull queue; this also works against the raw driver
    // ChangeStream (same event surface).
    const stream = this.Model.watch(pipeline, {
      fullDocument: 'updateLookup',
      ...(options.resumeAfter !== undefined
        ? { resumeAfter: options.resumeAfter as Record<string, unknown> }
        : {}),
      ...(options.startAfter !== undefined
        ? { startAfter: options.startAfter as Record<string, unknown> }
        : {}),
    }) as unknown as WatchEventStream;

    /**
     * A change feed has NO backpressure — the server pushes, and this bridge
     * buffers whatever the consumer has not reached yet. Unbounded, a consumer
     * merely slower than the write rate becomes unbounded memory growth whose
     * symptom (an OOM) appears nowhere near its cause.
     *
     * `head` rather than `queue.shift()`: shift is O(n) on a real array, so a
     * backlog made draining quadratic exactly when the process was already
     * struggling. The array is compacted once the read head passes halfway, so
     * the retained slots stay bounded by the live depth rather than by
     * everything ever enqueued.
     */
    /**
     * An unusable bound must not read as "no bound".
     *
     * `maxBuffered > 0` is the guard below, and a negative, a fraction,
     * `Infinity` and `NaN` all slip past it into UNBOUNDED buffering — the
     * failure this option exists to prevent, silently, in a deployment that
     * believed it had configured a ceiling. Same shape as the `countLimit`
     * ceiling, and refused the same way.
     *
     * `0` stays legal because it is the documented, explicit escape hatch;
     * every other non-positive-integer is a mistake.
     */
    const maxBuffered = options.maxBufferedEvents ?? 1024;
    if (maxBuffered !== 0 && !(Number.isInteger(maxBuffered) && maxBuffered > 0)) {
      throw createError(
        400,
        `watch(): maxBufferedEvents must be a positive integer, or 0 to disable the bound ` +
          `— got ${String(maxBuffered)}. A negative, fractional, infinite or NaN value would ` +
          `silently buffer without limit, which is the failure the option exists to prevent.`,
      );
    }
    const queue: MongoChangeDoc[] = [];
    let head = 0;
    let overflowed = false;
    /**
     * Delivered is not processed.
     *
     * `lastDelivered` is set before the `yield`; `lastAcknowledged` only when
     * execution RESUMES after it, which happens when the consumer comes back
     * for the next value — the one observable proof it finished with the
     * previous one.
     *
     * The distinction is the whole difference between at-least-once and
     * silent loss. Resuming after a merely DELIVERED token skips an event the
     * consumer may have been halfway through when the stream ended: it was
     * handed over, never processed, and never seen again. Resuming after the
     * ACKNOWLEDGED one redelivers at most the in-flight event, which an
     * idempotent consumer is already built to absorb.
     *
     * The asymmetry is the point: redelivering costs a duplicate, skipping
     * costs a lost write. For money, inventory and outbox consumers those are
     * not comparable.
     */
    let lastDeliveredToken: unknown;
    let lastAcknowledgedToken: unknown;
    const depth = () => queue.length - head;
    let streamError: Error | null = null;
    let ended = false;
    let notify: (() => void) | null = null;
    const wake = () => {
      const resolve = notify;
      notify = null;
      resolve?.();
    };

    const onChange = (change: MongoChangeDoc) => {
      if (overflowed) return;
      if (maxBuffered > 0 && depth() >= maxBuffered) {
        // FAIL, never drop. A feed quietly missing a delete is a
        // reconciliation mystery months later; an error naming the resume
        // token is a restart.
        overflowed = true;
        streamError = createError(
          503,
          `watch(): consumer fell more than ${maxBuffered} events behind and the buffer is full. ` +
            `Events are never dropped, so the stream ends here — resume with ` +
            `\`startAfter\` from this error's \`resumeToken\`, which is the last event the ` +
            `consumer ACKNOWLEDGED (not the last delivered: resuming past an event still ` +
            `being processed would lose it). Raise \`maxBufferedEvents\` for burst tolerance, ` +
            `or move consumption off the iterator onto a durable queue.`,
        ) as Error;
        /**
         * `resumeToken` is the ACKNOWLEDGED token, never the delivered one:
         * restarting after an event the consumer had not finished would drop
         * it. `deliveredToken` rides along for diagnostics only — a supervisor
         * that resumes from it reintroduces the loss this separation prevents.
         *
         * Both may be `undefined` when overflow arrives before the consumer
         * completed anything; the caller then restarts from whatever position
         * it opened the stream with, not from here.
         */
        const overflowError = streamError as Error & {
          resumeToken?: unknown;
          deliveredToken?: unknown;
        };
        overflowError.resumeToken = lastAcknowledgedToken;
        overflowError.deliveredToken = lastDeliveredToken;
        wake();
        return;
      }
      queue.push(change);
      wake();
    };
    const onError = (error: Error) => {
      streamError = error;
      wake();
    };
    const onClose = () => {
      ended = true;
      wake();
    };
    stream.on('change', onChange);
    stream.on('error', onError);
    stream.on('close', onClose);

    const closeStream = async () => {
      try {
        await stream.close();
      } catch {
        // Close errors are diagnostic-only.
      }
    };

    const signal = options.signal;
    const onAbort = () => {
      ended = true;
      wake();
      void closeStream();
    };

    try {
      if (signal) {
        if (signal.aborted) return;
        signal.addEventListener('abort', onAbort, { once: true });
      }

      while (true) {
        if (signal?.aborted) return;
        const change = head < queue.length ? queue[head++] : undefined;
        // Reclaim the consumed prefix once it is the larger half, so the
        // backing array tracks live depth instead of total throughput.
        if (head > 32 && head * 2 >= queue.length) {
          queue.splice(0, head);
          head = 0;
        }
        if (change) {
          const operation = CHANGE_OPERATION_MAP[change.operationType];
          if (!operation) continue;
          // BEFORE the yield, never after: a generator suspends AT `yield` and
          // resumes only when the consumer asks for the next value. Recording
          // the token afterwards meant that during a backlog — precisely when
          // overflow fires — the last token was always one event stale, and on
          // the very first event it was still undefined.
          lastDeliveredToken = change._id;
          yield {
            operation,
            id: change.documentKey?._id,
            ...(change.fullDocument !== undefined ? { doc: change.fullDocument as TDoc } : {}),
            timestamp: changeEventTimestamp(change),
            ...(change._id !== undefined ? { resumeToken: change._id } : {}),
          };
          // Resumed: the consumer asked for the next value, so it is done
          // with this one. The only acknowledgement an iterator can observe.
          lastAcknowledgedToken = change._id;
          continue;
        }
        if (streamError) {
          // Abort-triggered close can race an in-flight getMore — surface
          // it as a clean end, not an error (contract: "the iterator ends
          // when options.signal aborts").
          if (signal?.aborted) return;
          throw streamError;
        }
        if (ended) return;
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
      stream.removeListener('change', onChange);
      stream.removeListener('error', onError);
      stream.removeListener('close', onClose);
      await closeStream();
    }
  }

  /**
   * Unified pagination - auto-detects offset vs keyset based on params
   *
   * Auto-detection logic:
   * - If params has 'cursor' or 'after' → uses keyset pagination (stream)
   * - If params has 'pagination' or 'page' → uses offset pagination (paginate)
   * - Else → defaults to offset pagination with page=1
   *
   * @example
   * // Offset pagination (page-based)
   * await repo.getAll({ page: 1, limit: 50, filters: { status: 'active' } });
   * await repo.getAll({ pagination: { page: 2, limit: 20 } });
   *
   * // Keyset pagination (cursor-based)
   * await repo.getAll({ cursor: 'eyJ2Ij...', limit: 50 });
   * await repo.getAll({ after: 'eyJ2Ij...', sort: { createdAt: -1 } });
   *
   * // Simple query (defaults to page 1)
   * await repo.getAll({ filters: { status: 'active' } });
   *
   * // Skip cache for fresh data
   * await repo.getAll({ filters: { status: 'active' } }, { skipCache: true });
   */
  /** An explicit `mode` (or `noPagination`) decides the envelope, so the result type follows it. */
  async getAll(
    params: GetAllParams & { mode: 'offset'; noPagination?: false },
    options?: CacheableOptions,
  ): Promise<OffsetPaginationResult<TDoc>>;
  async getAll(
    params: GetAllParams & { mode: 'keyset'; noPagination?: false },
    options?: CacheableOptions,
  ): Promise<KeysetPaginationResult<TDoc>>;
  async getAll(
    params: GetAllParams & { noPagination: true },
    options?: CacheableOptions,
  ): Promise<TDoc[]>;
  async getAll(
    params?: GetAllParams,
    options?: CacheableOptions,
  ): Promise<OffsetPaginationResult<TDoc> | KeysetPaginationResult<TDoc> | TDoc[]>;
  async getAll(
    params: GetAllParams = {},
    options: CacheableOptions = {},
  ): Promise<OffsetPaginationResult<TDoc> | KeysetPaginationResult<TDoc> | TDoc[]> {
    // Normalize nested pagination into top-level page/limit so that
    // before:getAll hooks (including cache) see the actual values.
    const normalizedParams = {
      ...params,
      page: params.page ?? params.pagination?.page,
      limit: params.limit ?? params.pagination?.limit,
    };
    const context = await this._buildContext('getAll', {
      ...normalizedParams,
      ...options,
    });

    // Check if cache plugin returned a cached result. Wrapping the
    // emit + return in `_composeMiddleware` so wrap-style middleware
    // (timing, audit, custom transformers) sees cached reads — without
    // this, the cache-hit branch returned before middleware ever fired,
    // creating a silent gap. The non-cache branches below go through
    // `_runOp`, which calls `_composeMiddleware` internally — so we
    // never double-compose.
    if ((context as Record<string, unknown>)._cacheHit) {
      return this._composeMiddleware('getAll', context, async () => {
        const cachedResult = (context as Record<string, unknown>)._cachedResult as
          | OffsetPaginationResult<TDoc>
          | KeysetPaginationResult<TDoc>;
        await this._emitHook('after:getAll', { context, result: cachedResult, fromCache: true });
        return cachedResult;
      });
    }

    // noPagination: true → delegate to findAll() for raw array.
    // getAll's plugin contract is context.filters; findAll's is context.query
    // (its first arg is a filter, not a paginated bag). Pass the resolved
    // value down as findAll's positional filter — findAll re-runs its own
    // before:findAll hooks and rebuilds context.query from there.
    if (params.noPagination) {
      // Forward the optional `limit` so `getAll({ noPagination: true,
      // limit: N })` is equivalent to `findAll(filter, { limit: N })`.
      // `findAll` ignores `limit` when undefined, preserving the
      // unbounded historic behavior.
      const forwardedLimit =
        (context.limit as number | undefined) ?? params.limit ?? params.pagination?.limit;
      return this.findAll(context.filters ?? toMongoFilter(params.filters), {
        ...options,
        sort: context.sort ?? params.sort,
        ...(typeof forwardedLimit === 'number' ? { limit: forwardedLimit } : {}),
      });
    }

    // Resolve query params, build the search-augmented filter, detect geo,
    // and assemble pagination options. Each concern is a private method so
    // this orchestrator stays readable and each concern is independently
    // testable by subclasses or future extraction.
    const filters = context.filters ?? toMongoFilter(params.filters);
    const search = context.search; // read from context only — plugin clears honored
    const isNearQuery = hasNearOperator(filters);
    const sort = this._resolveSort(context, params, isNearQuery);
    const limit =
      context.limit ??
      params.limit ??
      params.pagination?.limit ??
      this._pagination.config.defaultLimit;
    const page = context.page ?? params.pagination?.page ?? params.page;
    const after = context.after ?? params.cursor ?? params.after;
    // A backward walk is as much a keyset signal as a forward one — without
    // this, `before` alone fell through to the offset path and was ignored.
    const before = context.before ?? params.before;
    const mode = context.mode ?? params.mode;
    const useKeyset = this._detectPaginationMode(
      mode,
      page,
      after ?? before,
      sort,
      context,
      params,
    );

    // Build the query filter with search merged in
    const query = this._buildSearchQuery(filters, search);

    // Assemble common pagination options
    const populateSpec =
      options.populateOptions || params.populateOptions || context.populate || options.populate;
    const paginationOptions = {
      filters: query,
      sort: isNearQuery ? undefined : this._parseSort(sort),
      limit,
      populate: this._parsePopulate(populateSpec),
      select: context.select || options.select,
      lean: context.lean ?? options.lean ?? true,
      session: options.session,
      hint: context.hint ?? params.hint,
      queryOptions: this._opts('read', {
        ...context,
        maxTimeMS: context.maxTimeMS ?? params.maxTimeMS,
        readPreference: context.readPreference ?? options.readPreference ?? params.readPreference,
        session: options.session,
      }),
      // Carried beside the strategy, never derived from it: a `countLimit` that
      // did not reach the engine would silently fall back to the library
      // ceiling, and a page counted to the wrong bound still looks correct.
      countLimit: context.countLimit ?? params.countLimit,
      readPreference: context.readPreference ?? options.readPreference ?? params.readPreference,
      collation: (context.collation ?? params.collation) as
        | import('./types/pagination.js').CollationOptions
        | undefined,
    };

    // Auto-route to lookupPopulate when lookups are present (from QueryParser or manual)
    const lookups = (context.lookups ?? params.lookups) as LookupOptions[] | undefined;
    if (lookups && lookups.length > 0) {
      return this._runOp('getAll', context, async () => {
        const lookupResult = await this.lookupPopulate({
          filters: query,
          lookups,
          sort: paginationOptions.sort as SortSpec | string,
          page: useKeyset ? undefined : page || 1,
          after: useKeyset ? after : undefined,
          limit,
          select: paginationOptions.select,
          session: options.session,
          readPreference: paginationOptions.readPreference,
          collation: paginationOptions.collation,
          countStrategy: context.countStrategy ?? params.countStrategy,
          countLimit: context.countLimit ?? params.countLimit,
        });

        // `lookupPopulate` already returns the standard envelope union
        // (`OffsetPaginationResultCore | KeysetPaginationResultCore`) —
        // same shape `getAll` itself emits. No translation needed; just
        // pass it through as the `getAll` result.
        return lookupResult as OffsetPaginationResult<TDoc> | KeysetPaginationResult<TDoc>;
      });
    }

    return this._runOp('getAll', context, async () => {
      let result: OffsetPaginationResult<TDoc> | KeysetPaginationResult<TDoc>;

      if (useKeyset) {
        // Keyset pagination (cursor-based) — sort is required for cursor keys.
        // $near / $nearSphere doesn't compose with keyset (Mongo applies its
        // own implicit ordering), so the assertion below is safe in practice;
        // callers using $near should not request mode: 'keyset'.
        // A count only when THIS call asks for one: the repository's defaultCountStrategy never
        // applies to a cursor list (docs/pagination.md, "Counts").
        const keysetCount = context.countStrategy ?? params.countStrategy;
        result = await this._pagination.stream({
          ...paginationOptions,
          sort: paginationOptions.sort as SortSpec,
          after,
          before,
          ...(keysetCount ? { countStrategy: keysetCount } : {}),
        });
      } else {
        // Offset pagination (page-based) - default.
        //
        // $near / $nearSphere handling:
        //   MongoDB forbids countDocuments when $near is in the filter — these
        //   are sort operators that consume the query plan slot. We rewrite
        //   the filter to an equivalent bounded `$geoWithin: $centerSphere`
        //   for the count query only (same 2dsphere index, same document
        //   set, count-compatible), and pass it via `countFilters`. The
        //   find query still uses `$near` to get MongoDB's implicit distance
        //   sort. When the $near is unbounded (no $maxDistance), we cannot
        //   produce a bounded rewrite — fall back to countStrategy: 'none'.
        let countFilters: Record<string, unknown> | undefined;
        let forcedCountStrategy: 'none' | undefined;
        if (isNearQuery) {
          const rewritten = rewriteNearForCount(query);
          if (rewritten) {
            countFilters = rewritten;
          } else {
            forcedCountStrategy = 'none';
          }
        }
        result = await this._pagination.paginate({
          ...paginationOptions,
          page: page || 1,
          countFilters,
          countStrategy: context.countStrategy ?? params.countStrategy ?? forcedCountStrategy,
        });
      }

      return result;
    });
  }

  /**
   * Atomic "look up by filter, insert `data` if missing, return the doc."
   *
   * Returns `{ doc, created }` so callers can tell whether *this* call
   * inserted (race-win) or matched an existing row. Implements
   * `StandardRepo.getOrCreate()` from `@classytic/repo-core/repository`
   * — see that interface's JSDoc for the cross-kit contract.
   *
   * Routes through the hook system for policy enforcement (multi-tenant,
   * soft-delete, audit). The hook context carries the resolved query +
   * data; the action layer adds the `created` discriminator from the
   * driver's `lastErrorObject.upserted`.
   */
  async getOrCreate(
    query: Record<string, unknown>,
    createData: Record<string, unknown>,
    options: SessionOptions = {},
  ): Promise<{ doc: TDoc; created: boolean }> {
    const context = await this._buildContext('getOrCreate', {
      query,
      data: createData,
      ...options,
    });
    return this._runOp('getOrCreate', context, () => {
      const finalQuery = context.query || query;
      const finalData = context.data || createData;
      return readActions.getOrCreate(this.Model, finalQuery, finalData, options);
    });
  }

  /**
   * Count documents
   * Routes through hook system for policy enforcement (multi-tenant, soft-delete)
   */
  async count(query: Record<string, unknown> = {}, options: ReadOptions = {}): Promise<number> {
    const context = await this._buildContext('count', {
      query,
      ...options,
    });
    return this._runOp('count', context, () =>
      readActions.count(this.Model, context.query || query, {
        session: options.session,
        queryOptions: this._opts('read', context),
      }),
    );
  }

  /**
   * Check if document exists
   * Routes through hook system for policy enforcement (multi-tenant, soft-delete)
   */
  async exists(
    query: Record<string, unknown>,
    options: ReadOptions = {},
  ): Promise<{ _id: unknown } | null> {
    const context = await this._buildContext('exists', {
      query,
      ...options,
    });
    return this._runOp('exists', context, () =>
      readActions.exists(this.Model, context.query || query, {
        session: options.session,
        queryOptions: this._opts('read', context),
      }),
    );
  }

  /**
   * Update a document by id and return the post-update doc.
   *
   * Compiles to `Model.findOneAndUpdate(filter, { $set: data },
   * { returnDocument: 'after', runValidators: true })` under the hood and
   * routes through the
   * full plugin pipeline — `multiTenantPlugin` injects the tenant scope,
   * `auditTrailPlugin` records the change, `cachePlugin` invalidates,
   * `softDeletePlugin` etc. all compose. Returns `null` on miss (the
   * `MinimalRepo` contract; pass `throwOnNotFound: true` for the legacy
   * throw path).
   *
   * **Anti-pattern to avoid** — calling `Model.findOneAndUpdate()`
   * directly on the raw mongoose model bypasses every plugin:
   *
   * ```ts
   * // ❌ Bypasses multi-tenant scope, audit, cache invalidation:
   * const doc = await CampaignModel.findOneAndUpdate(
   *   { _id: id, organizationId: ctx.orgId },     // hand-rolled tenant filter
   *   { $set: patch, $currentDate: { updatedAt: 1 } },
   *   { returnDocument: 'after', runValidators: true }
   * );
   * return doc ? toEntity(doc) : null;
   *
   * // ✅ Plugin-routed; tenant + audit + cache auto-applied:
   * const doc = await campaignRepo.update(id, patch, repoOptionsFromCtx(ctx));
   * return doc ? toEntity(doc) : null;
   * ```
   *
   * The raw-mongoose path is a recurring source of cross-tenant leaks
   * (tenant filter forgotten on the next refactor), audit gaps (changes
   * invisible to the compliance trail), and stale-cache bugs (cache
   * invalidation skipped). Always route mutations through this method —
   * the `repo.update()` keystroke count beats raw mongoose AND composes
   * with the policy stack.
   *
   * **CAS / status-precondition writes — use `repo.claim()`, not `update()`.**
   * A `findOneAndUpdate` whose filter includes an expected-state check
   * (`{ _id, status: 'pending' }` → `{ $set: { status: 'shipped' } }`)
   * is a compare-and-set, not a plain update. Reach for the `claim()`
   * primitive — it expresses the transition as `{ from, to }`, returns
   * `null` on race-loss (so callers can branch on retry), and routes
   * through the same plugin pipeline:
   *
   * ```ts
   * // ❌ Hand-rolled CAS — bypasses plugins, no typed race-loss signal:
   * const doc = await CampaignModel.findOneAndUpdate(
   *   { _id: id, organizationId: ctx.orgId, status: 'pending' },
   *   { $set: { status: 'sent', sentAt: new Date() } },
   *   { returnDocument: 'after' }
   * );
   * if (!doc) throw new ConcurrentTransitionError(id);
   *
   * // ✅ Plugin-routed CAS with explicit transition + race-loss = null:
   * const doc = await campaignRepo.claim(
   *   id,
   *   { from: 'pending', to: 'sent' },
   *   { sentAt: new Date() },
   *   repoOptionsFromCtx(ctx),
   * );
   * if (!doc) throw new ConcurrentTransitionError(id, 'pending', 'sent');
   * ```
   *
   * Pair `claim()` with `defineStateMachine()` from
   * `@classytic/primitives/state-machine` for the modelling layer
   * (`assertTransition` catches illegal transitions sync, `claim` enforces
   * the race-safe write) — see mongokit's CLAUDE.md "State-machine +
   * claim() pairing" recipe. For pure dedup-on-id without a state
   * transition (idempotency keys, webhook receivers), use `getOrCreate()`
   * — `claim()` with `from === to === id` works too but is heavier.
   *
   * Domain-layer mapping (`doc → entity`) belongs on top of this call,
   * not inside mongokit. The canonical pattern is a 3-line host helper:
   *
   * ```ts
   * async function updateAndMap<TDoc, TEntity>(
   *   repo: Repository<TDoc>,
   *   id: string,
   *   patch: Partial<TDoc>,
   *   ctx: RequestContext,
   *   mapper: (doc: TDoc) => TEntity,
   * ): Promise<TEntity | null> {
   *   const doc = await repo.update(id, patch, repoOptionsFromCtx(ctx));
   *   return doc ? mapper(doc) : null;
   * }
   * ```
   *
   * Mongokit deliberately doesn't ship `updateAndMap` — host mapper
   * signatures vary (`Result<T, E>`, throw-on-miss, audit-stamped
   * mappers that take `ctx`, tx-scoped mappers, …) and absorbing a
   * single shape would lock every consumer into it.
   */
  async update(
    id: string | ObjectId,
    data: Record<string, unknown>,
    options: UpdateOptions = {},
  ): Promise<TDoc | null> {
    const context = await this._buildContext('update', {
      id,
      data,
      ...options,
    });

    return this._composeMiddleware('update', context, async () => {
      try {
        const wantsThrow = context.throwOnNotFound === true || options.throwOnNotFound === true;
        const effectiveIdField = options.idField ?? this.idField;
        if (effectiveIdField === '_id') {
          const idType = getSchemaIdType(this.Model.schema);
          if (!isValidIdForType(id, idType)) {
            if (wantsThrow) throw createError(404, 'Document not found');
            await this._emitHook('after:update', { context, result: null });
            return null;
          }
        }

        let result: TDoc | null;
        if (options.ifVersion !== undefined) {
          /**
           * Optimistic CAS: the version predicate joins the match filter, so
           * the check and the write are ONE round-trip — no read-then-write
           * window. The `$inc` rides the same operation; a versioned write
           * that did not bump the version would let the NEXT writer pass the
           * same CAS and silently clobber this one.
           */
          const vf = this.versionField;
          const payload = (context.data || data) as Record<string, unknown>;
          // Same write-loss guard the claim paths use: a patch mixing operators
          // with flat keys silently drops the flat keys.
          assertNoMixedPatchShape('update(ifVersion)', payload);
          assertCasOwnsVersionField('update(ifVersion)', payload, vf);
          const hasOperators = Object.keys(payload).some((k) => k.startsWith('$'));
          const casUpdate = hasOperators
            ? {
                ...payload,
                $inc: { ...((payload.$inc as Record<string, unknown>) ?? {}), [vf]: 1 },
              }
            : { $set: payload, $inc: { [vf]: 1 } };
          /**
           * `throwOnNotFound` MUST NOT ride into the CAS write. `updateByQuery`
           * throws its own 404 on ANY filter miss when the flag is set — and a CAS
           * miss is usually not "not found", it is "found at another version". The
           * disambiguation below is the contract's authority on which of the two
           * happened; letting the inner 404 fire first made it unreachable, so a
           * caller passing `throwOnNotFound: true` got "Document not found" for a
           * document that exists — a false statement, and one that invites the
           * blind retry the CAS exists to prevent. The genuinely-gone case still
           * honours the flag via the shared `!result && wantsThrow` throw below.
           */
          result = await this._withResilience(context, () =>
            updateActions.updateByQuery(
              this.Model,
              /**
               * Injected scope FIRST, caller authority LAST. `context.query`
               * is hook-supplied (tenant scoping, soft-delete filters) and
               * must only ever NARROW the match — spread last it could
               * REPLACE `_id` (retargeting the write) or `__v` (defeating the
               * CAS that is the entire point of this branch).
               */
              { ...(context.query || {}), [effectiveIdField]: id, [vf]: options.ifVersion },
              casUpdate,
              {
                ...context,
                throwOnNotFound: false,
                queryOptions: this._opts('findAndModify', context),
              },
            ),
          );
          if (!result) {
            /**
             * Disambiguate the miss — the contract's teeth. Filter-matched-
             * nothing is TWO different facts: record gone (stays null, the
             * MinimalRepo miss contract) or record moved past the expected
             * version (MUST throw — null would read as not-found and invite
             * a blind retry that overwrites the concurrent write).
             */
            const current = (await this.Model.findOne({
              // Same rule as the CAS filter above: scope narrows, id is authority.
              ...(context.query || {}),
              [effectiveIdField]: id,
            })
              .session((context.session as ClientSession | undefined) ?? null)
              .lean<Record<string, unknown>>()
              .exec()) as Record<string, unknown> | null;
            if (current) {
              throw new VersionConflictError({
                expectedVersion: options.ifVersion,
                ...(typeof current[vf] === 'number'
                  ? { actualVersion: current[vf] as number }
                  : {}),
                id: String(id),
              });
            }
          }
        } else if (effectiveIdField !== '_id') {
          result = await this._withResilience(context, () =>
            updateActions.updateByQuery(
              this.Model,
              { [effectiveIdField]: id, ...(context.query || {}) },
              context.data || data,
              { ...context, queryOptions: this._opts('findAndModify', context) },
            ),
          );
        } else {
          result = await this._withResilience(context, () =>
            updateActions.update(this.Model, id, context.data || data, {
              ...context,
              queryOptions: this._opts('findAndModify', context),
            }),
          );
        }
        if (!result && wantsThrow) {
          throw createError(404, 'Document not found');
        }
        await this._emitHook('after:update', { context, result });
        return result;
      } catch (error) {
        await this._emitErrorHook('error:update', { context, error });
        throw this._handleError(error as Error);
      }
    });
  }

  /**
   * Atomic findOneAndUpdate (compare-and-set primitive).
   *
   * Single round-trip match-and-mutate for outbox relays, distributed locks,
   * and workflow semaphores. Goes through the full hook pipeline so
   * multi-tenant scope, soft-delete, audit, and cache plugins all apply.
   *
   * Returns the matched document (post-update by default) or `null` when no
   * document matches and `upsert` is false.
   *
   * @example FIFO claim-lease for an outbox worker
   * ```ts
   * const claimed = await outboxRepo.findOneAndUpdate(
   *   { status: 'pending', leaseExpiresAt: { $lt: new Date() } },
   *   { $set: { status: 'processing', leaseExpiresAt: leaseUntil, leasedBy: workerId } },
   *   { sort: { createdAt: 1 }, returnDocument: 'after' },
   * );
   * if (!claimed) return; // queue empty
   * ```
   *
   * @example CAS upsert
   * ```ts
   * const lock = await locksRepo.findOneAndUpdate(
   *   { _id: lockKey, ownerId: { $in: [null, workerId] } },
   *   { $set: { ownerId: workerId, expiresAt: leaseUntil } },
   *   { upsert: true },
   * );
   * ```
   */
  async findOneAndUpdate<TResult = TDoc>(
    filter: Record<string, unknown>,
    update: UpdateInput,
    options: FindOneAndUpdateOptions = {},
  ): Promise<TResult | null> {
    // Route portable Update IR to the Mongo-operator shape before the hook
    // pipeline runs — `before:findOneAndUpdate` listeners (tenant scope,
    // soft delete) inspect `context.data` and expect `$set` / `$inc` /
    // `$unset` / `$setOnInsert` keys, not the IR's `set` / `inc` / etc.
    // Raw Mongo records and aggregation pipelines flow through unchanged.
    const normalizedUpdate = isUpdateSpec(update)
      ? compileUpdateSpecToMongo(update)
      : (update as Record<string, unknown> | Record<string, unknown>[]);

    const context = await this._buildContext('findOneAndUpdate', {
      query: filter,
      data: normalizedUpdate,
      ...options,
    });

    return this._runOp('findOneAndUpdate', context, async () => {
      const finalQuery = (context.query as Record<string, unknown>) || filter;
      const finalUpdate =
        (context.data as Record<string, unknown> | Record<string, unknown>[]) || normalizedUpdate;

      const result = await updateActions.findOneAndUpdate(this.Model, finalQuery, finalUpdate, {
        ...options,
        sort: options.sort,
        returnDocument: options.returnDocument ?? 'after',
        upsert: options.upsert ?? false,
        session: options.session,
        queryOptions: this._opts('findAndModify', context),
      });

      return result as TResult | null;
    });
  }

  /**
   * Atomic compare-and-swap state transition. Implements
   * `StandardRepo.claim()` from `@classytic/repo-core/repository` (0.4+).
   *
   * Builds a `findOneAndUpdate({ _id, [field]: from, ...where }, { $set:
   * { [field]: to, ...patch } })` in a single round-trip — race-free
   * across concurrent callers. Returns the post-update doc on success,
   * `null` when:
   *   - the row exists but its current state isn't `from` (someone
   *     else won the transition), OR
   *   - any predicate in `transition.where` fails (paused guard,
   *     retry-time guard, heartbeat-staleness, sub-document predicate),
   *     OR
   *   - no row matches the id at all.
   *
   * The caller can't distinguish "lost race" from "guard predicate
   * failed" — both mean "don't proceed." That's by design: the only
   * action either way is to back off.
   *
   * **Source-state — `from: T | T[]`.** Pass a literal for a single-
   * source transition (`from: 'pending'`) or an array for the
   * "transition from any of these states" pattern (`from: ['pending',
   * 'approved']`). Compiles to `[stateField]: { $in: [...] }`. Real-
   * world frequency: commission's `voidRecord` / `markClawedBack` /
   * `endAgreement` / `_transition`, media-kit's error path,
   * streamline's `cancelAt` — every state machine with more than one
   * non-terminal source state hits this. Without array support those
   * sites fall back to raw `findOneAndUpdate` and lose plugin routing.
   *
   * **`from` is value-only — no Mongo expressions.** `from` accepts a
   * literal or an array of literals (`$in`-shaped). It does NOT
   * accept `{ $ne: ... }`, `{ $lt: ... }`, `{ $exists: ... }`, or
   * arbitrary expression objects. The CAS contract is "match if the
   * state field equals one of these specific values" — admitting
   * arbitrary predicates would collapse the contract into a generic
   * filter, defeating the point of a state-machine primitive.
   *
   * For non-equality / range / existence predicates on the state
   * field, use `where`:
   *
   * ```ts
   * // ❌ from: { $ne: 'ended' }    — not supported, would silently work-as-filter
   * // ✅ Use `where` for $ne / $lt / $exists / arbitrary mongo predicates:
   * await repo.claim(id, {
   *   from: 'active',                          // exact-match state
   *   to: 'closed',
   *   where: { closedAt: { $exists: false } }, // additional predicates
   * });
   * ```
   *
   * **Dotted-path `field` is supported** — `field: 'scheduling.status'`
   * for nested state fields works. Mongo's filter and `$set` both
   * honor dotted paths, and the from===to optimization handles them
   * correctly (literal comparison on the path string). Use for
   * domain models that nest the state under a sub-document
   * (`lpn.state`, `package.condition.state`, `scheduling.status`).
   *
   * **`from === to` is allowed — idempotent re-claim.** Yard's
   * `reviseDeparture` writes `departed → departed` to update the
   * row's payload while asserting the row hasn't moved on. The CAS
   * still returns `null` on race-loss (row left the source state),
   * so the safety property holds. Use the same semantic as a "touch
   * with state assertion" primitive.
   *
   * When `from === to` (and `from` is a literal, not an array), the
   * implementation **skips the redundant `$set: { [stateField]: to }`
   * write** — the filter has already pinned the state field to that
   * exact value, so writing it again is a no-op disk operation.
   * Workloads doing high-replay dedup (yard's `gate-event.append`,
   * outbox replay storms, idempotent first-write CAS) save one disk
   * write + one journal flush + one replication-log entry per replay.
   * Three observable behaviours follow:
   *
   *   - With a non-empty patch: only the patch fields land in `$set`;
   *     the redundant state-field key is dropped.
   *   - With an empty patch and `upsert: false`: the call lowers to
   *     a plain `findOne` round-trip — pure assertion, zero writes.
   *     Plugin pipeline (before/after `claim` hooks) still fires
   *     correctly — only the internal driver shape changes.
   *   - With an empty patch and `upsert: true`: the update becomes
   *     `{ $setOnInsert: { [stateField]: to } }` — no-op on match,
   *     populates the inserted row's state field on miss. This is
   *     the "pure dedup" insert-or-confirm path.
   *
   * For pure-dedup recipes (no real state column, just an external
   * id used as both filter and `from`/`to`), see CLAUDE.md — yard's
   * `gate-event.append` is the canonical worked example.
   *
   * **`upsert: true` — insert-or-claim.** Set `options.upsert: true`
   * for the upsert-claim pattern: insert when the row doesn't exist,
   * else CAS-transition the existing row. Yard's `gate-event.append`
   * uses this for idempotent event landing. With `upsert` on, claim
   * NEVER returns null on miss — it inserts. Pair with
   * `$setOnInsert` in the operator patch for insert-only fields.
   * The default (`upsert: false`) keeps the canonical "match
   * exactly, else null" semantic.
   *
   * **Patch shape** — accepts BOTH flat (`{ field: value }`) and Mongo
   * operator (`{ $set, $inc, $unset, $setOnInsert, ... }`) forms.
   * Operator form is load-bearing for versioned docs (`$inc: {
   * version: 1 }`) and upsert-claim (`$setOnInsert: { createdBy }`);
   * flat form is the textbook ergonomic case. Mixing flat keys with
   * `$`-keys throws — Mongo would silently drop the flat keys,
   * which would mask data-loss bugs.
   *
   * Multi-tenant scope, soft-delete filter, cache invalidation, and
   * audit hooks all flow through automatically — `claim` is registered
   * in `OP_REGISTRY` (policyKey: 'query', mutates: true), so plugins
   * that iterate the registry pick it up without changes.
   *
   * **Caller responsibility for tenant context.** When
   * `multiTenantPlugin` is mounted, plugin-injected scoping reads the
   * tenant key from the **options bag** — `claim(id, transition, patch,
   * { organizationId: '...' })`. Without it, the plugin throws
   * `'Missing organizationId'` at runtime. Use
   * `repoOptionsFromCtx(ctx)` (or your own context helper) to forward
   * request-scoped tenant fields; do not assume the plugin reads them
   * from a global.
   *
   * @example Textbook transition (flat patch)
   * ```ts
   * const claimed = await runRepo.claim(runId, { from: 'waiting', to: 'running' }, {
   *   lastHeartbeat: new Date(),
   *   workerId: 'worker-12',
   * });
   * if (!claimed) return; // someone else got it (or no match)
   * ```
   *
   * @example Versioned doc — operator patch with `$inc`
   * ```ts
   * const claimed = await orderRepo.claim(
   *   orderId,
   *   { from: 'pending', to: 'shipped' },
   *   {
   *     $set: { shippedAt: new Date() },
   *     $inc: { version: 1 },
   *   },
   * );
   * ```
   *
   * @example Compound-filter claim (paused guard + retry timer)
   * ```ts
   * const claimed = await runRepo.claim(
   *   runId,
   *   {
   *     from: 'waiting',
   *     to: 'running',
   *     where: {
   *       paused: { $ne: true },
   *       'scheduling.retryAfter': { $lte: new Date() },
   *     },
   *   },
   *   { lastHeartbeat: new Date() },
   *   { organizationId: ctx.orgId }, // tenant fwd — see note above
   * );
   * ```
   *
   * Pairs with `defineStateMachine()` from
   * `@classytic/primitives/state-machine`:
   *   - State machine validates "is from→to legal in the model?"
   *   - `claim()` performs the atomic "did we win?"
   */
  async claim(
    id: string | ObjectId,
    transition: {
      field?: string;
      from: unknown | readonly unknown[];
      to: unknown;
      where?: Record<string, unknown>;
    },
    patch: Record<string, unknown> = {},
    options: SessionOptions & {
      idField?: string;
      upsert?: boolean;
      /**
       * The document as the caller just read it in this session. Hooks' `loadTarget()`
       * returns it instead of reading again. Pass only a read taken in the same session.
       */
      target?: Record<string, unknown>;
    } = {},
  ): Promise<TDoc | null> {
    const stateField = transition.field ?? 'status';
    // `this.idField` is constructor-initialised to `'_id'` (line 197), so
    // a third `?? '_id'` fallback would be dead code. Match the resolution
    // shape `getById` / `update` / `delete` use — same name (`effectiveIdField`),
    // same 2-step cascade — so future refactors can grep one pattern.
    const effectiveIdField = options.idField ?? this.idField;
    // Source-state spec — literal or array. Array compiles to `$in`
    // for multi-source transitions (commission's `voidRecord`,
    // media-kit's error path, every "from any non-terminal" pattern).
    // Without this, multi-source CAS sites had to fall back to raw
    // `findOneAndUpdate` and lose plugin routing.
    const fromSpec = Array.isArray(transition.from) ? { $in: transition.from } : transition.from;
    // Build the CAS filter + update upfront so plugins observing
    // before:claim see the same shape they would for findOneAndUpdate.
    // `where` predicates AND-merge alongside the id + state-field
    // match. Order: `where` first, then id/state — so the canonical
    // CAS keys land last and dominate any duplicate keys callers
    // accidentally include in `where` (defensive — overlapping the
    // state field in `where` would be a wiring bug, but spreading id
    // last means a wiring bug can't silently break the CAS).
    const filter: Record<string, unknown> = {
      ...toMongoFilter(transition.where),
      [effectiveIdField]: id,
      [stateField]: fromSpec,
    };
    // A seeded `target` is what the hooks validate, so it must BE this document as it is now:
    // the same id (else throw), and pinned by its version / `updatedAt` so a write since the
    // read makes the claim miss instead of acting on a stale copy.
    const seeded = options.target;
    if (seeded !== undefined) {
      if (String(seeded[effectiveIdField]) !== String(id)) {
        throw new Error(
          `[claim] options.target is ${effectiveIdField}=${String(seeded[effectiveIdField])}, not the claimed ${String(id)}`,
        );
      }
      for (const key of [this.versionField, 'updatedAt']) {
        if (seeded[key] !== undefined && !(key in filter)) filter[key] = seeded[key];
      }
    }
    // Patch normalisation — accept BOTH flat (`{ field: value }`) AND
    // operator (`{ $set: ..., $inc: ..., $unset: ... }`) shapes. Operator
    // shape is the load-bearing case for versioned data: claiming with
    // `$inc: { version: 1 }` was the canonical pattern that forced
    // commission/yard back to raw `findOneAndUpdate`. Fields are
    // homogeneous — mixing `$op` keys with flat keys throws (validation
    // hoisted to `assertNoMixedPatchShape` so error stacks point at the
    // rule directly).
    assertNoMixedPatchShape('claim', patch);
    const patchKeys = Object.keys(patch);
    const operatorPatchKeys = patchKeys.filter((k) => k.startsWith('$'));
    // When `from === to`, the state-field write `$set: { [stateField]:
    // to }` is provably redundant — the filter already pinned the
    // field at this exact value. Under high-replay workloads (yard's
    // gate-event.append, outbox dedup, idempotent first-write CAS),
    // skipping the no-op `$set` saves one disk write per replay. Only
    // safe when `from` is a literal (array form would write whatever
    // matched the `$in`, which may differ from `to`).
    const isArrayFrom = Array.isArray(transition.from);
    const isStateNoop = !isArrayFrom && transition.from === transition.to;

    let update: Record<string, unknown>;
    if (operatorPatchKeys.length === 0) {
      // Flat patch — wrap in $set. Canonical state transition lands
      // LAST so it dominates any caller key collision, EXCEPT when
      // from === to (then the state-field write is dropped entirely).
      const patchKeysCount = patchKeys.length;
      if (isStateNoop) {
        update = patchKeysCount === 0 ? {} : { $set: { ...patch } };
      } else {
        update = { $set: { ...patch, [stateField]: transition.to } };
      }
    } else {
      // Operator patch — pass operators through ($inc, $unset, $push,
      // $addToSet, …); merge the state transition into $set so callers
      // don't have to remember to set the target state alongside their
      // counter bumps. Order: callerSet first, then the canonical
      // transition.to — so a caller's $set can't accidentally write
      // the wrong target state. The state-field write is the load-
      // bearing CAS effect; nothing in `patch` may overwrite it.
      //
      // When from === to: same redundant-write skip as the flat path.
      // If callerSet is empty, drop the $set operator entirely (and
      // drop the whole update if no other operators remain).
      const callerSet = (patch.$set as Record<string, unknown> | undefined) ?? {};
      if (isStateNoop) {
        const callerSetKeys = Object.keys(callerSet);
        if (callerSetKeys.length === 0) {
          // No $set needed — strip it from the spread.
          // biome-ignore lint/correctness/noUnusedVariables: destructured to drop $set
          const { $set, ...rest } = patch;
          void $set;
          update = rest;
        } else {
          update = { ...patch, $set: { ...callerSet } };
        }
      } else {
        update = {
          ...patch,
          $set: { ...callerSet, [stateField]: transition.to },
        };
      }
    }
    // Edge case: optimization left an empty update document. Mongo
    // rejects empty updates ("Empty update document"), so:
    //   - With `upsert: true` — substitute a `$setOnInsert` sentinel.
    //     On match: no-op (sentinel only fires on insert). On miss:
    //     inserts a doc with the canonical state value. This is the
    //     yard `gate-event.append` shape — the optimization eliminates
    //     the per-replay disk write at the heart of that pattern.
    //   - With `upsert: false` — leave the update empty; the run-op
    //     branch below falls back to `findOne` for the pure-assertion
    //     read (no write at all).
    if (Object.keys(update).length === 0 && options.upsert) {
      update = { $setOnInsert: { [stateField]: transition.to } };
    }

    const context = await this._buildContext('claim', {
      id,
      query: filter,
      data: update,
      transition,
      ...options,
    });

    return this._runOp('claim', context, async () => {
      const finalQuery = (context.query as Record<string, unknown>) || filter;
      const finalUpdate = (context.data as Record<string, unknown>) || update;

      // Same id-shape guard `getById` / `update` / `delete` apply: a
      // structurally invalid id (e.g. `'bad-id'` against an ObjectId
      // `_id`) is unambiguously a CAS miss — there's no way that id
      // could exist. Short-circuit before mongoose raises CastError so
      // the contract stays "null on miss" instead of throwing on a
      // shape mismatch. Only the default `_id` path runs the check —
      // custom string-typed `idField` accepts any string.
      //
      // Skip the guard when `upsert: true` — an invalid-shape id is
      // still a valid INSERT target if the schema's idField accepts
      // arbitrary input (e.g. business keys / slugs). Leaving the
      // guard on would force `null` returns even when the caller
      // explicitly opted into upsert semantics.
      if (effectiveIdField === '_id' && !options.upsert) {
        const idType = getSchemaIdType(this.Model.schema);
        if (!isValidIdForType(id, idType)) {
          return null;
        }
      }

      // Pure-assertion fast path. When the optimization above left an
      // empty update document AND upsert is false, there's nothing to
      // write — the call is a state assertion ("is the row in source
      // state? if so, return it"). Substitute a plain `findOne` so we
      // don't pay a write round-trip + journal flush + replication
      // log entry for a no-op. Plugin pipeline still sees the call as
      // a `claim` (before/after hooks fire from `_runOp`); only the
      // internal driver call shape changes.
      if (Object.keys(finalUpdate).length === 0) {
        const found = (await this.Model.findOne(finalQuery, null, {
          session: options.session as ClientSession | undefined,
        })) as TDoc | null;
        return found;
      }

      const result = await updateActions.findOneAndUpdate(this.Model, finalQuery, finalUpdate, {
        returnDocument: 'after',
        // `upsert` defaults to false — that's the canonical CAS
        // semantic ("match exactly, else null"). Callers opt in
        // explicitly via `options.upsert` for the upsert-claim
        // pattern (yard's gate-event.append, idempotent first-write
        // CAS in any insert-or-transition flow). With upsert on,
        // this method NEVER returns null on miss — it inserts.
        upsert: options.upsert ?? false,
        session: options.session as ClientSession | undefined,
        queryOptions: this._opts('findAndModify', context),
      });
      return result as TDoc | null;
    });
  }

  /**
   * State-machine-backed CAS transition with status history — the
   * canonical domain-verb shape, promoted from the identical helper
   * every engine package hand-rolled (projects / manufacturing /
   * assets `claimTransition`).
   *
   * One call does the whole liturgy:
   *
   *   1. **Legality pre-flight** — `machine.assertTransition(id, from,
   *      to)` for every source state (sync, throws the DOMAIN's typed
   *      error via the machine's `errorFactory` — mongokit never
   *      invents its own transition-error vocabulary).
   *   2. **Concurrency CAS** — delegates to {@link claim} (multi-source
   *      `from` arrays compile to `$in`; `where` guards AND-merge;
   *      tenant scope / soft-delete / cache / audit plugins all fire).
   *   3. **History append** — `$push`es `{ status: to, occurredAt, by?,
   *      note? }` onto the history field (default `statusHistory`),
   *      never read-modify-write on the array. Pass `history: false`
   *      for models without a trail.
   *   4. **Race-loss diagnosis** — on CAS miss it re-reads the row and
   *      throws the ACCURATE error: the machine's own error built from
   *      the row's CURRENT state when that state makes the move illegal
   *      (hand-rolled versions threw with the stale pre-read state), a
   *      404-shaped error when the row vanished, or a 409
   *      `TRANSITION_RACE_LOST` when the move is still legal from the
   *      current state (caller may re-read and retry).
   *
   * The `machine` parameter is STRUCTURAL (`{ name, assertTransition }`)
   * — `defineStateMachine()` from `@classytic/primitives/state-machine`
   * satisfies it without mongokit taking a primitives dependency, and
   * anything else with the same shape works too.
   *
   * @example The common verb tail (replaces ~40 lines of base-repo helper)
   * ```ts
   * const updated = await repo.applyTransition(id, WORK_ORDER_MACHINE, {
   *   from: existing.status,
   *   to: 'released',
   *   set: { pendingStock: stamp },
   *   by: ctx.actorId,
   * }, repoOptionsFromCtx(ctx));
   * ```
   *
   * @example Multi-source cancel via the machine's reverse lookup
   * ```ts
   * await repo.applyTransition(id, MACHINE, {
   *   from: MACHINE.validSources('cancelled'),
   *   to: 'cancelled',
   *   note: reason,
   * }, opts);
   * ```
   */
  async applyTransition(
    id: string | ObjectId,
    machine: TransitionMachine,
    args: {
      from: string | readonly string[];
      to: string;
      /** State field (dotted paths supported) — default `'status'`. */
      field?: string;
      /** `$set` payload applied alongside the state write. */
      set?: Record<string, unknown>;
      /** Extra `$push` entries merged beside the history append. */
      push?: Record<string, unknown>;
      /** `$inc` counters applied alongside the state write. */
      inc?: Record<string, number>;
      /** `$unset` paths cleared alongside the state write. */
      unset?: Record<string, unknown>;
      /** Additional CAS guards, AND-merged into the filter. */
      where?: Record<string, unknown>;
      by?: string;
      note?: string;
      /**
       * History field name (default `'statusHistory'`), or `false` to
       * skip the append entirely.
       */
      history?: string | false;
      /** Timestamp for the history entry — default `new Date()`. */
      at?: Date;
      /**
       * When the row entered its current state (the caller's read).
       * Adds `durationInPriorMs: max(0, occurredAt - priorAt)` to the
       * history entry, the same field primitives' `appendStatus` writes,
       * without a pre-read here. Pair it with a `where` (e.g.
       * `{ updatedAt: current.updatedAt }`) or `options.target` so a write
       * between the read and the claim makes the claim miss rather than
       * record a stale duration. Requires history (400 with `history: false`).
       */
      priorAt?: Date;
      /**
       * Extra fields merged into the history entry. May not contain the
       * reserved keys `status`, `occurredAt`, `by`, `note` or
       * `durationInPriorMs` (400). Requires history.
       */
      historyExtra?: Record<string, unknown>;
    },
    options: SessionOptions & {
      idField?: string;
      /** Forwarded to `claim()`: the caller's same-session read, pinned by version / `updatedAt`. */
      target?: Record<string, unknown>;
    } = {},
  ): Promise<TDoc> {
    const entityId = String(id);
    const sources = Array.isArray(args.from)
      ? (args.from as readonly string[])
      : [args.from as string];
    const isMultiSource = Array.isArray(args.from);
    for (const from of sources) {
      // In a MULTI-SOURCE array, a member equal to `to` is an explicit
      // idempotent RE-CLAIM opt-in (`claim()` documents `from === to`
      // as touch-with-state-assertion; tables never contain `X → X`) —
      // asserting it would reject the documented re-entry idiom
      // (revenue's re-match). A SCALAR `from === to` is NOT an opt-in:
      // it is almost always an illegal same-state call (verify an
      // already-verified row) and must hit the table — 3.22.1 wrongly
      // exempted it, silently legalizing X → X everywhere (caught by
      // payee's already-verified rejection test).
      if (isMultiSource && from === args.to) continue;
      machine.assertTransition(entityId, from, args.to);
    }

    const historyField = args.history === false ? null : (args.history ?? 'statusHistory');
    if (historyField === null && (args.priorAt !== undefined || args.historyExtra !== undefined)) {
      throw createError(
        400,
        'applyTransition: priorAt / historyExtra need history (got history: false)',
        {
          code: 'TRANSITION_HISTORY_DISABLED',
        },
      );
    }
    if (
      args.priorAt !== undefined &&
      (!(args.priorAt instanceof Date) || Number.isNaN(args.priorAt.getTime()))
    ) {
      throw createError(400, 'applyTransition: priorAt must be a valid Date', {
        code: 'TRANSITION_INVALID_PRIOR_AT',
      });
    }
    if (
      args.priorAt !== undefined &&
      args.at !== undefined &&
      (!(args.at instanceof Date) || Number.isNaN(args.at.getTime()))
    ) {
      // `durationInPriorMs` is computed from `at`; an invalid one would store NaN.
      throw createError(400, 'applyTransition: at must be a valid Date when priorAt is given', {
        code: 'TRANSITION_INVALID_AT',
      });
    }
    if (
      args.historyExtra !== undefined &&
      (args.historyExtra === null ||
        typeof args.historyExtra !== 'object' ||
        Array.isArray(args.historyExtra))
    ) {
      throw createError(400, 'applyTransition: historyExtra must be a plain object', {
        code: 'TRANSITION_INVALID_HISTORY_EXTRA',
      });
    }
    if (args.historyExtra !== undefined) {
      const reserved = ['status', 'occurredAt', 'by', 'note', 'durationInPriorMs'].filter(
        (k) => k in (args.historyExtra as Record<string, unknown>),
      );
      if (reserved.length > 0) {
        throw createError(
          400,
          `applyTransition: historyExtra may not set reserved key(s) ${reserved.join(', ')}`,
          { code: 'TRANSITION_HISTORY_RESERVED_KEY' },
        );
      }
    }
    const pushSpec: Record<string, unknown> = { ...(args.push ?? {}) };
    if (historyField !== null) {
      const occurredAt = args.at ?? new Date();
      pushSpec[historyField] = {
        ...(args.historyExtra ?? {}),
        status: args.to,
        occurredAt,
        ...(args.by !== undefined ? { by: args.by } : {}),
        ...(args.note !== undefined ? { note: args.note } : {}),
        ...(args.priorAt !== undefined
          ? {
              durationInPriorMs: Math.max(0, occurredAt.getTime() - args.priorAt.getTime()),
            }
          : {}),
      };
    }
    const patch: Record<string, unknown> = {
      ...(args.set !== undefined && Object.keys(args.set).length > 0 ? { $set: args.set } : {}),
      ...(Object.keys(pushSpec).length > 0 ? { $push: pushSpec } : {}),
      ...(args.inc !== undefined && Object.keys(args.inc).length > 0 ? { $inc: args.inc } : {}),
      ...(args.unset !== undefined && Object.keys(args.unset).length > 0
        ? { $unset: args.unset }
        : {}),
    };

    const updated = await this.claim(
      id,
      {
        from: Array.isArray(args.from) ? args.from : (args.from as string),
        to: args.to,
        ...(args.field !== undefined ? { field: args.field } : {}),
        ...(args.where !== undefined ? { where: args.where } : {}),
      },
      patch,
      options,
    );
    if (updated) return updated;

    // CAS miss — diagnose with the row's CURRENT state so the thrown
    // error is accurate, not the caller's stale pre-read.
    const current = await this.getById(id, {
      ...(options as CacheableOptions),
      throwOnNotFound: false,
    });
    if (!current) {
      throw createError(404, `${machine.name} '${entityId}' not found`, {
        code: 'TRANSITION_TARGET_MISSING',
        meta: { entityType: machine.name, entityId, to: args.to },
      });
    }
    const stateField = args.field ?? 'status';
    const currentState = stateField
      .split('.')
      .reduce<unknown>((acc, key) => (acc as Record<string, unknown> | undefined)?.[key], current);
    // Throws the machine's typed error when the current state forbids
    // the move — the common race outcome (row reached a terminal or
    // sibling state first). `current === to` is exempt for the same
    // re-claim reason as the pre-flight: the row is already AT the
    // target, so the miss was a `where`-guard failure — fall through
    // to the retryable 409, never a bogus `to → to` table rejection.
    if (String(currentState) !== args.to) {
      machine.assertTransition(entityId, String(currentState), args.to);
    }
    // Still legal from the current state: a pure race (or a `where`
    // guard miss). 409 so callers may re-read and retry.
    throw createError(
      409,
      `${machine.name} '${entityId}' lost the transition race to '${args.to}' ` +
        `(currently '${String(currentState)}'); re-read and retry`,
      {
        code: 'TRANSITION_RACE_LOST',
        meta: { entityType: machine.name, entityId, from: String(currentState), to: args.to },
      },
    );
  }

  /**
   * Optimistic-concurrency CAS via a version stamp.
   *
   * Sibling to `claim()` — distinct mental model:
   *   - `claim()` is a state machine: "move from status A to status B, atomically"
   *   - `claimVersion()` is optimistic locking: "I expect version N; if it
   *     still is, apply this update and increment the version"
   *
   * Builds `findOneAndUpdate({ _id, [versionField]: from, ...where },
   * { ...update, $inc: { [versionField]: by ?? 1 } })` in one
   * round-trip. Returns the post-update doc on success, `null` when:
   *   - the row doesn't exist, OR
   *   - the row's version isn't `from` (someone else committed first —
   *     standard race-loss signal), OR
   *   - any predicate in `transition.where` fails (state guard, tenant
   *     guard expressed inline, etc.)
   *
   * **`from: undefined` is tolerated.** Lean reads return `version:
   * number | undefined` because the field defaults are absent on
   * fresh-from-mongo POJOs. Passing `from: undefined` matches docs
   * whose version field is *missing entirely* — exactly what you want
   * on a first-write CAS. Callers no longer need `?? 0` at every site.
   *
   * The caller's `update` is freeform — pass either a Mongo operator
   * shape (`{ $set: { status: 'submitted', updatedAt: now } }`) or a
   * field-shape object (auto-wrapped in `$set`). The version `$inc` is
   * MERGED into the update, so callers don't have to remember to bump
   * the counter.
   *
   * **Compound CAS via `where`.** State machines that key on both
   * version AND status (yard's `transition()`, every package whose
   * "ready to commit" gate is more than a version stamp) need to
   * AND-merge additional predicates. Pass them via
   * `transition.where` — same shape and semantics as `claim`'s
   * `where` field. Without this, claimVersion was forced back to raw
   * `findOneAndUpdate` for every state-AND-version site.
   *
   * Multi-tenant scope, soft-delete filter, cache invalidation, and
   * audit hooks all fire — `claimVersion` is in `OP_REGISTRY`
   * (policyKey: 'query', mutates: true) so plugins iterate the registry
   * and pick it up automatically.
   *
   * **Caller responsibility for tenant context.** When
   * `multiTenantPlugin` is mounted, the plugin reads the tenant key
   * from the **options bag** (`{ organizationId: '...' }`). Without it,
   * the plugin throws `'Missing organizationId'` at runtime. Use
   * `repoOptionsFromCtx(ctx)` to forward — same as `claim()` and every
   * other repo op.
   *
   * @example Order submission with version check
   * ```ts
   * const submitted = await orderRepo.claimVersion(
   *   orderId,
   *   { from: order.version },
   *   { $set: { status: 'submitted', submittedAt: new Date() } },
   * );
   * if (!submitted) throw new ConcurrentEditError();
   * ```
   *
   * @example Compound CAS — version + status
   * ```ts
   * const transitioned = await yardRepo.claimVersion(
   *   loadId,
   *   {
   *     from: load.version, // number | undefined OK
   *     where: { status: 'queued' },
   *   },
   *   { $set: { status: 'in-progress', startedAt: new Date() } },
   * );
   * if (!transitioned) throw new ConcurrentEditError();
   * ```
   *
   * @example Custom version field name + step
   * ```ts
   * await runRepo.claimVersion(
   *   runId,
   *   { field: 'rev', from: 12, by: 1 },
   *   { lastHeartbeat: new Date() },  // field-shape auto-wraps in $set
   * );
   * ```
   */
  async claimVersion(
    id: string | ObjectId,
    transition: {
      field?: string;
      from: number | undefined;
      by?: number;
      where?: Record<string, unknown>;
    },
    update: Record<string, unknown>,
    options: SessionOptions & { idField?: string } = {},
  ): Promise<TDoc | null> {
    const versionField = transition.field ?? 'version';
    const versionStep = transition.by ?? 1;
    const effectiveIdField = options.idField ?? this.idField;

    // Normalize update — accept Mongo-operator shape ({ $set: ... }) or
    // field-shape ({ status: 'x' }), then merge in the version $inc.
    // Same shape rule the rest of mongokit's CAS surface enforces
    // (validation hoisted to `assertNoMixedPatchShape` so the error
    // stack points at the rule directly).
    assertNoMixedPatchShape('claimVersion', update);
    const operatorKeys = Object.keys(update).filter((k) => k.startsWith('$'));
    const operatorUpdate: Record<string, unknown> =
      operatorKeys.length > 0 ? { ...update } : { $set: { ...update } };
    // Bump the version stamp. Two paths:
    //   - Normal case (`from` is numeric): merge a `$inc` for the
    //     version field on top of any caller-supplied `$inc`.
    //   - First-write case (`from === undefined`): the doc's version
    //     is null OR missing. `$inc` against null throws in mongo
    //     ("Cannot apply $inc to a value of non-numeric type"), so we
    //     initialize via `$set` instead. The CAS filter already
    //     restricts the match to docs whose version is null/missing,
    //     so this is correctness-preserving.
    const callerInc = (operatorUpdate.$inc as Record<string, number> | undefined) ?? {};
    if (transition.from === undefined) {
      // First-write CAS — version is initialized via `$set`. If the
      // caller's update ALSO writes the version field (in $set OR $inc),
      // the implicit init would silently fight the caller's intent.
      // Throw loudly so the conflict surfaces at the call site instead
      // of producing whichever value lands last.
      const callerSet = (operatorUpdate.$set as Record<string, unknown> | undefined) ?? {};
      if (Object.hasOwn(callerSet, versionField)) {
        throw createError(
          400,
          `[claimVersion] first-write CAS (from: undefined) initializes the version field via $set, ` +
            `but the caller's update also writes $set.${versionField}. The implicit init would silently ` +
            `clobber the caller's value. Either remove ${versionField} from your $set, or pass a numeric ` +
            `\`from\` to use the standard $inc path.`,
        );
      }
      if (Object.hasOwn(callerInc, versionField)) {
        throw createError(
          400,
          `[claimVersion] first-write CAS (from: undefined) initializes the version field via $set, ` +
            `which can't coexist with $inc on the same field in one update. Remove ${versionField} from ` +
            `your $inc, or pass a numeric \`from\` to use the standard $inc path.`,
        );
      }
      // Only retain $inc if caller had OTHER fields in it.
      if (Object.keys(callerInc).length > 0) {
        operatorUpdate.$inc = callerInc;
      } else {
        delete operatorUpdate.$inc;
      }
      operatorUpdate.$set = { ...callerSet, [versionField]: versionStep };
    } else {
      operatorUpdate.$inc = { ...callerInc, [versionField]: versionStep };
    }

    // Compound CAS — `where` AND-merges with the canonical id + version
    // keys. Order: `where` first so the canonical CAS keys land last
    // and dominate any duplicate keys (defensive against wiring bugs).
    // Same merge order as `claim`'s where.
    //
    // `from: undefined` → match docs whose version field is missing OR
    // null (mongo's null-equality covers both). Mongoose strips
    // undefined from filters before sending, so an explicit `null`
    // value is required for the first-write CAS to work.
    const versionMatch = transition.from === undefined ? null : transition.from;
    const filter: Record<string, unknown> = {
      ...toMongoFilter(transition.where),
      [effectiveIdField]: id,
      [versionField]: versionMatch,
    };

    const context = await this._buildContext('claimVersion', {
      id,
      query: filter,
      data: operatorUpdate,
      transition,
      ...options,
    });

    return this._runOp('claimVersion', context, async () => {
      const finalQuery = (context.query as Record<string, unknown>) || filter;
      const finalUpdate = (context.data as Record<string, unknown>) || operatorUpdate;

      // Same id-shape guard as `claim` / `getById` / `update` — invalid
      // shape is unambiguously a CAS miss, not a CastError.
      if (effectiveIdField === '_id') {
        const idType = getSchemaIdType(this.Model.schema);
        if (!isValidIdForType(id, idType)) {
          return null;
        }
      }

      const result = await updateActions.findOneAndUpdate(this.Model, finalQuery, finalUpdate, {
        returnDocument: 'after',
        upsert: false,
        session: options.session as ClientSession | undefined,
        queryOptions: this._opts('findAndModify', context),
      });
      return result as TDoc | null;
    });
  }

  /**
   * Delete a document by ID.
   *
   * By default the behavior is decided by the plugin stack:
   *   - With `softDeletePlugin` wired → soft delete (sets `deletedAt`)
   *   - Without the plugin → physical delete
   *
   * Pass `mode: 'hard'` to force physical deletion regardless of plugins.
   * All policy hooks (multi-tenant scope, audit trails, cache invalidation,
   * cascade) still fire — only the soft-delete interception is skipped. This
   * is the GDPR / admin-cleanup path.
   *
   * @example
   * ```ts
   * // Respects softDeletePlugin — soft if wired
   * await userRepo.delete(userId);
   *
   * // GDPR erasure — physical delete, audit hooks still fire
   * await userRepo.delete(userId, { mode: 'hard', organizationId: 'org_123' });
   * ```
   */
  async delete(
    id: string | ObjectId,
    options: SessionOptions & {
      idField?: string;
      mode?: 'hard' | 'soft' | undefined;
      /** Legacy opt-in: throw a 404 error on miss instead of returning `null`. */
      throwOnNotFound?: boolean;
    } = {},
  ): Promise<DeleteResult | null> {
    const context = await this._buildContext('delete', {
      id,
      ...options,
      ...(options.mode ? { deleteMode: options.mode } : {}),
    });

    return this._composeMiddleware('delete', context, async () => {
      try {
        if (context.softDeleted) {
          const result: DeleteResult = {
            message: 'Soft deleted successfully',
            id: String(id),
            soft: true,
          };
          await this._emitHook('after:delete', { context, result });
          return result;
        }

        const effectiveIdField = options.idField ?? this.idField;

        // MinimalRepo contract: miss → `null`. Short-circuit invalid-shape
        // ids (e.g. 'no-such-id' on an ObjectId _id) before mongoose raises
        // CastError. Callers who want the legacy throw path opt in via
        // `throwOnNotFound: true`.
        const wantsThrow =
          (context as Record<string, unknown>).throwOnNotFound === true ||
          (options as Record<string, unknown>).throwOnNotFound === true;
        if (effectiveIdField === '_id') {
          const idType = getSchemaIdType(this.Model.schema);
          if (!isValidIdForType(id, idType)) {
            if (wantsThrow) throw createError(404, 'Document not found');
            await this._emitHook('after:delete', { context, result: null });
            return null;
          }
        }

        const deleteQuery =
          effectiveIdField !== '_id'
            ? { [effectiveIdField]: id, ...(context.query || {}) }
            : undefined;

        const result = await this._withResilience(context, () =>
          deleteQuery
            ? deleteActions.deleteByQuery(this.Model as unknown as Model<unknown>, deleteQuery, {
                session: options.session,
                queryOptions: this._opts('findAndModify', context),
              })
            : deleteActions.deleteById(this.Model, id, {
                session: options.session,
                query: context.query,
                queryOptions: this._opts('findAndModify', context),
              }),
        );
        if (!result && wantsThrow) {
          throw createError(404, 'Document not found');
        }
        await this._emitHook('after:delete', { context, result });
        return result;
      } catch (error) {
        await this._emitErrorHook('error:delete', { context, error });
        throw this._handleError(error as Error);
      }
    });
  }

  /**
   * Update every document matching the filter.
   *
   * Promoted from `batchOperationsPlugin` to a class primitive in 3.11.0 so
   * the surface matches sqlitekit's always-available `updateMany`. Consumers
   * who forget to wire `batchOperationsPlugin` no longer get a runtime
   * `TypeError: repo.updateMany is not a function` — the method is always
   * here.
   *
   * Accepts three `update` forms via `UpdateInput`:
   *   - Portable `UpdateSpec` from `@classytic/repo-core/update` (compiled to
   *     `$set`/`$unset`/`$inc`/`$setOnInsert` before hooks run).
   *   - Raw Mongo operator record (`{ $set, $inc, ... }`) — passed through.
   *   - Mongo aggregation pipeline (`[...]`) — requires `updatePipeline: true`
   *     to guard against accidental pipeline updates.
   *
   * Refuses empty filters (defense-in-depth against mass-update accidents)
   * both before and after policy hooks inject tenant scope.
   */
  async updateMany(
    filter: Record<string, unknown>,
    update: UpdateInput,
    options: SessionOptions & {
      updatePipeline?: boolean;
      [key: string]: unknown;
    } = {},
  ): Promise<UpdateManyResult> {
    // Normalize portable Update IR → Mongo operator record before the hook
    // pipeline runs, so policy listeners see the compiled shape.
    const normalizedData: Record<string, unknown> | Record<string, unknown>[] = isUpdateSpec(update)
      ? compileUpdateSpecToMongo(update)
      : (update as Record<string, unknown> | Record<string, unknown>[]);

    const context = await this._buildContext('updateMany', {
      query: filter,
      data: normalizedData,
      ...options,
    });

    return this._runOp('updateMany', context, async () => {
      // Use context.query — policy hooks (multi-tenant) may have injected tenant filters
      const finalQuery = (context.query || filter) as Record<string, unknown>;

      if (!finalQuery || Object.keys(finalQuery).length === 0) {
        throw createError(
          400,
          'updateMany requires a non-empty query filter. Pass an explicit filter to prevent accidental mass updates.',
        );
      }

      if (Array.isArray(normalizedData) && options.updatePipeline !== true) {
        throw createError(
          400,
          'Update pipelines (array updates) are disabled by default; pass `{ updatePipeline: true }` to explicitly allow pipeline-style updates.',
        );
      }

      // Use context.data if hooks modified the update payload, otherwise normalized data
      const finalData = (context.data || normalizedData) as
        | Record<string, unknown>
        | Record<string, unknown>[];

      const updateQuery = this.Model.updateMany(finalQuery, finalData, {
        runValidators: true,
        session: options.session as ClientSession | undefined,
        ...(options.updatePipeline !== undefined ? { updatePipeline: options.updatePipeline } : {}),
      });
      applyToQuery(updateQuery, this._opts('write', context));
      const result = await updateQuery.exec();

      return result as UpdateManyResult;
    });
  }

  /**
   * Delete every document matching the filter.
   *
   * Promoted from `batchOperationsPlugin` to a class primitive in 3.11.0 for
   * the same reason as `updateMany` — sqlitekit parity and no silent "method
   * is undefined" footgun when the batch plugin isn't wired.
   *
   * Behavior mirrors `delete()`: defaults to soft delete when
   * `softDeletePlugin` is wired, physical delete otherwise. Pass
   * `{ mode: 'hard' }` to bypass soft-delete — multi-tenant scoping, audit,
   * and cache hooks still fire.
   *
   * Rejects empty filters up front AND after policy hooks, so a policy-plugin
   * bug that zeroes out the query can't be exploited to wipe a collection.
   */
  async deleteMany(
    filter: Record<string, unknown>,
    options: SessionOptions & {
      mode?: 'hard' | 'soft' | undefined;
      [key: string]: unknown;
    } = {},
  ): Promise<DeleteManyResult> {
    // Reject empty filters up front (before policy hooks can run and mask
    // a {} that the caller genuinely passed). Post-policy check below
    // still catches any hook that zeroes out the query.
    if (!filter || Object.keys(filter).length === 0) {
      throw createError(
        400,
        'deleteMany requires a non-empty query filter. Pass an explicit filter to prevent accidental mass deletes.',
      );
    }

    const mode = options.mode;

    const context = await this._buildContext('deleteMany', {
      query: filter,
      ...options,
      ...(mode ? { deleteMode: mode } : {}),
    });

    return this._composeMiddleware('deleteMany', context, async () => {
      try {
        if (context.softDeleted) {
          // The plugin's updateMany ran with the filter narrowed to non-deleted
          // rows, so its `modifiedCount` is the count of rows that transitioned
          // to soft-deleted — what `DeleteManyResult.deletedCount` is supposed
          // to report under the cross-kit contract. Default to 0 only when an
          // older plugin variant didn't stamp the count (forward-compat).
          const softCount = (context.softDeletedCount as number | undefined) ?? 0;
          const result: DeleteManyResult = {
            acknowledged: true,
            deletedCount: softCount,
            soft: true,
          };
          await this._emitHook('after:deleteMany', { context, result });
          return result;
        }

        const finalQuery = (context.query || filter) as Record<string, unknown>;

        if (!finalQuery || Object.keys(finalQuery).length === 0) {
          throw createError(
            400,
            'deleteMany requires a non-empty query filter after policy hooks.',
          );
        }

        const result = await this._withResilience(context, () =>
          (() => {
            const q = this.Model.deleteMany(finalQuery, {
              session: options.session as ClientSession | undefined,
            });
            applyToQuery(q, this._opts('write', context));
            return q.exec();
          })(),
        );

        await this._emitHook('after:deleteMany', { context, result });
        return result as DeleteManyResult;
      } catch (error) {
        await this._emitErrorHook('error:deleteMany', { context, error });
        throw this._handleError(error as Error) as HttpError;
      }
    });
  }

  /**
   * Compliance-grade cleanup primitive — see `StandardRepo.purgeByField`
   * for the cross-kit contract. Mongokit composes the kit-agnostic
   * `runChunkedPurge` orchestrator (loop, signal, progress, result
   * envelope) with `createMongoPurgePort` (driver-specific id selection
   * + strategy writes). See [actions/purge.ts](./actions/purge.ts) for
   * the port implementation.
   */
  async purgeByField(
    field: string,
    value: unknown,
    strategy: TenantPurgeStrategy,
    options: RetentionTenantPurgeOptions = {},
  ): Promise<TenantPurgeResult> {
    const port = createMongoPurgePort<TDoc>(
      this,
      field,
      value,
      options.session as ClientSession | undefined,
      purgePortOptions('purgeByField', strategy, options),
    );
    return runChunkedPurge(strategy, options, port);
  }

  /**
   * Range/filter-scoped purge — see `StandardRepo.purgeByFilter` for the
   * cross-kit contract. The compliance primitive for "purge/anonymize a
   * slice across a RANGE while retaining measures" (redact a PII dimension
   * across a `civilDate` window, hard-delete past a retention cutoff): the
   * base predicate is an arbitrary compiled filter, not `field = value`.
   *
   * Composes the kit-agnostic `runChunkedPurge` orchestrator (loop, signal,
   * progress, result envelope) with `createMongoPurgePortFromFilter` (the
   * filter-bound sibling of `createMongoPurgePort`). Accepts Filter IR or a
   * Mongo-shaped filter record — compiled once via `compileFilterToMongo`,
   * the same dual-dialect rule as `archiveByFilter` and every other verb.
   * See [actions/purge.ts](./actions/purge.ts) for the port.
   */
  async purgeByFilter(
    filter: Record<string, unknown> | Filter,
    strategy: TenantPurgeStrategy,
    options: RetentionTenantPurgeOptions = {},
  ): Promise<TenantPurgeResult> {
    const port = createMongoPurgePortFromFilter<TDoc>(
      this,
      compileFilterToMongo(filter) as Record<string, unknown>,
      options.session as ClientSession | undefined,
      purgePortOptions('purgeByFilter', strategy, options),
    );
    return runChunkedPurge(strategy, options, port);
  }

  /**
   * Chunked cold-storage extraction — see `StandardRepo.archiveByFilter`
   * for the cross-kit contract (write-before-delete, at-least-once,
   * duplicate-tolerant sinks). Mongokit composes the kit-agnostic
   * `runChunkedArchive` orchestrator with `createMongoArchiveRun`
   * (`_id`-ordered lean reads + plugin-routed deleteMany removal). See
   * [actions/archive.ts](./actions/archive.ts) for the port.
   *
   * `retentionPurge` rides every chunk delete with an attestation of the ids the
   * sink acknowledged, so a fence built with `allowArchive` (or `allowPurge`)
   * admits it; validated before any chunk is read. Each row is deleted only if its
   * `updatedAt` (+ `versionField`) still equals the exported value; an edited row stays
   * live for the next run.
   *
   * Accepts Filter IR or a Mongo-shaped filter record — compiled once via
   * `compileFilterToMongo`, same dual-dialect rule as every other verb.
   */
  async archiveByFilter(
    filter: Record<string, unknown> | Filter,
    sink: ArchiveSink<TDoc>,
    options: ArchiveOptions & {
      session?: ClientSession;
      retentionPurge?: RetentionPurgeRequest | undefined;
      /** Rows never change: skip the unchanged-since-export pin (refused without it when the schema has no timestamps). */
      immutable?: boolean | undefined;
    } = {},
  ): Promise<ArchiveResult> {
    const compiled = compileFilterToMongo(filter) as Record<string, unknown>;
    const retentionPurge =
      options.retentionPurge === undefined
        ? undefined
        : assertRetentionPurgeShape(options.retentionPurge, 'archiveByFilter');
    const run = createMongoArchiveRun<TDoc>(
      this,
      compiled,
      sink,
      options.session,
      retentionPurge,
      options.immutable === true,
    );
    return runChunkedArchive(options, run.sink, run.port);
  }

  /**
   * Many keyed upserts in ONE command with an exact per-row outcome (repo-core `bulkUpsert` IR).
   * Sub-ops pass through the `before:bulkUpsert` policy hooks (tenant, soft-delete) like bulkWrite
   * sub-ops. Refused unless a unique index is pinned by the key plus the policy scope. Needs
   * MongoDB 8.0 (client bulkWrite with verbose results).
   */
  async bulkUpsert(
    rows: readonly Record<string, unknown>[],
    options: BulkUpsertOptions,
  ): Promise<BulkUpsertResult> {
    const invalid = bulkUpsertOptionsError(options);
    if (invalid) {
      throw createError(400, `[mongokit] bulkUpsert: ${invalid}`, {
        code: BULK_UPSERT_ERROR_CODES.INVALID_OPTIONS,
      });
    }
    const { key, set, inc = [], setOnInsert = [], ordered = false, ...rest } = options;
    const { planned, refused } = planUpserts(rows, key, { set, inc, setOnInsert });
    const operations = planned.map((p) => ({
      updateOne: { filter: p.filter, update: p.update, upsert: true },
    }));
    const context = await this._buildContext('bulkUpsert', { ...rest, operations });

    // The policy hooks may have narrowed each filter (tenant, live docs): read them back.
    const scoped = (context.operations as typeof operations | undefined) ?? operations;
    const filterFields = Object.keys(
      scoped[0]?.updateOne.filter ?? Object.fromEntries(key.map((k) => [k, 1])),
    );
    if (!keyIsUnique(this.Model, filterFields)) {
      throw createError(
        400,
        `[mongokit] bulkUpsert on '${this.model}': no unique index is pinned by (${filterFields.join(', ')}), so one key could match several rows`,
        { code: BULK_UPSERT_ERROR_CODES.KEY_NOT_UNIQUE, meta: { key, filterFields } },
      );
    }
    // A field the policy scope pins (a tenant) may not be written to a different value: that
    // would move the row out of the caller's scope. Equal values are dropped from the update.
    planned.forEach((p, i) => {
      const filter = scoped[i]?.updateOne.filter ?? p.filter;
      for (const field of Object.keys(filter)) {
        if (key.includes(field)) continue;
        for (const fields of Object.values(p.update)) {
          if (!(field in fields)) continue;
          if (String(fields[field]) !== String(filter[field])) {
            throw createError(
              400,
              `[mongokit] bulkUpsert: '${field}' in row ${p.index} does not match the resolved tenant scope`,
              { code: BULK_UPSERT_ERROR_CODES.INVALID_OPTIONS, meta: { field, index: p.index } },
            );
          }
          delete fields[field];
        }
      }
    });
    return this._runOp('bulkUpsert', context, async () => {
      const writeOpts = this._opts('write', context);
      const sent = await executeUpserts(
        this.Model,
        planned.map((p, i) => ({ ...p, filter: scoped[i]?.updateOne.filter ?? p.filter })),
        {
          ordered,
          session: context.session,
          writeConcern: writeOpts.writeConcern,
          maxTimeMS: writeOpts.maxTimeMS,
        },
      );
      return summarizeBulkUpsert([...refused, ...sent].sort((a, b) => a.index - b.index));
    });
  }

  /**
   * Kit-native aggregation pipeline — takes a MongoDB stage array and
   * returns the raw pipeline output. Use this for `$lookup`, `$unwind`,
   * `$facet`, `$graphLookup`, and any other mongo-specific power
   * features that don't translate to SQL.
   *
   * For backend-portable aggregations (filter + group + measures +
   * sort + limit) use `aggregate(req: AggRequest)` instead — it
   * compiles the repo-core IR to the equivalent pipeline internally
   * and produces the same row shape sqlitekit emits.
   *
   * Routes through the hook system for policy enforcement
   * (multi-tenant, soft-delete).
   *
   * The pipeline parameter also accepts `readonly unknown[]` (3.25.0):
   * real-world stage arrays are assembled from exported fragment builders
   * and spreads whose element type degrades to `unknown` — mongoose's
   * `PipelineStage` union can't be satisfied without an `as` at every
   * such call site. Runtime validation is MongoDB's job either way; the
   * single documented widening lives HERE instead of N host-side casts
   * (spine PACKAGE_RULES §7.1). Literal arrays still get full
   * `PipelineStage` contextual checking via the first union member.
   *
   * @param pipeline - MongoDB aggregation stage array
   * @param options  - Aggregation options including governance controls
   */
  async aggregatePipeline<TResult = unknown>(
    pipeline: PipelineStage[] | readonly unknown[],
    options: AggregateOptions = {},
  ): Promise<TResult[]> {
    const context = await this._buildContext('aggregatePipeline', {
      pipeline,
      ...options,
    });

    // Governance: enforce max pipeline stage count
    const maxStages = options.maxPipelineStages;
    if (maxStages && pipeline.length > maxStages) {
      throw createError(
        400,
        `Aggregation pipeline exceeds maximum allowed stages (${pipeline.length} > ${maxStages})`,
      );
    }

    return this._runOp('aggregatePipeline', context, async () => {
      // Policy scope leads as `$match`; every join is scoped under its own collection's policy.
      const scoped =
        context.query && Object.keys(context.query).length > 0
          ? [{ $match: context.query }, ...pipeline]
          : pipeline;
      const aggregation = this.Model.aggregate(this._scopeJoins(scoped, context));
      if (options.session) aggregation.session(options.session as ClientSession);
      applyToAggregate(aggregation, this._opts('aggregate', context));
      if (options.collation) aggregation.collation(options.collation as MongoCollationOptions);

      return (await aggregation.exec()) as TResult[];
    });
  }

  /**
   * Paginated kit-native aggregation pipeline. Same mongo-specific
   * scope as `aggregatePipeline` — reach for this when you need
   * `$lookup` / `$unwind` / `$facet` alongside pagination.
   *
   * Prefer `aggregatePaginate(req: AggPaginationRequest)` for
   * cross-backend dashboard code; that method compiles the portable
   * IR to an equivalent pipeline.
   *
   * Policy hooks (multi-tenant, soft-delete) inject context.filters
   * which are prepended as a `$match` stage.
   */
  async aggregatePipelinePaginate(
    options: AggregatePaginationOptions = {},
  ): Promise<AggregatePaginationResult<TDoc, MongokitPageExtras>> {
    const context = await this._buildContext('aggregatePipelinePaginate', options);

    // Merge policy-injected filters into pipeline as leading $match
    const pipelineFromContext =
      (context.pipeline as PipelineStage[] | undefined) || options.pipeline || [];
    const finalPipeline = [...pipelineFromContext];
    if (context.filters && Object.keys(context.filters).length > 0) {
      finalPipeline.unshift({ $match: context.filters } as PipelineStage);
    }

    const aggOptions: AggregatePaginationOptions = {
      ...(context as unknown as AggregatePaginationOptions),
      pipeline: this._scopeJoins(finalPipeline, context),
      queryOptions: this._opts('aggregate', context),
    };

    return this._runOp('aggregatePipelinePaginate', context, () =>
      this._pagination.aggregatePaginate(aggOptions),
    );
  }

  /**
   * Portable aggregation. Compiles the repo-core `AggRequest` IR to
   * `[{$match}, {$group}, {$addFields}, {$project}, {$match}, {$sort},
   * {$skip}, {$limit}]` against this repo's collection. Output rows
   * carry one key per `groupBy` column plus one key per measure alias
   * — identical shape to sqlitekit's `aggregate(req)`, so dashboards
   * work unchanged across backends.
   *
   * Without `groupBy`: returns a single-row result with just the
   * measures (scalar aggregation). Pass
   * `{ measures: { total: { op: 'sum', field: 'amount' } } }` for a
   * simple summary.
   *
   * For mongo-specific power features (`$lookup`, `$unwind`, `$facet`,
   * `$graphLookup`, window operators) reach for `aggregatePipeline`
   * — that's the kit-native escape hatch.
   *
   * Routes through the hook system for policy enforcement
   * (multi-tenant, soft-delete) — plugins inject their scope into
   * `context.filter`, which is merged into the pre-aggregate `$match`
   * before compilation.
   */
  async aggregate<TRow extends Record<string, unknown> = Record<string, unknown>>(
    req: AggRequest,
    options: RcQueryOptions & AggregateCallOptions = {},
  ): Promise<AggResult<TRow> & { plan?: unknown }> {
    // Spread `options` into the context so multi-tenant / soft-delete /
    // policy plugins see the same `organizationId` / `bypassTenant` /
    // `user` keys they receive on findAll / getById / count / etc.
    // Without this every-other-read-method-takes-options gap leaves the
    // before:aggregate hook unable to read the tenant id and it throws
    // "Missing 'organizationId' in context" when `multiTenantPlugin({
    // required: true })` is wired. The internal merge layer
    // (`_injectPolicyScopeIntoAgg`) already pulls `context.query` into
    // `req.filter` after plugins write — so once the orgId reaches
    // context, scoping just works.
    const context = await this._buildContext('aggregate', { aggRequest: req, ...options });
    // The unified cache plugin (`@classytic/repo-core/cache`) registered a
    // `before:aggregate` hook in `_buildContext`. On a hit it stamps
    // `_cacheHit` + `_cachedResult` onto the context — short-circuit here
    // so the DB round-trip is skipped. Mirrors the `getById` cache path.
    const cached = options.explain ? undefined : this._cachedValue<AggResult<TRow>>(context);
    if (cached !== undefined) {
      await this._emitHook('after:aggregate', { context, result: cached, fromCache: true });
      return cached;
    }
    return this._runOp('aggregate', context, async () => {
      const finalReq = this._injectPolicyScopeIntoAgg(req, context);
      const run = this._aggRun(finalReq, context);
      const rows = await aggregateIrActions.executeAgg<TRow>(this.Model, finalReq, run);
      if (!options.explain) return { rows };
      // A second command: `explain` returns the plan, not rows (lib/aggregate.js:797).
      const { pipeline } = aggregateIrActions.buildAggPipeline(finalReq, this.Model.schema);
      const plan: unknown = await prepareAgg(this.Model, pipeline, finalReq, run).explain(
        options.explain,
      );
      return { rows, plan };
    });
  }

  /**
   * Counts per distinct value of each facet field: one `aggregate()` per facet, run
   * concurrently, so each read passes the same hooks (tenant, soft-delete), time bounds and join
   * scope as `aggregate`, with `search` merged exactly as `getAll` merges it. Reads `limit + 1`
   * buckets to report truncation. Pinned in `tests/facet-counts.test.ts`.
   */
  async facetCounts(
    req: FacetCountsRequest,
    options: RcQueryOptions & AggregateCallOptions = {},
  ): Promise<FacetCountsResult> {
    if (!Number.isInteger(req.limit) || req.limit < 1) {
      throw createError(400, `facetCounts: limit must be a positive integer (got ${req.limit})`);
    }
    const entries = await Promise.all(
      req.facets.map(async ({ field, filter }) => {
        const base = compileFilterToMongo(filter ?? {}) as Record<string, unknown>;
        const { rows } = await this.aggregate(
          {
            filter: this._buildSearchQuery(base, req.search),
            groupBy: field,
            measures: { count: { op: 'count' } },
            sort: { count: -1, [field]: 1 },
            limit: req.limit + 1,
            ...(req.executionHints ? { executionHints: req.executionHints } : {}),
          },
          options,
        );
        const buckets = rows.slice(0, req.limit).map((row) => ({
          value: row[field] ?? null,
          count: Number(row.count),
        }));
        return [field, { buckets, truncated: rows.length > req.limit }] as const;
      }),
    );
    return Object.fromEntries(entries);
  }

  /**
   * Invalidate every aggregate-cache entry tagged with ANY of the
   * given tags. Delegates to the unified cache plugin's handle
   * (`repo.cache.invalidateByTags`) — wired by `cachePlugin({ adapter })`.
   *
   * Pass no tags to wipe the entire cache namespace (requires the
   * adapter to implement `clear`).
   *
   * Returns the count of distinct entries cleared (`-1` when the call
   * routed through `adapter.clear()` and the adapter doesn't report a
   * count). No-op (returns `0`) when no cache plugin is wired.
   */
  async invalidateAggregateCache(tags?: readonly string[]): Promise<number> {
    // `cache` is a declared optional property now — the probe cast is gone.
    const handle = this.cache;
    if (!handle) return 0;
    if (!tags || tags.length === 0) {
      await handle.clear();
      return -1;
    }
    return handle.invalidateByTags(tags);
  }

  /**
   * Paginated portable aggregation. Two pagination modes, picked by
   * the request shape:
   *
   * - **Offset (default)** — `page` + `limit`. Returns the standard
   *   `{ method: 'offset', data, total, pages, hasNext, hasPrev, ... }`
   *   envelope. `countStrategy: 'none'` skips the second round-trip
   *   that computes `total`; the envelope reports `total: 0`,
   *   `pages: 0`, and derives `hasNext` from a `LIMIT N+1` peek on
   *   the data pipeline.
   * - **Keyset** — `pagination: 'keyset'` (or `after` set). Returns
   *   `{ method: 'keyset', data, hasMore, next, limit }`. `sort` is
   *   required — the cursor encodes the sort-key tuple of the last
   *   row. Each subsequent page passes the previous `next` back as
   *   `after`. Scales to arbitrary group counts because the planner
   *   uses `(sort_keys) > (cursor)` instead of `OFFSET N`.
   */
  async aggregatePaginate<TRow extends Record<string, unknown> = Record<string, unknown>>(
    req: AggPaginationRequest,
    options: RcQueryOptions = {},
  ): Promise<OffsetPaginationResultCore<TRow> | KeysetAggPaginationResult<TRow>> {
    // Same options-bag pass-through as `aggregate()` — see that method's
    // comment for why this is required for tenant-scoped paginated aggs.
    const context = await this._buildContext('aggregatePaginate', { aggRequest: req, ...options });
    const limit = Math.max(1, Math.min(req.limit ?? 20, 1000));
    const session = context.session as ClientSession | undefined;
    const useKeyset = aggregateIrActions.isKeysetMode(req);

    // Unified cache short-circuit — the cache plugin's
    // `before:aggregatePaginate` hook (registered through `_buildContext`)
    // stamps `_cacheHit` on context when the cached envelope is fresh.
    const cachedEnvelope = this._cachedValue<
      OffsetPaginationResultCore<TRow> | KeysetAggPaginationResult<TRow>
    >(context);
    if (cachedEnvelope !== undefined) {
      await this._emitHook('after:aggregatePaginate', {
        context,
        result: cachedEnvelope,
        fromCache: true,
      });
      return cachedEnvelope;
    }

    return this._composeMiddleware('aggregatePaginate', context, async () => {
      try {
        const scopedReq = this._injectPolicyScopeIntoAgg(req, context);
        // Rows are unique per group, so the group keys complete any sort into a total order.
        const finalReq = scopedReq.sort
          ? {
              ...scopedReq,
              sort: withGroupTiebreak(scopedReq.sort, normalizeGroupBy(scopedReq.groupBy)),
            }
          : scopedReq;
        const result = await this._executeAggregatePaginate<TRow>(
          finalReq,
          useKeyset,
          limit,
          this._aggRun(finalReq, context),
        );
        await this._emitHook('after:aggregatePaginate', { context, result });
        return result;
      } catch (error) {
        await this._emitErrorHook('error:aggregatePaginate', { context, error });
        throw this._handleError(error as Error);
      }
    });
  }

  /**
   * Internal: the actual aggregate-paginate execution body. Extracted
   * so `aggregatePaginate` can wrap it in the cache layer without
   * duplicating the keyset / offset branch logic.
   *
   * Receives `finalReq` (already policy-scoped) so the cache key
   * built by the outer wrapper matches the request the executor
   * sees — no cross-tenant cache poisoning.
   */
  private async _executeAggregatePaginate<TRow extends Record<string, unknown>>(
    finalReq: AggPaginationRequest,
    useKeyset: boolean,
    limit: number,
    run: AggRunOptions,
  ): Promise<OffsetPaginationResultCore<TRow> | KeysetAggPaginationResult<TRow>> {
    // ── Keyset path ─────────────────────────────────────────────
    if (useKeyset) {
      if (!finalReq.sort || Object.keys(finalReq.sort).length === 0) {
        throw new Error(
          'mongokit/aggregatePaginate: keyset pagination requires `sort` — the cursor anchors on the sort-key tuple',
        );
      }
      const cursor = finalReq.after
        ? aggregateIrActions.decodeAggCursor(finalReq.after, this._pagination.config.cursorSecret)
        : undefined;
      const keysetMatch = cursor
        ? aggregateIrActions.buildKeysetPredicate(finalReq.sort, cursor)
        : undefined;

      // Build base pipeline minus pagination stages, splice the
      // cursor predicate at the post-projection boundary, then add
      // sort + limit (peek limit+1 for hasMore detection).
      const { pipeline, prePaginationIndex } = aggregateIrActions.buildAggPipeline(
        finalReq,
        this.Model.schema,
      );
      const headStages = pipeline.slice(0, prePaginationIndex);
      const tailStages: PipelineStage[] = [];
      if (keysetMatch) tailStages.push(keysetMatch);
      tailStages.push({ $sort: finalReq.sort } as PipelineStage);
      tailStages.push({ $limit: limit + 1 } as PipelineStage);

      const peeked = await aggregateIrActions.runAgg<TRow>(
        this.Model,
        [...headStages, ...tailStages],
        finalReq,
        run,
      );
      const hasMore = peeked.length > limit;
      const data = hasMore ? peeked.slice(0, limit) : peeked;
      const next =
        hasMore && data.length > 0
          ? aggregateIrActions.encodeAggCursor(
              data[data.length - 1] as Record<string, unknown>,
              finalReq.sort,
              this._pagination.config.cursorSecret,
            )
          : null;

      return { method: 'keyset', data, limit, hasMore, next } as KeysetAggPaginationResult<TRow>;
    }

    // ── Offset path ─────────────────────────────────────────────
    const page = Math.max(1, finalReq.page ?? 1);
    const countStrategy = downgradeCappedCount(
      finalReq.countStrategy ?? this._pagination.config.defaultCountStrategy,
      this.model,
      'aggregatePaginateIr',
    );
    const offset = (page - 1) * limit;
    assertOffsetWithinCap(offset, this._pagination.config.maxOffset);

    if (countStrategy === 'none') {
      // Peek one extra row to detect hasNext without running the count.
      const peek = await aggregateIrActions.executeAgg<TRow>(
        this.Model,
        { ...finalReq, limit: limit + 1, offset },
        run,
      );
      const hasNext = peek.length > limit;
      const data = hasNext ? peek.slice(0, limit) : peek;
      return {
        method: 'offset',
        data,
        page,
        limit,
        total: 0,
        pages: 0,
        hasNext,
        hasPrev: page > 1,
      };
    }

    const [data, total] = await Promise.all([
      aggregateIrActions.executeAgg<TRow>(this.Model, { ...finalReq, limit, offset }, run),
      aggregateIrActions.countAggGroups(this.Model, finalReq, run),
    ]);
    const pages = calculateTotalPages(total, limit);
    return {
      method: 'offset',
      data,
      page,
      limit,
      total,
      pages,
      hasNext: page * limit < total,
      hasPrev: page > 1,
    };
  }

  /**
   * Merge policy-hook-injected filters (multi-tenant scope,
   * soft-delete) into the pre-aggregate `filter` slot of the request.
   * Plugins speak mongo-query shape (`context.query` / `context.filters`);
   * the caller's `req.filter` may be either Filter IR or a mongo query.
   *
   * Each part is compiled through `compileFilterToMongo` BEFORE the
   * `$and` merge — otherwise an IR node like `eq('status', 'paid')`
   * (`{ op, field, value }`) gets nested inside `$and` as a literal,
   * `compileFilterToMongo` of the merged value finds no top-level `op`
   * (so `isFilter` is false), and Mongo receives the IR object as a
   * raw query clause that matches no real document. Symptom: aggregates
   * silently return 0 rows whenever a callerpasses IR + a policy
   * plugin is installed.
   */
  private _injectPolicyScopeIntoAgg<T extends AggRequest>(req: T, context: RepositoryContext): T {
    const scopeCandidates: unknown[] = [];
    for (const candidate of [context.filters, context.query]) {
      if (candidate && typeof candidate === 'object' && Object.keys(candidate).length > 0) {
        scopeCandidates.push(candidate);
      }
    }
    if (scopeCandidates.length === 0) return req;

    const parts: Record<string, unknown>[] = [];
    for (const c of scopeCandidates) {
      const compiled = compileFilterToMongo(c);
      if (Object.keys(compiled).length > 0) parts.push(compiled);
    }
    if (req.filter) {
      const compiled = compileFilterToMongo(req.filter);
      if (Object.keys(compiled).length > 0) parts.push(compiled);
    }
    if (parts.length === 0) return req;

    const merged = parts.length === 1 ? parts[0] : { $and: parts };
    return { ...req, filter: merged };
  }

  /**
   * Get distinct values
   * Routes through hook system for policy enforcement (multi-tenant, soft-delete)
   */
  async distinct<T = unknown>(
    field: string,
    query: Record<string, unknown> = {},
    options: ReadOptions = {},
  ): Promise<T[]> {
    const context = await this._buildContext('distinct', {
      query,
      ...options,
    });
    return this._runOp('distinct', context, () => {
      const finalQuery = context.query || query;
      return aggregateActions.distinct<T>(this.Model, field, finalQuery, {
        session: options.session,
        queryOptions: this._opts('read', context),
      });
    });
  }

  /**
   * Query with custom field lookups ($lookup)
   * Best for: Joins on slugs, SKUs, codes, or other indexed custom fields
   *
   * @example
   * ```typescript
   * // Join employees with departments using slug instead of ObjectId
   * const employees = await employeeRepo.lookupPopulate({
   *   filters: { status: 'active' },
   *   lookups: [
   *     {
   *       from: 'departments',
   *       localField: 'departmentSlug',
   *       foreignField: 'slug',
   *       as: 'department',
   *       single: true
   *     }
   *   ],
   *   sort: '-createdAt',
   *   page: 1,
   *   limit: 50
   * });
   * ```
   */
  async lookupPopulate<TExtra extends Record<string, unknown> = Record<string, unknown>>(
    options: LookupPopulateOptions<TDoc>,
  ): Promise<LookupPopulateResult<TDoc, TExtra>> {
    const context = await this._buildContext('lookupPopulate', options);

    return this._composeMiddleware('lookupPopulate', context, async () => {
      try {
        const MAX_LOOKUPS = 10;
        const lookups = (context.lookups ?? options.lookups) as LookupOptions[];
        if (lookups.length > MAX_LOOKUPS) {
          throw createError(
            400,
            `Too many lookups (${lookups.length}). Maximum is ${MAX_LOOKUPS}.`,
          );
        }

        const filters = context.filters ?? options.filters;
        const sort = context.sort ?? options.sort;
        const limit = context.limit ?? options.limit ?? this._pagination.config.defaultLimit ?? 20;
        const session = (context.session ?? options.session) as ClientSession | undefined;
        const collation = (context.collation ?? options.collation) as
          | import('./types/pagination.js').CollationOptions
          | undefined;
        const after = context.after ?? options.after;
        const pageFromContext = context.page ?? options.page;
        const isKeyset = !!after || (!pageFromContext && !!sort);
        const countStrategy: CountStrategy =
          context.countStrategy ??
          options.countStrategy ??
          this._pagination.config.defaultCountStrategy;

        // ── Build the select projection (shared by both modes) ──
        // Pure pipeline math lives in ./repository/lookup-populate.ts —
        // this method keeps orchestration (context, hooks, the round-trip).
        const selectSpec = context.select ?? options.select;
        const projection = buildLookupProjection(selectSpec, lookups);

        const appendLookupStages = (pipeline: PipelineStage[]) =>
          appendLookupStagesPure(
            pipeline,
            lookups,
            projection,
            isKeyset && sort ? this._parseSort(sort) : undefined,
          );

        // ═══════════════════════════════════════════════════════
        // KEYSET MODE: no $facet, no $skip — O(1) cursor-based
        // ═══════════════════════════════════════════════════════
        if (isKeyset && sort) {
          const parsedSort = this._parseSort(sort);
          const { validateKeysetSort } = await import('./pagination/utils/sort.js');
          const { encodeCursor, resolveCursorSegments } = await import(
            './pagination/utils/cursor.js'
          );
          const { getPrimaryField } = await import('./pagination/utils/sort.js');

          const normalizedSort = validateKeysetSort(
            parsedSort,
            this._pagination.config.strictKeysetSortFields,
          );
          const cursorVersion = this._pagination.config.cursorVersion ?? 1;
          const minCursorVersion = this._pagination.config.minCursorVersion ?? 1;
          const scope = cursorScope(this.Model.collection.collectionName, filters || {}, collation);
          // Ordered segments (one unless the cursor holds null before another sort key, where the
          // server's merge misorders missing against null: `buildKeysetSegments`).
          const segments = after
            ? resolveCursorSegments(
                after,
                normalizedSort,
                cursorVersion,
                { ...(filters || {}) },
                minCursorVersion,
                normalizedSort,
                scope,
                // The third cursor-minting site: signed and scoped like the other two.
                this._pagination.config.cursorSecret,
              )
            : [{ filter: { ...(filters || {}) }, sort: normalizedSort }];

          // Ensure sort fields are in projection so cursor encoding has the values
          if (projection) {
            const isInclusion = Object.values(projection).some((v) => v === 1);
            if (isInclusion) {
              for (const sortField of Object.keys(normalizedSort)) {
                if (!(sortField in projection)) {
                  projection[sortField] = 1;
                }
              }
            }
          }

          // Build pipeline per segment: match → sort → limit → lookup → project
          const data: (TDoc & Record<string, unknown>)[] = [];
          for (const segment of segments) {
            const need = limit + 1 - data.length;
            if (need <= 0) break;
            const matchFilters = segment.filter as Record<string, unknown>;
            const pipeline: PipelineStage[] = [];
            if (Object.keys(matchFilters).length > 0) {
              pipeline.push({ $match: matchFilters });
            }
            pipeline.push({ $sort: segment.sort });
            pipeline.push({ $limit: need });
            appendLookupStages(pipeline);

            const aggregation = this.Model.aggregate(this._scopeJoins(pipeline, context)).session(
              session || null,
            );
            if (collation) aggregation.collation(collation);
            applyToAggregate(aggregation, this._opts('aggregate', context));
            data.push(...((await aggregation) as (TDoc & Record<string, unknown>)[]));
          }

          const hasMore = data.length > limit;
          if (hasMore) data.pop();

          const primaryField = getPrimaryField(normalizedSort);
          const nextCursor =
            hasMore && data.length > 0
              ? encodeCursor(
                  data[data.length - 1],
                  primaryField,
                  normalizedSort,
                  cursorVersion,
                  scope,
                  this._pagination.config.cursorSecret,
                )
              : null;

          // Standard keyset envelope — same shape `getAll({ sort, after })`
          // returns, so callers narrow on `result.method === 'keyset'` and
          // share the same handling whether the rows came from a plain
          // read or a join.
          const result: LookupPopulateResult<TDoc, TExtra> = {
            method: 'keyset',
            data: data as unknown as LookupRow<TDoc, TExtra>[],
            limit,
            hasMore,
            next: nextCursor,
          };
          await this._emitHook('after:lookupPopulate', { context, result });
          return result;
        }

        // ═══════════════════════════════════════════════════════
        // OFFSET MODE: two phases (page + count), never one $facet:
        // a $facet bundles the page into ONE 16 MB document.
        // ═══════════════════════════════════════════════════════
        const page = pageFromContext ?? 1;
        const skip = (page - 1) * limit;
        assertOffsetWithinCap(skip, this._pagination.config.maxOffset);

        const match: PipelineStage[] =
          filters && Object.keys(filters).length > 0 ? [{ $match: filters }] : [];
        const dataPipeline: PipelineStage[] = [...match];
        if (sort) dataPipeline.push({ $sort: withIdTiebreak(this._parseSort(sort)) });
        dataPipeline.push({ $skip: skip }, { $limit: limit + 1 });
        appendLookupStages(dataPipeline);

        const run = async (stages: PipelineStage[]) => {
          const aggregation = this.Model.aggregate(this._scopeJoins(stages, context)).session(
            session || null,
          );
          if (collation) aggregation.collation(collation);
          applyToAggregate(aggregation, this._opts('aggregate', context));
          return aggregation.exec();
        };
        const ceiling =
          context.countLimit ?? options.countLimit ?? this._pagination.config.defaultCountLimit;
        const bounded = countStrategy === 'capped' || countStrategy === 'cached';
        const countOnce = async () => {
          const rows = (await run([
            ...match,
            ...(bounded ? [{ $limit: ceiling }] : []),
            { $count: 'total' },
          ])) as {
            total: number;
          }[];
          return rows[0]?.total ?? 0;
        };
        const runCount = async (): Promise<{
          total: number;
          totalIsEstimate: boolean;
          countedAt: Date | null;
        }> => {
          if (countStrategy === 'none') return { total: 0, totalIsEstimate: true, countedAt: null };
          if (countStrategy === 'cached' && !session) {
            const key = cursorScope(
              this.Model.collection.collectionName,
              [filters ?? {}, ceiling, 'lookupPopulate'],
              collation,
            );
            return {
              ...(await this._pagination._countMemo().get({ key, run: countOnce })),
              totalIsEstimate: true,
            };
          }
          const total = await countOnce();
          return { total, totalIsEstimate: bounded && total >= ceiling, countedAt: new Date() };
        };
        // Sequential inside a transaction — one session, one operation at a time.
        const [rows, counted] = session
          ? [await run(dataPipeline), await runCount()]
          : await Promise.all([run(dataPipeline), runCount()]);
        const data = rows as TDoc[];
        const hasNext = data.length > limit;
        if (hasNext) data.pop();

        const envelope = {
          method: 'offset' as const,
          data: data as unknown as LookupRow<TDoc, TExtra>[],
          page,
          limit,
          total: counted.total,
          pages: countStrategy === 'none' ? 0 : calculateTotalPages(counted.total, limit),
          hasNext,
          hasPrev: page > 1,
          totalIsEstimate: counted.totalIsEstimate,
          countedAt: counted.countedAt,
        };
        const result: LookupPopulateResult<TDoc, TExtra> = envelope;
        await this._emitHook('after:lookupPopulate', { context, result });
        return result;
      } catch (error) {
        await this._emitErrorHook('error:lookupPopulate', { context, error });
        throw this._handleError(error as Error);
      }
    });
  }

  /**
   * Create an aggregation builder for this model
   * Useful for building complex custom aggregations
   *
   * @example
   * ```typescript
   * const pipeline = repo.buildAggregation()
   *   .match({ status: 'active' })
   *   .lookup('departments', 'deptSlug', 'slug', 'department', true)
   *   .group({ _id: '$department', count: { $sum: 1 } })
   *   .sort({ count: -1 })
   *   .build();
   *
   * const results = await repo.Model.aggregate(pipeline);
   * ```
   */
  buildAggregation(): AggregationBuilder {
    return new AggregationBuilder();
  }

  /**
   * Create a lookup builder
   * Useful for building $lookup stages independently
   *
   * @example
   * ```typescript
   * const lookupStages = repo.buildLookup('departments')
   *   .localField('deptSlug')
   *   .foreignField('slug')
   *   .as('department')
   *   .single()
   *   .build();
   *
   * const pipeline = [
   *   { $match: { status: 'active' } },
   *   ...lookupStages
   * ];
   * ```
   */
  buildLookup(from?: string): LookupBuilder {
    return new LookupBuilder(from);
  }

  /**
   * Execute callback within a MongoDB transaction with automatic retry on
   * transient failures.
   *
   * **BREAKING (3.10):** the callback now receives a **tx-bound repository**,
   * not a raw `ClientSession`. This matches repo-core's `StandardRepo.withTransaction`
   * contract that every kit (sqlitekit, pgkit, prismakit) already implements
   * — so cross-kit plugins and apps are portable. Session threading happens
   * transparently: every CRUD call on `txRepo` auto-injects the session into
   * its options bag, including plugin-added methods (`upsert`, `increment`,
   * `updateMany`, `restore`, ...). Nested `txRepo.withTransaction(...)` throws.
   *
   * For raw-session cross-repo workflows — multiple repositories coordinating
   * writes — use the standalone `withTransaction(connection, fn)` export
   * from `@classytic/mongokit`. That helper remains session-based by design.
   *
   * @param callback - Receives a tx-bound `Repository<TDoc>` — call its
   *                   methods directly, no need to pass `{ session }` manually
   * @param options.allowFallback - Run without transaction on standalone MongoDB (default: false)
   * @param options.onFallback - Called when falling back to non-transactional execution
   * @param options.transactionOptions - MongoDB driver transaction options (readConcern, writeConcern, etc.)
   *
   * @example
   * ```typescript
   * const order = await repo.withTransaction(async (txRepo) => {
   *   const created = await txRepo.create({ total: 100 });
   *   await txRepo.update(created._id, { confirmed: true });
   *   return created;
   * });
   *
   * // With fallback for standalone/dev environments
   * await repo.withTransaction(
   *   async (txRepo) => {
   *     await txRepo.create(doc);
   *   },
   *   {
   *     allowFallback: true,
   *     onFallback: (err) => logger.warn('Running without transaction', err),
   *   },
   * );
   *
   * // Cross-repo with explicit session:
   * import { withTransaction } from '@classytic/mongokit';
   * await withTransaction(mongoose.connection, async (session) => {
   *   const order = await orderRepo.create(data, { session });
   *   await inventoryRepo.decrement(..., { session });
   * });
   * ```
   */
  async withTransaction<T>(
    callback: (txRepo: this, uow?: { session?: ClientSession }) => Promise<T>,
    options: WithTransactionOptions = {},
  ): Promise<T> {
    return withTransactionHelper(
      this.Model.db as unknown as { startSession(): Promise<ClientSession> },
      async (session) => {
        const txRepo = createTxBoundRepo(this, session) as this;
        // TransactionHandle (repo-core 0.23): the raw session is the join
        // point for work OUTSIDE the repository — outbox rows, canonically.
        return callback(txRepo, { session });
      },
      options,
    );
  }

  /**
   * Execute custom query with event emission
   */
  async _executeQuery<T>(buildQuery: (Model: Model<TDoc>) => Promise<T>): Promise<T> {
    const operation = buildQuery.name || 'custom';
    const context = await this._buildContext(operation, {});
    return this._runOp(operation, context, () => buildQuery(this.Model));
  }

  /**
   * Build operation context and run before-hooks (sorted by priority).
   *
   * Narrows `RepositoryBase._buildContext`'s return type to mongokit's
   * richer `RepositoryContext` (which carries `softDeleted`, `_cacheHit`,
   * populate / readPreference / session, etc.). Runtime is inherited from
   * the base class — this override is purely a type-narrowing shim.
   *
   * Hook execution order is deterministic:
   * 1. POLICY (100) — tenant isolation, soft-delete filtering, validation
   * 2. CACHE  (200) — cache lookup (after policy filters are injected)
   * 3. OBSERVABILITY (300) — audit logging, metrics
   * 4. DEFAULT (500) — user-registered hooks
   */
  override async _buildContext(
    operation: string,
    options: Record<string, unknown> | object,
  ): Promise<RepositoryContext> {
    // Abort guard at the op boundary (repo-core 0.6.0 `QueryOptions.signal`
    // contract): a pre-aborted request is rejected BEFORE before-hooks run
    // and before any driver round-trip. Every operation — class methods AND
    // plugin-contributed ones (restore, getDeleted, lease, ...) — funnels
    // through this override, so the check covers the whole surface once.
    throwIfAborted((options as { signal?: AbortSignal }).signal);
    refuseIfVersion(operation, options);

    // Coerce repo-core Filter IR nodes into MongoDB query objects at the
    // boundary. App code that imports `eq`, `and`, `in_` etc. from
    // `@classytic/repo-core/filter` and passes them as `query` / `filters` /
    // `having` lands them here as objects with a discriminating `op` field;
    // `compileFilterToMongo` recognizes the IR shape and translates,
    // otherwise it passes the input through (already-Mongo queries are
    // unchanged). Doing this once in `_buildContext` covers every CRUD
    // method without per-method coercion drift.
    const normalized = this._normalizeFilterSlots(options as Record<string, unknown>);
    const base = (await super._buildContext(operation, {
      ...normalized,
      // Resolved before the hooks, so the identity map and cache plugins key on the same answer.
      ...(LEAN_DEFAULT_OPS.has(operation) && normalized.lean === undefined
        ? { lean: this._leanDefault }
        : {}),
      ...this._sharedReadSeams(operation, normalized),
    })) as RepositoryContext;
    // Shard-key guard runs AFTER the before-hooks so it sees the POST-POLICY
    // filter — a tenant scope injected by `multiTenantPlugin` satisfies it,
    // and only the calls that dropped the scope (`bypassTenant`, unscoped
    // repos) are flagged. Never inside `_runOp`: several verbs (`getOne`,
    // `getAll`, `update`, …) use inline envelopes instead.
    this._guardDistribution(operation, base);
    return base;
  }

  /**
   * `memo` and (for an id-addressed op) `loadTarget` — attached before the before-hooks
   * run so every hook of one operation shares one read. A caller that has just read the
   * document in the same session passes it as `target`, and nothing is read at all.
   */
  private _sharedReadSeams(
    operation: string,
    options: Record<string, unknown>,
  ): Pick<RepositoryContext, 'memo' | 'loadTarget'> {
    const store = new Map<string, Promise<unknown>>();
    const memo = <T>(key: string, load: () => Promise<T>): Promise<T> => {
      let pending = store.get(key) as Promise<T> | undefined;
      if (!pending) {
        pending = Promise.resolve().then(load);
        store.set(key, pending);
        pending.catch(() => store.delete(key));
      }
      return pending;
    };
    const id = options.id as string | ObjectId | undefined;
    const hasId = (OP_REGISTRY as Record<string, { hasIdContext?: boolean } | undefined>)[operation]
      ?.hasIdContext;
    if (!hasId || id === undefined) return { memo };
    const seeded = options.target as Record<string, unknown> | undefined;
    const idField = (options.idField as string | undefined) ?? this.idField;
    const session = options.session as ClientSession | undefined;
    // The policy scope (tenant, …) the plugins added to the op's query — never the caller's own
    // predicates, so a claim's state filter does not hide the document from its hooks.
    const supplied = (options.query ?? {}) as Record<string, unknown>;
    const Model = this.Model;
    // A METHOD: `this` is the live hook context, whose `query` the policy plugins have scoped.
    function loadTarget(
      this: RepositoryContext | undefined,
    ): Promise<Record<string, unknown> | null> {
      if (!this || typeof this !== 'object') {
        throw new Error(
          'context.loadTarget() must be called as a method (ctx.loadTarget()) — it reads the operation tenant scope',
        );
      }
      const query = (this.query ?? {}) as Record<string, unknown>;
      const policyScope = Object.fromEntries(
        Object.entries(query).filter(([k]) => !(k in supplied)),
      );
      return memo('mongokit:target', async () =>
        seeded !== undefined
          ? seeded
          : ((await Model.findOne({ ...policyScope, [idField]: id }, null, {
              session,
            }).lean()) as Record<string, unknown> | null),
      );
    }
    return { memo, loadTarget };
  }

  /**
   * Feed the resolved filter of a guarded verb to the distribution guard.
   * The slot follows `OP_REGISTRY[op].policyKey` (`query` vs `filters`);
   * the portable aggregate verbs ALSO carry the caller's filter on
   * `aggRequest.filter` (merged into the pipeline later by
   * `_injectPolicyScopeIntoAgg`), and the kit-native pipeline verbs may
   * carry it as leading `$match` stages — both are folded in so a key the
   * caller did supply is never reported missing.
   */
  private _guardDistribution(operation: string, context: RepositoryContext): void {
    if (!this._checkDistribution) return;
    const guarded =
      DISTRIBUTION_GUARDED_OPERATIONS.has(operation) ||
      (this._guardIdAddressed && ID_ADDRESSED_OPERATIONS.has(operation));
    if (!guarded) return;

    const policyKey = (OP_REGISTRY as Record<string, { policyKey: string } | undefined>)[operation]
      ?.policyKey;
    const parts: Record<string, unknown>[] = [];
    const push = (candidate: unknown) => {
      if (!candidate || typeof candidate !== 'object') return;
      const compiled = compileFilterToMongo(candidate as Record<string, unknown>);
      if (Object.keys(compiled).length > 0) parts.push(compiled);
    };

    push(policyKey === 'filters' ? context.filters : context.query);
    push((context.aggRequest as AggRequest | undefined)?.filter);
    const pipeline = context.pipeline as Array<Record<string, unknown>> | undefined;
    if (Array.isArray(pipeline)) {
      for (const stage of pipeline) {
        if (!stage || typeof stage !== 'object') break;
        // `$geoNear` must be the FIRST stage and carries its own predicate in
        // `query` — the one place a filter hides outside `$match`. It is also
        // the supported way to run a proximity search on a sharded collection
        // (`$near` is rejected there outright), so missing it would warn on
        // precisely the geo query that got the routing right.
        if ('$geoNear' in stage) {
          push((stage.$geoNear as { query?: unknown } | undefined)?.query);
          continue;
        }
        // Only LEADING `$match` stages prune shards; one after a `$group` or
        // `$lookup` filters already-gathered rows and says nothing about
        // routing. Stopping here can only over-report, never under-report.
        if (!('$match' in stage)) break;
        push(stage.$match);
      }
    }

    this._checkDistribution(
      operation,
      parts.length === 0 ? undefined : parts.length === 1 ? parts[0] : { $and: parts },
    );
  }

  /**
   * Walk the well-known filter-carrying keys (`query`, `filters`,
   * `having`) and route any Filter IR through `compileFilterToMongo`.
   * Plain Mongo queries pass through untouched — `isFilter` is the
   * discriminator. Returns a shallow clone; never mutates input.
   */
  private _normalizeFilterSlots(options: Record<string, unknown>): Record<string, unknown> {
    let cloned: Record<string, unknown> | null = null;
    for (const key of ['query', 'filters', 'having'] as const) {
      const value = options[key];
      if (value === undefined || value === null) continue;
      if (!isFilter(value)) continue;
      cloned ??= { ...options };
      cloned[key] = compileFilterToMongo(value);
    }
    return cloned ?? options;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // getAll helpers — single-responsibility methods extracted from the
  // 280-line getAll orchestrator. Each is independently understandable and
  // overridable by subclasses.
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Resolve the effective sort for getAll. Handles $near conflict detection
   * (warns + drops explicit sort when $near is in filters).
   */
  private _resolveSort(
    context: RepositoryContext,
    params: Record<string, unknown>,
    isNearQuery: boolean,
  ): SortSpec | string | undefined {
    const explicitSort = (context.sort ?? params.sort) as SortSpec | string | undefined;
    if (isNearQuery) {
      if (explicitSort !== undefined) {
        warnOnce(
          `near-sort-dropped:${this.model}:${JSON.stringify(explicitSort)}`,
          `[mongokit] Repository "${this.model}" dropping explicit sort (${JSON.stringify(
            explicitSort,
          )}) because the filter contains $near / $nearSphere. MongoDB forbids explicit sort with $near. Use [withinRadius] instead of [near] if you need a custom sort.`,
        );
      }
      return undefined;
    }
    return explicitSort ?? '-createdAt';
  }

  /**
   * Detect whether to use keyset (cursor) or offset (page) pagination.
   * Precedence: explicit `mode` → `page` (offset) → `after` (keyset) →
   * `PaginationConfig.defaultMode` → the sort heuristic (a non-default
   * sort with no page means the caller wants a cursor).
   */
  private _detectPaginationMode(
    mode: 'offset' | 'keyset' | undefined,
    page: number | undefined,
    after: string | undefined,
    sort: SortSpec | string | undefined,
    context: RepositoryContext,
    params: Record<string, unknown>,
  ): boolean {
    if (mode) return mode === 'keyset';
    if (page) return false;
    if (after) return true;
    const defaultMode = this._pagination.config.defaultMode;
    if (defaultMode) return defaultMode === 'keyset';
    return sort !== '-createdAt' && !!(context.sort ?? params.sort);
  }

  /**
   * `searchMode: 'prefix'` preconditions + its write plugin. Throws when the keys could never
   * be written (no `searchFields`, or a strict schema that would strip the keys field); warns
   * when no index includes the keys field (every search would then scan).
   */
  private _prefixSearchPlugins(plugins: PluginType[]): PluginType[] {
    const field = this.searchKeysField;
    if (!this.searchFields || this.searchFields.length === 0) {
      throw new TypeError(
        `[mongokit] Repository "${this.model}" configured with searchMode: 'prefix' but no searchFields: ` +
          'name the source fields whose words the search keys are built from.',
      );
    }
    const schema = this.Model.schema;
    if (schema.get('strict') !== false && !schema.path(field)) {
      throw new TypeError(
        `[mongokit] Repository "${this.model}" (searchMode: 'prefix'): the schema has no '${field}' path, ` +
          `so a strict schema would silently strip the search keys. Add it: schema.add({ '${field}': searchKeysPath() }).`,
      );
    }
    // Any index carrying the keys: `{ keys: 1 }`, or tenant-first `{ organizationId: 1, keys: 1 }`.
    const indexed = schema
      .indexes()
      .some((idx: unknown[]) => field in ((idx[0] as Record<string, unknown>) ?? {}));
    if (!indexed) {
      warn(
        `[mongokit] Repository "${this.model}" (searchMode: 'prefix'): no index includes '${field}', so every ` +
          `search scans the collection. Declare one: schema.index(searchKeysIndex('${field}').fields).`,
      );
    }
    const installed = plugins.some((p) => (p as { name?: string })?.name === 'search-keys');
    return installed ? [] : [searchKeysPlugin({ fields: this.searchFields, keysField: field })];
  }

  /**
   * Build the MongoDB query filter with search merged in. Handles text
   * search ($text), regex search ($or of $regex), and the search-resolver
   * plugin contract (search already cleared by a before:getAll hook).
   */
  private _buildSearchQuery(
    filters: Record<string, unknown>,
    search: string | undefined,
  ): Record<string, unknown> {
    const query: Record<string, unknown> = { ...filters };
    if (!search) return query;

    // Prefix mode: anchored regex over the multikey keys field (index range per word, AND
    // across words). A query with no letters/digits searches nothing, i.e. lists as unfiltered.
    if (this.searchMode === 'prefix') {
      const cond = prefixSearchFilter(String(search), { keysField: this.searchKeysField });
      if (!cond) return query;
      const arms = Array.isArray(cond.$and) ? (cond.$and as Record<string, unknown>[]) : [cond];
      if (arms.length === 1 && !(this.searchKeysField in query)) return { ...query, ...cond };
      const existingAnd = Array.isArray(query.$and)
        ? (query.$and as Record<string, unknown>[])
        : [];
      const { $and: _existing, ...rest } = query;
      return { ...rest, $and: [...existingAnd, ...arms] };
    }

    if (this._hasTextIndex === null) {
      this._hasTextIndex = this.Model.schema
        .indexes()
        .some(
          (idx: unknown[]) =>
            idx[0] && Object.values(idx[0] as Record<string, unknown>).includes('text'),
        );
    }

    let effectiveMode: 'text' | 'regex' = this.searchMode === 'regex' ? 'regex' : 'text';
    if (this.searchMode === 'auto') {
      effectiveMode = this._hasTextIndex ? 'text' : 'regex';
    }

    if (effectiveMode === 'regex') {
      if (!this.searchFields || this.searchFields.length === 0) {
        throw createError(
          400,
          `Repository "${this.model}" configured with searchMode: '${this.searchMode}' but no searchFields provided.`,
        );
      }
      const escaped = String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const orConds = this.searchFields.map((field) => ({
        [field]: { $regex: escaped, $options: 'i' },
      }));
      if (Array.isArray(query.$or)) {
        const existingOr = query.$or as Record<string, unknown>[];
        delete query.$or;
        const existingAnd = Array.isArray(query.$and)
          ? (query.$and as Record<string, unknown>[])
          : [];
        query.$and = [...existingAnd, { $or: existingOr }, { $or: orConds }];
      } else {
        query.$or = orConds;
      }
    } else if (this._hasTextIndex) {
      query.$text = { $search: search };
    } else {
      const modelName = String(this.model);
      throw createError(
        400,
        `No text index found for ${modelName}. Cannot perform text search. ` +
          `Configure ${modelName}'s Repository with { searchMode: 'regex', searchFields: [...] } ` +
          `to enable index-free search, or create a text index on the collection for searchMode: 'text'. ` +
          `See https://github.com/classytic/mongokit/blob/main/docs/README.md#queryparser-url--filter`,
        {
          code: 'SEARCH_NOT_CONFIGURED',
          meta: {
            model: modelName,
            configuredMode: this.searchMode,
            availableModes: ['text', 'regex', 'auto'],
            data: 'https://github.com/classytic/mongokit/blob/main/docs/README.md#queryparser-url--filter',
          },
        },
      );
    }

    return query;
  }

  /**
   * Parse sort string or object
   */
  _parseSort(sort: SortSpec | string | undefined): SortSpec {
    if (!sort) return { createdAt: -1 };
    if (typeof sort === 'object') {
      if (Object.keys(sort).length === 0) return { createdAt: -1 };
      return sort;
    }

    const sortObj: SortSpec = {};
    const fields = sort.split(',').map((s) => s.trim());
    for (const field of fields) {
      if (field.startsWith('-')) {
        sortObj[field.substring(1)] = -1;
      } else {
        sortObj[field] = 1;
      }
    }
    return sortObj;
  }

  /**
   * Parse populate specification
   */
  _parsePopulate(populate: PopulateSpec | undefined): string[] | PopulateOptions[] {
    if (!populate) return [];
    if (typeof populate === 'string') return populate.split(',').map((p) => p.trim());
    if (Array.isArray(populate))
      return populate.map((p) => (typeof p === 'string' ? p.trim() : p)) as
        | string[]
        | PopulateOptions[];
    return [populate];
  }

  /**
   * Classify a driver error as an authoritative duplicate-key conflict.
   *
   * Used by arc's outbox / idempotency adapters to distinguish
   * "write already landed (idempotent no-op)" from "transient DB error
   * (must retry)". Every backend signals duplicate keys differently —
   * MongoDB `code: 11000`, Prisma `P2002`, Postgres `23505` — so this
   * predicate lives on the kit that knows its driver. Cross-driver
   * adapters then depend only on the boolean outcome, not the shape of
   * the underlying error.
   *
   * Deliberately narrow: matches ONLY `code === 11000` and
   * `codeName === 'DuplicateKey'`. Does NOT match
   * `err.name === 'MongoServerError'`, which is also true for
   * WriteConflict, NotWritablePrimary, ExceededTimeLimit, and every
   * other server-side error — treating those as duplicate keys would
   * silently swallow transactional retries.
   *
   * @example
   * try {
   *   await outboxRepo.create(event);
   * } catch (err) {
   *   if (outboxRepo.isDuplicateKeyError(err)) {
   *     // Idempotent no-op — event was already written by a prior attempt.
   *     return;
   *   }
   *   throw err; // transient DB error — upstream retries
   * }
   */
  isDuplicateKeyError(err: unknown): boolean {
    return isDuplicateKeyErrorUtil(err);
  }

  /**
   * Classify a transactional-write failure as a TRANSIENT concurrency
   * conflict — one MongoDB designed callers to recover from by re-running
   * the transaction (`TransientTransactionError` label / WriteConflict 112).
   * Consumed by repo-core's `retryingTransaction`; conservative on purpose —
   * never classifies from message text.
   */
  isTransientConflictError(err: unknown): boolean {
    return conservativeMongoIsTransientConflict(err);
  }

  /**
   * Handle errors with proper HTTP status codes.
   *
   * **Transactional retry signal preservation.** MongoDB driver errors
   * carry `errorLabels` (e.g. `'TransientTransactionError'`,
   * `'UnknownTransactionCommitResult'`) that `mongoose.Connection.
   * withTransaction()` reads via `error.hasErrorLabel(label)` to decide
   * whether to auto-retry the transaction. Wrapping such an error in a
   * fresh `Error` via `createError(...)` strips both the labels and the
   * `hasErrorLabel` method — the retry signal vanishes and concurrent
   * writers see WriteConflicts surface to userland instead of being
   * retried by the driver. To keep the standard MongoDB transaction-
   * retry mechanism intact, we re-throw any error that carries
   * `errorLabels` exactly as we received it. The caller still sees a
   * thrown error — only the wrapping layer is skipped.
   */
  /**
   * Translate a driver error into the repository's error contract, WITHOUT
   * losing structured diagnostics an action attached to it.
   *
   * The translation replaces the object — an E11000 becomes a 409 — so any
   * property a caller was meant to read went with it. `createMany` attaches a
   * `partial` report naming which documents landed, and it arrived nowhere:
   * the report existed, the test for it failed, and the only evidence was the
   * absence.
   *
   * Carried explicitly rather than by copying every own-property, because the
   * wrap is deliberate: the point is to hide driver internals, and a blanket
   * copy would put them back.
   */
  _handleError(error: Error): HttpError {
    const translated = this._translateError(error);
    if (translated !== (error as unknown as HttpError)) {
      const partial = (error as { partial?: unknown }).partial;
      if (partial !== undefined) (translated as { partial?: unknown }).partial = partial;
    }
    return translated;
  }

  private _translateError(error: Error): HttpError {
    // Preserve transactional retry labels — must run BEFORE any wrap.
    // `session.withTransaction` only retries when the thrown error
    // carries `'TransientTransactionError'` or
    // `'UnknownTransactionCommitResult'` on `errorLabels`, read via
    // `hasErrorLabel(label)` (a method on the MongoServerError /
    // MongoNetworkError prototype, present on EVERY driver error —
    // including E11000 dupes — so its mere existence isn't enough).
    // Only short-circuit when an actual retry label is set; otherwise
    // fall through to normal wrap so E11000 → 409, validation → 400,
    // etc. continue to work as documented.
    const labels = (error as { errorLabels?: unknown }).errorLabels;
    const hasLabel = (error as { hasErrorLabel?: (l: string) => boolean }).hasErrorLabel;
    const carriesRetryLabel =
      (Array.isArray(labels) &&
        (labels.includes('TransientTransactionError') ||
          labels.includes('UnknownTransactionCommitResult'))) ||
      (typeof hasLabel === 'function' &&
        (hasLabel.call(error, 'TransientTransactionError') ||
          hasLabel.call(error, 'UnknownTransactionCommitResult')));
    if (carriesRetryLabel) {
      return error as unknown as HttpError;
    }
    // A `timeoutMS` budget expiry (session/withTransaction-level, or a
    // per-command CSOT roundtrip pre-check like "Server roundtrip time is
    // greater than the time remaining") is genuinely UNKNOWN, not FAILED —
    // the in-flight write may have already committed server-side. Preserve
    // it unwrapped (same reasoning as the retry-label branch above) so a
    // caller can `instanceof mongoose.mongo.MongoOperationTimeoutError` and
    // reconcile by state instead of the generic 500 below collapsing it to
    // an indistinguishable "Internal Server Error" and discarding the class
    // — a caller has no way to tell "did this maybe succeed?" from "this
    // truly errored" once that identity is gone.
    if (error instanceof mongoose.mongo.MongoOperationTimeoutError) {
      return error as unknown as HttpError;
    }
    // Mongoose validation error → 400
    if (error instanceof mongoose.Error.ValidationError) {
      // Each failing field keeps its path, so the wire contract's `details[].path` can name it.
      const errs = Object.values(error.errors) as Array<{
        message: string;
        path?: string;
        kind?: string;
      }>;
      const http = createError(
        400,
        `Validation Error: ${errs.map((e) => e.message).join(', ')}`,
      ) as HttpError;
      http.validationErrors = errs.map((e) => ({
        validator: e.kind ?? 'mongoose',
        error: e.message,
        ...(e.path ? { path: e.path } : {}),
      }));
      return http;
    }
    // Mongoose cast error (invalid ObjectId, etc.) → 400
    if (error instanceof mongoose.Error.CastError) {
      return createError(400, `Invalid ${error.path}: ${error.value}`);
    }
    // MongoDB E11000 duplicate key → 409
    const duplicateErr = parseDuplicateKeyError(error);
    if (duplicateErr) return duplicateErr;
    // Primary lost / election / network drop → 503 + Retry-After (typed, retryable), not a 500.
    const unavailableErr = parseUnavailableError(error);
    if (unavailableErr) return unavailableErr;
    // Already an HttpError (from createError or plugins)
    if ((error as HttpError).status && error.message) return error as HttpError;
    return createError(500, error.message || 'Internal Server Error');
  }
}

export default Repository;
