/**
 * Soft Delete Plugin
 * Implements soft delete pattern - marks documents as deleted instead of removing
 */

import type { OffsetPaginationResult } from '@classytic/repo-core/pagination';
import { type RetryPolicy, throwIfAborted, withRetry } from '@classytic/repo-core/repository';
import type { ClientSession, PopulateOptions } from 'mongoose';
import { collectionExists } from '../indexes/collection-exists.js';
import { ALL_OPERATIONS, OP_REGISTRY } from '../operations.js';
import { HOOK_PRIORITY } from '../Repository.js';
import { declareCollectionScope } from '../repository/join-scope.js';
import type { ObjectId, PopulateSpec, SelectSpec, SortSpec } from '../types/core.js';
import type { SoftDeleteFilterMode, SoftDeleteOptions } from '../types/plugin-options.js';
import type {
  Plugin,
  RepositoryContext,
  RepositoryInstance,
  RepositoryOperation,
} from '../types/repository.js';
import { warn } from '../utils/logger.js';

/**
 * Build the deletion-state filter for either side of the soft-delete
 * boundary. One parameterized helper covers both directions so the two
 * predicates can't drift:
 *
 *   - `'live'`: docs NOT soft-deleted — `null` mode matches
 *     `{ field: null }` (works with `default: null` schemas), `'exists'`
 *     mode matches `{ field: { $exists: false } }` (legacy behavior).
 *   - `'deleted'`: docs that ARE soft-deleted — the exact complement of
 *     the corresponding `'live'` predicate in each mode.
 */
function buildDeletionStateFilter(
  deletedField: string,
  filterMode: SoftDeleteFilterMode,
  state: 'live' | 'deleted',
): Record<string, unknown> {
  if (filterMode === 'exists') {
    return state === 'live'
      ? { [deletedField]: { $exists: false } }
      : { [deletedField]: { $exists: true, $ne: null } };
  }

  // Default 'null' mode.
  return state === 'live' ? { [deletedField]: null } : { [deletedField]: { $ne: null } };
}

/**
 * Live-docs filter honoring the per-call `includeDeleted` escape hatch
 * (returns an empty filter — no deletion-state predicate at all).
 */
function buildDeletedFilter(
  deletedField: string,
  filterMode: SoftDeleteFilterMode,
  includeDeleted: boolean,
): Record<string, unknown> {
  if (includeDeleted) {
    return {};
  }
  return buildDeletionStateFilter(deletedField, filterMode, 'live');
}

/**
 * Soft delete plugin
 *
 * @example Basic usage
 * ```typescript
 * const repo = new Repository(Model, [
 *   softDeletePlugin({ deletedField: 'deletedAt' })
 * ]);
 *
 * // Delete (soft)
 * await repo.delete(id);
 *
 * // Restore
 * await repo.restore(id);
 *
 * // Get deleted documents
 * await repo.getDeleted({ page: 1, limit: 20 });
 * ```
 *
 * @example With null filter mode (for schemas with default: null)
 * ```typescript
 * // Schema: { deletedAt: { type: Date, default: null } }
 * const repo = new Repository(Model, [
 *   softDeletePlugin({
 *     deletedField: 'deletedAt',
 *     filterMode: 'null', // default - works with default: null
 *   })
 * ]);
 * ```
 *
 * @example With TTL for auto-cleanup
 * ```typescript
 * const repo = new Repository(Model, [
 *   softDeletePlugin({
 *     deletedField: 'deletedAt',
 *     ttlDays: 30, // Auto-delete after 30 days
 *   })
 * ]);
 * ```
 */
export function softDeletePlugin(options: SoftDeleteOptions = {}): Plugin {
  const deletedField = options.deletedField || 'deletedAt';
  const deletedByField = options.deletedByField || 'deletedBy';
  const filterMode: SoftDeleteFilterMode = options.filterMode || 'null';
  const addRestoreMethod = options.addRestoreMethod !== false;
  const addGetDeletedMethod = options.addGetDeletedMethod !== false;
  const ttlDays = options.ttlDays;

  return {
    name: 'softDelete',

    apply(repo: RepositoryInstance): void {
      // A join into this collection from any repository reads live documents only.
      if (repo.Model) {
        declareCollectionScope(repo.Model, () =>
          buildDeletedFilter(deletedField, filterMode, false),
        );
      }
      // Warn about unique indexes that conflict with soft-delete
      // Unique indexes on soft-deleted models need partialFilterExpression
      // to allow re-creation of docs with the same unique value
      try {
        const schemaPaths = repo.Model.schema.paths;
        // The `deletedField` MUST be declared on the schema. This plugin runs
        // at repository construction — AFTER the Mongoose model is compiled —
        // so it cannot add the path itself (post-compile `schema.add` is
        // ignored). Without the path, Mongoose strict mode DROPS the soft-delete
        // `$set`, so `delete()` silently no-ops (the doc is never marked) and,
        // with a `{ [deletedField]: null }` partial-unique index, deleted rows
        // keep blocking re-creation. Warn loudly instead of failing silently.
        if (!schemaPaths[deletedField]) {
          warn(
            `[softDeletePlugin] Model '${repo.Model.modelName}' has no '${deletedField}' schema path. ` +
              `Soft-delete marks documents by \`$set\`-ing '${deletedField}', but Mongoose strict mode drops ` +
              `updates to undeclared paths — so delete() will SILENTLY no-op (documents are never soft-deleted). ` +
              `Declare it on the schema: { ${deletedField}: { type: Date, default: ${
                filterMode === 'null' ? 'null' : 'undefined'
              } } }`,
          );
        }
        for (const [pathName, schemaType] of Object.entries(schemaPaths)) {
          if (pathName === '_id' || pathName === deletedField) continue;
          const pathOptions = (schemaType as { options?: { unique?: boolean } }).options;
          if (pathOptions?.unique) {
            warn(
              `[softDeletePlugin] Field '${pathName}' on model '${repo.Model.modelName}' has a unique index. ` +
                `With soft-delete enabled, deleted documents will block new documents with the same '${pathName}'. ` +
                `Fix: change to a compound partial index — ` +
                `{ ${pathName}: 1 }, { unique: true, partialFilterExpression: { ${deletedField}: null } }`,
            );
          }
        }
      } catch (err) {
        // Schema introspection is best-effort — don't block plugin init
        warn(
          `[softDeletePlugin] Schema introspection failed for ${repo.Model.modelName}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      // Create the TTL index if configured — after checking it is not there. A createIndex
      // that fails (already exists with other options, or no index permission) closes the
      // connection on Firestore, so this runs on every construction only as reads.
      if (ttlDays !== undefined && ttlDays > 0) {
        void ensureSoftDeleteTtl(repo.Model, deletedField, ttlDays * 24 * 60 * 60);
      }

      // Hook: before:delete - Perform soft delete instead of hard delete
      // Uses findOneAndUpdate with context.query to respect tenant scoping
      // injected by multiTenantPlugin (prevents cross-tenant soft-delete)
      repo.on(
        'before:delete',
        async (context: RepositoryContext) => {
          // deleteMode: 'hard' — GDPR / admin cleanup path — skip soft-delete.
          // Multi-tenant query scoping already ran (POLICY priority, registration order),
          // so context.query still carries tenant constraints.
          if (context.deleteMode === 'hard') return;
          if (options.soft !== false) {
            const updateData: Record<string, unknown> = {
              [deletedField]: new Date(),
            };

            if (context.user) {
              updateData[deletedByField] = context.user._id || context.user.id;
            }

            // Build query using repo.idField (supports custom ID fields like slug, code)
            const idKey = ((repo as Record<string, unknown>).idField as string) || '_id';
            const deleteQuery = { [idKey]: context.id, ...(context.query || {}) };
            // Resilience contract (`QueryOptions.signal` / `retryPolicy`):
            // this driver write happens INSIDE a before-hook, so the class-
            // level wrap — which sits around the post-hook driver call and
            // is skipped entirely once `softDeleted` is set — never covers
            // it. Honor both knobs here the same way the class does. Retry
            // repeats ONLY this driver call; the hook itself doesn't
            // re-enter (no double validation/audit/events).
            const signal = context.signal as AbortSignal | undefined;
            const retryPolicy = context.retryPolicy as RetryPolicy | undefined;
            throwIfAborted(signal);
            const result = await withRetry(
              () =>
                repo.Model.findOneAndUpdate(deleteQuery, updateData, {
                  session: context.session as ClientSession | undefined,
                }),
              retryPolicy,
              signal,
            );

            if (!result) {
              const error = new Error(`Document with id '${context.id}' not found`) as Error & {
                status: number;
              };
              error.status = 404;
              throw error;
            }

            context.softDeleted = true;
          }
        },
        { priority: HOOK_PRIORITY.POLICY },
      );

      // Shared filter injector for list-style operations
      const injectDeleteFilterToFilters = (context: RepositoryContext) => {
        if (options.soft !== false) {
          const deleteFilter = buildDeletedFilter(
            deletedField,
            filterMode,
            !!context.includeDeleted,
          );
          if (Object.keys(deleteFilter).length > 0) {
            context.filters = { ...(context.filters || {}), ...deleteFilter };
          }
        }
      };

      // Shared filter injector for query-style operations
      const injectDeleteFilterToQuery = (context: RepositoryContext) => {
        if (options.soft !== false) {
          const deleteFilter = buildDeletedFilter(
            deletedField,
            filterMode,
            !!context.includeDeleted,
          );
          if (Object.keys(deleteFilter).length > 0) {
            context.query = { ...(context.query || {}), ...deleteFilter };
          }
        }
      };

      // Drive hook registration from the central op registry. Soft-delete
      // wants to filter every read op + the one mutating op that pre-reads
      // a doc by filter (findOneAndUpdate). updateMany / deleteMany have
      // their own bespoke handlers below.
      const SOFT_DELETE_SPECIAL = new Set<RepositoryOperation>([
        'updateMany', // dedicated injector below (mutating, query-keyed)
        'deleteMany', // hard→soft conversion below
        'bulkWrite', // per-sub-op handler below (each carries its own filter)
        'bulkUpsert', // the same per-sub-op handler
      ]);
      for (const op of ALL_OPERATIONS) {
        if (SOFT_DELETE_SPECIAL.has(op)) continue;
        const desc = OP_REGISTRY[op];
        // findOneAndUpdate is the only mutating op we filter via context.query
        // — its CAS semantics need to skip deleted docs.
        const isFilterableMutation = op === 'findOneAndUpdate';
        if (desc.mutates && !isFilterableMutation) continue;
        if (desc.policyKey === 'filters') {
          repo.on(`before:${op}`, injectDeleteFilterToFilters, { priority: HOOK_PRIORITY.POLICY });
        } else if (desc.policyKey === 'query') {
          repo.on(`before:${op}`, injectDeleteFilterToQuery, { priority: HOOK_PRIORITY.POLICY });
        }
      }

      // Hook: before:updateMany - Exclude soft-deleted documents from batch updates
      repo.on(
        'before:updateMany',
        (context: RepositoryContext) => {
          if (options.soft !== false) {
            const deleteFilter = buildDeletedFilter(
              deletedField,
              filterMode,
              !!context.includeDeleted,
            );
            if (Object.keys(deleteFilter).length > 0) {
              context.query = { ...(context.query || {}), ...deleteFilter };
            }
          }
        },
        { priority: HOOK_PRIORITY.POLICY },
      );

      /**
       * Hook: before:bulkWrite — every sub-op gets what its standalone form gets.
       *
       * This was skipped as "not a single filter we can scope", but a sub-op DOES carry
       * its own filter — the tenant plugin walks exactly these keys. Skipping it meant a
       * soft-delete repository's `bulkWrite` updated rows it had already deleted, and
       * HARD-deleted through `deleteOne`/`deleteMany`, destroying data the model says is
       * recoverable. The suite's own header claimed this was covered.
       *
       * `deleteMode: 'hard'` still bypasses, exactly as the single-doc path does — a purge
       * is a deliberate physical delete, and it reaches the driver directly anyway.
       */
      const scopeSubOps = (context: RepositoryContext): void => {
        if (options.soft === false || context.deleteMode === 'hard') return;
        const ops = context.operations as Record<string, unknown>[] | undefined;
        if (!Array.isArray(ops)) return;

        const notDeleted = buildDeletedFilter(deletedField, filterMode, false);
        for (const subOp of ops) {
          if (!subOp || typeof subOp !== 'object') continue;

          // Writes must not reach an already-deleted row.
          for (const key of ['updateOne', 'updateMany', 'replaceOne']) {
            const body = subOp[key] as Record<string, unknown> | undefined;
            if (body?.filter) {
              body.filter = { ...(body.filter as Record<string, unknown>), ...notDeleted };
            }
          }

          // Deletes become the same `$set` the dedicated handlers write.
          for (const [key, target] of [
            ['deleteOne', 'updateOne'],
            ['deleteMany', 'updateMany'],
          ] as const) {
            const body = subOp[key] as Record<string, unknown> | undefined;
            if (!body?.filter) continue;
            subOp[target] = {
              filter: { ...(body.filter as Record<string, unknown>), ...notDeleted },
              update: { $set: { [deletedField]: new Date() } },
            };
            delete subOp[key];
          }
        }
      };
      for (const op of ['bulkWrite', 'bulkUpsert']) {
        repo.on(`before:${op}`, scopeSubOps, { priority: HOOK_PRIORITY.POLICY });
      }

      // Hook: before:deleteMany - Convert hard-delete to soft-delete via updateMany
      repo.on(
        'before:deleteMany',
        async (context: RepositoryContext) => {
          // deleteMode: 'hard' — bypass soft-delete conversion for physical deletion.
          if (context.deleteMode === 'hard') return;
          if (options.soft !== false) {
            const deleteFilter = buildDeletedFilter(deletedField, filterMode, false);
            const finalQuery = { ...(context.query || {}), ...deleteFilter };

            // Same resilience contract as the single-doc soft delete above —
            // hook-owned driver writes must honor signal/retryPolicy because
            // the class-level wrap is skipped on the soft path.
            const signal = context.signal as AbortSignal | undefined;
            const retryPolicy = context.retryPolicy as RetryPolicy | undefined;
            throwIfAborted(signal);
            const updateRes = await withRetry(
              () =>
                repo.Model.updateMany(
                  finalQuery,
                  {
                    $set: { [deletedField]: new Date() },
                  },
                  { session: context.session as ClientSession | undefined },
                ),
              retryPolicy,
              signal,
            );

            context.softDeleted = true;
            // Surface the real row count so Repository.deleteMany can return
            // a faithful `deletedCount` instead of the legacy hard-coded 0.
            // `modifiedCount` is the number of rows that transitioned to
            // soft-deleted (rows already carrying `deletedAt` are excluded
            // by the filter above, so this matches the cross-kit
            // `DeleteManyResult.deletedCount` semantic).
            context.softDeletedCount = updateRes?.modifiedCount ?? 0;
          }
        },
        { priority: HOOK_PRIORITY.POLICY },
      );

      // (Previously duplicated `before:aggregate` and `before:aggregatePaginate`
      // hooks lived here. The registry-driven loop above already covers them
      // via OP_REGISTRY['aggregate'] (policyKey: 'query') and
      // OP_REGISTRY['aggregatePaginate'] (policyKey: 'filters'), so the
      // explicit registrations were removed to avoid double-write of the
      // same filter.)

      // Add restore method
      if (addRestoreMethod) {
        const restoreMethod = async function (
          this: RepositoryInstance,
          id: string | ObjectId,
          restoreOptions: { session?: unknown; [key: string]: unknown } = {},
        ): Promise<unknown> {
          // Route through _buildContext so policy hooks (multi-tenant) can inject
          // tenant filters AND any 'before:restore' listeners run first. This is
          // symmetric with before:delete — hosts can wire cascade-restore
          // (re-increment counters, revalidate state, re-index search projections)
          // by listening to 'before:restore'.
          const context = (await this._buildContext('restore', {
            id,
            ...restoreOptions,
          })) as RepositoryContext;

          const updateData: Record<string, unknown> = {
            [deletedField]: null,
            [deletedByField]: null,
          };

          // Use findOneAndUpdate with combined query { _id, ...context.query }
          // so tenant scoping from multi-tenant plugin is enforced
          const restoreQuery = { _id: id, ...(context.query || {}) };
          const result = await this.Model.findOneAndUpdate(
            restoreQuery,
            { $set: updateData },
            {
              returnDocument: 'after',
              session: restoreOptions.session as ClientSession | undefined,
            },
          );

          if (!result) {
            const error = new Error(`Document with id '${id}' not found`) as Error & {
              status: number;
            };
            error.status = 404;
            throw error;
          }

          await this.emitAsync('after:restore', { context, result });

          return result;
        };

        // Register method if methodRegistryPlugin is available, otherwise attach directly
        if (typeof repo.registerMethod === 'function') {
          repo.registerMethod('restore', restoreMethod);
        } else {
          repo.restore = restoreMethod.bind(repo);
        }
      }

      // Add getDeleted method
      if (addGetDeletedMethod) {
        const getDeletedMethod = async function (
          this: RepositoryInstance,
          params: {
            filters?: Record<string, unknown>;
            sort?: SortSpec | string;
            page?: number;
            limit?: number;
            [key: string]: unknown;
          } = {},
          getDeletedOptions: {
            select?: SelectSpec;
            populate?: PopulateSpec;
            lean?: boolean;
            session?: unknown;
            [key: string]: unknown;
          } = {},
        ): Promise<OffsetPaginationResult<unknown>> {
          // Route through _buildContext so policy hooks (multi-tenant) inject tenant filters.
          // We spread both params and options so organizationId (etc.) is at top-level for multi-tenant.
          const context = (await this._buildContext('getDeleted', {
            ...params,
            ...getDeletedOptions,
          })) as RepositoryContext;

          const deletedFilter = buildDeletionStateFilter(deletedField, filterMode, 'deleted');
          // Merge: user filters + deleted filter + tenant filters from context
          const combinedFilters = {
            ...(params.filters || {}),
            ...deletedFilter,
            // context.filters is set by multi-tenant plugin for filter-based ops
            ...(context.filters || {}),
            // context.query is set by multi-tenant plugin for query-based ops
            ...(context.query || {}),
          };

          const page = params.page || 1;
          const limit = params.limit || 20;
          const skip = (page - 1) * limit;

          // Parse sort
          let sortSpec: SortSpec = { [deletedField]: -1 }; // Default: most recently deleted first
          if (params.sort) {
            if (typeof params.sort === 'string') {
              const sortOrder = params.sort.startsWith('-') ? -1 : 1;
              const sortField = params.sort.startsWith('-')
                ? params.sort.substring(1)
                : params.sort;
              sortSpec = { [sortField]: sortOrder };
            } else {
              sortSpec = params.sort;
            }
          }

          // Build query
          let query = this.Model.find(combinedFilters)
            .sort(sortSpec as Record<string, 1 | -1>)
            .skip(skip)
            .limit(limit);

          if (getDeletedOptions.session) {
            query = query.session(getDeletedOptions.session as ClientSession);
          }

          if (getDeletedOptions.select) {
            const selectValue = Array.isArray(getDeletedOptions.select)
              ? getDeletedOptions.select.join(' ')
              : getDeletedOptions.select;
            query = query.select(selectValue as string);
          }

          if (getDeletedOptions.populate) {
            const populateSpec = getDeletedOptions.populate;
            if (typeof populateSpec === 'string') {
              query = query.populate(populateSpec.split(',').map((p) => p.trim()));
            } else if (Array.isArray(populateSpec)) {
              query = query.populate(populateSpec as (string | PopulateOptions)[]);
            } else {
              query = query.populate(populateSpec);
            }
          }

          if (getDeletedOptions.lean !== false) {
            query = query.lean();
          }

          const [data, total] = await Promise.all([
            query.exec(),
            this.Model.countDocuments(combinedFilters),
          ]);

          const pages = Math.ceil(total / limit);

          return {
            method: 'offset',
            data,
            page,
            limit,
            total,
            pages,
            hasNext: page < pages,
            hasPrev: page > 1,
          };
        };

        // Register method if methodRegistryPlugin is available, otherwise attach directly
        if (typeof repo.registerMethod === 'function') {
          repo.registerMethod('getDeleted', getDeletedMethod);
        } else {
          repo.getDeleted = getDeletedMethod.bind(repo);
        }
      }
    },
  };
}

/**
 * TypeScript interface for soft delete plugin methods
 *
 * @example
 * ```typescript
 * import type { SoftDeleteMethods } from '@classytic/mongokit';
 *
 * type UserRepoWithSoftDelete = UserRepo & SoftDeleteMethods<IUser>;
 *
 * const userRepo = new UserRepo(UserModel, [
 *   methodRegistryPlugin(),
 *   softDeletePlugin({ deletedField: 'deletedAt' }),
 * ]) as UserRepoWithSoftDelete;
 *
 * // TypeScript autocomplete for soft delete methods
 * await userRepo.restore(userId);
 * const deleted = await userRepo.getDeleted({ page: 1, limit: 20 });
 * ```
 */
export interface SoftDeleteMethods<TDoc> {
  /**
   * Restore a soft-deleted document
   * @param id - Document ID to restore
   * @param options - Optional restore options
   * @returns Restored document
   */
  restore(
    id: string | ObjectId,
    options?: {
      session?: unknown;
      organizationId?: unknown;
      bypassTenant?: boolean;
      [key: string]: unknown;
    },
  ): Promise<TDoc>;

  /**
   * Get paginated list of soft-deleted documents
   * @param params - Query parameters (filters, sort, pagination)
   * @param options - Query options (select, populate, lean, session)
   * @returns Paginated result of deleted documents
   */
  getDeleted(
    params?: {
      filters?: Record<string, unknown>;
      sort?: SortSpec | string;
      page?: number;
      limit?: number;
    },
    options?: {
      select?: SelectSpec;
      populate?: PopulateSpec;
      lean?: boolean;
      session?: unknown;
    },
  ): Promise<OffsetPaginationResult<TDoc>>;
}

/**
 * Ensure the soft-delete TTL index, sending `createIndex` only when no index on
 * `{ [deletedField]: 1 }` exists, and `listIndexes` only when the collection does.
 * Fire-and-forget at construction: a failure is a warning, never an unhandled rejection.
 */
async function ensureSoftDeleteTtl(
  model: RepositoryInstance['Model'],
  deletedField: string,
  ttlSeconds: number,
): Promise<void> {
  const collection = model.collection;
  try {
    if ((await collectionExists(model.db, collection.collectionName)) !== false) {
      const live = (await collection.listIndexes().toArray()) as Array<{ key?: object }>;
      const sameKey = live.find((ix) => {
        const keys = Object.keys(ix.key ?? {});
        return keys.length === 1 && keys[0] === deletedField;
      });
      if (sameKey) return; // present, possibly with other options: never rebuilt from here
    }
    await collection.createIndex(
      { [deletedField]: 1 },
      {
        expireAfterSeconds: ttlSeconds,
        partialFilterExpression: { [deletedField]: { $type: 'date' } },
      },
    );
  } catch (err) {
    const e = err as Error & { code?: number };
    // 85/86: created concurrently with other options — safe to ignore.
    if (e.code !== 85 && e.code !== 86 && !String(e.message).includes('already exists')) {
      warn(`[softDeletePlugin] Failed to create TTL index: ${e.message}`);
    }
  }
}
