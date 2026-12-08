/**
 * MongoDB Operations Plugin
 *
 * Adds MongoDB-specific operations to repositories.
 * Requires method-registry.plugin.js to be loaded first.
 */

import * as createActions from '../actions/create.js';
import type { ObjectId } from '../types/core.js';
import type { Plugin, RepositoryInstance } from '../types/repository.js';
import { createError } from '../utils/error.js';
import { refuseIfVersion } from '../utils/if-version.js';

/**
 * MongoDB operations plugin
 *
 * Adds MongoDB-specific atomic operations to repositories:
 * - upsert: Create or update document
 * - increment/decrement: Atomic numeric operations
 * - pushToArray/pullFromArray/addToSet: Array operations
 * - setField/unsetField/renameField: Field operations
 * - multiplyField: Multiply numeric field
 * - setMin/setMax: Conditional min/max updates
 *
 * @example Basic usage (no TypeScript autocomplete)
 * ```typescript
 * const repo = new Repository(ProductModel, [
 *   methodRegistryPlugin(),
 *   mongoOperationsPlugin(),
 * ]);
 *
 * // Works at runtime but TypeScript doesn't know about these methods
 * await (repo as any).increment(productId, 'views', 1);
 * await (repo as any).pushToArray(productId, 'tags', 'featured');
 * ```
 *
 * @example With TypeScript type safety (recommended)
 * ```typescript
 * import { Repository, mongoOperationsPlugin, methodRegistryPlugin } from '@classytic/mongokit';
 * import type { MongoOperationsMethods } from '@classytic/mongokit';
 *
 * class ProductRepo extends Repository<IProduct> {
 *   // Add your custom methods here
 * }
 *
 * // Create with type assertion to get autocomplete for plugin methods
 * type ProductRepoWithPlugins = ProductRepo & MongoOperationsMethods<IProduct>;
 *
 * const repo = new ProductRepo(ProductModel, [
 *   methodRegistryPlugin(),
 *   mongoOperationsPlugin(),
 * ]) as ProductRepoWithPlugins;
 *
 * // Now TypeScript provides autocomplete and type checking!
 * await repo.increment(productId, 'views', 1);
 * await repo.upsert({ sku: 'ABC' }, { name: 'Product', price: 99 });
 * await repo.pushToArray(productId, 'tags', 'featured');
 * ```
 */
export function mongoOperationsPlugin(): Plugin {
  return {
    name: 'mongo-operations',

    apply(repo: RepositoryInstance): void {
      // Check if method-registry is available
      if (!repo.registerMethod) {
        throw new Error(
          'mongoOperationsPlugin requires methodRegistryPlugin. ' +
            'Add methodRegistryPlugin() before mongoOperationsPlugin() in plugins array.',
        );
      }

      /**
       * Update existing document or insert new one
       */
      repo.registerMethod(
        'upsert',
        async function (
          this: RepositoryInstance,
          query: Record<string, unknown>,
          data: Record<string, unknown>,
          options: Record<string, unknown> = {},
        ) {
          refuseIfVersion('upsert', options);
          const result = await createActions.upsert(this.Model, query, data, options);
          // A hook-less write: the unit's identity map cannot know which row changed.
          (this.identityMap as { evictAll?: () => void } | undefined)?.evictAll?.();
          return result;
        },
      );

      // Helper: Validate and perform numeric operation
      const validateAndUpdateNumeric = async function (
        this: RepositoryInstance,
        id: string | ObjectId,
        field: string,
        value: number,
        operator: string,
        operationName: string,
        options: Record<string, unknown>,
      ) {
        if (typeof value !== 'number') {
          throw createError(400, `${operationName} value must be a number`);
        }
        return this.update(id, { [operator]: { [field]: value } }, options);
      };

      /**
       * Atomically increment numeric field
       */
      repo.registerMethod(
        'increment',
        async function (
          this: RepositoryInstance,
          id: string | ObjectId,
          field: string,
          value: number = 1,
          options: Record<string, unknown> = {},
        ) {
          return validateAndUpdateNumeric.call(
            this,
            id,
            field,
            value,
            '$inc',
            'Increment',
            options,
          );
        },
      );

      /**
       * Atomically decrement numeric field
       */
      repo.registerMethod(
        'decrement',
        async function (
          this: RepositoryInstance,
          id: string | ObjectId,
          field: string,
          value: number = 1,
          options: Record<string, unknown> = {},
        ) {
          return validateAndUpdateNumeric.call(
            this,
            id,
            field,
            -value,
            '$inc',
            'Decrement',
            options,
          );
        },
      );

      // Helper: Generic MongoDB operator update
      const applyOperator = function (
        this: RepositoryInstance,
        id: string | ObjectId,
        field: string,
        value: unknown,
        operator: string,
        options: Record<string, unknown>,
      ) {
        return this.update(id, { [operator]: { [field]: value } }, options);
      };

      /**
       * Push value to array field
       */
      repo.registerMethod(
        'pushToArray',
        async function (
          this: RepositoryInstance,
          id: string | ObjectId,
          field: string,
          value: unknown,
          options: Record<string, unknown> = {},
        ) {
          return applyOperator.call(this, id, field, value, '$push', options);
        },
      );

      /**
       * Remove value from array field
       */
      repo.registerMethod(
        'pullFromArray',
        async function (
          this: RepositoryInstance,
          id: string | ObjectId,
          field: string,
          value: unknown,
          options: Record<string, unknown> = {},
        ) {
          return applyOperator.call(this, id, field, value, '$pull', options);
        },
      );

      /**
       * Add value to array only if not already present (unique)
       */
      repo.registerMethod(
        'addToSet',
        async function (
          this: RepositoryInstance,
          id: string | ObjectId,
          field: string,
          value: unknown,
          options: Record<string, unknown> = {},
        ) {
          return applyOperator.call(this, id, field, value, '$addToSet', options);
        },
      );

      /**
       * Set field value (alias for update with $set)
       */
      repo.registerMethod(
        'setField',
        async function (
          this: RepositoryInstance,
          id: string | ObjectId,
          field: string,
          value: unknown,
          options: Record<string, unknown> = {},
        ) {
          return applyOperator.call(this, id, field, value, '$set', options);
        },
      );

      /**
       * Unset (remove) field from document
       */
      repo.registerMethod(
        'unsetField',
        async function (
          this: RepositoryInstance,
          id: string | ObjectId,
          fields: string | string[],
          options: Record<string, unknown> = {},
        ) {
          const fieldArray = Array.isArray(fields) ? fields : [fields];
          const unsetObj = fieldArray.reduce(
            (acc, field) => {
              acc[field] = '';
              return acc;
            },
            {} as Record<string, string>,
          );

          return this.update(id, { $unset: unsetObj }, options);
        },
      );

      /**
       * Rename field in document
       */
      repo.registerMethod(
        'renameField',
        async function (
          this: RepositoryInstance,
          id: string | ObjectId,
          oldName: string,
          newName: string,
          options: Record<string, unknown> = {},
        ) {
          return this.update(id, { $rename: { [oldName]: newName } }, options);
        },
      );

      /**
       * Multiply numeric field by value
       */
      repo.registerMethod(
        'multiplyField',
        async function (
          this: RepositoryInstance,
          id: string | ObjectId,
          field: string,
          multiplier: number,
          options: Record<string, unknown> = {},
        ) {
          return validateAndUpdateNumeric.call(
            this,
            id,
            field,
            multiplier,
            '$mul',
            'Multiplier',
            options,
          );
        },
      );

      /**
       * Set field to minimum value (only if current value is greater)
       */
      repo.registerMethod(
        'setMin',
        async function (
          this: RepositoryInstance,
          id: string | ObjectId,
          field: string,
          value: unknown,
          options: Record<string, unknown> = {},
        ) {
          return applyOperator.call(this, id, field, value, '$min', options);
        },
      );

      /**
       * Set field to maximum value (only if current value is less)
       */
      repo.registerMethod(
        'setMax',
        async function (
          this: RepositoryInstance,
          id: string | ObjectId,
          field: string,
          value: unknown,
          options: Record<string, unknown> = {},
        ) {
          return applyOperator.call(this, id, field, value, '$max', options);
        },
      );

      /**
       * Atomic conditional increment — only increments when the current
       * value is strictly below `ceiling`. Returns the updated document
       * on success, or `null` when the row is already at/above the
       * ceiling (or the id doesn't match).
       *
       * Single round-trip via `findOneAndUpdate({ _id, [field]: { $lt:
       * ceiling } }, { $inc: { [field]: by } })` — race-free across
       * concurrent callers. The standard pattern for per-document
       * concurrency limits / quotas / capacity caps that would
       * otherwise need a 150-line lease loop.
       *
       * @example streamline strict-concurrency: claim a worker slot
       * ```ts
       * const claimed = await repo.incrementIfBelow(
       *   tenantId,
       *   'activeRuns',
       *   maxConcurrent,
       * );
       * if (!claimed) return; // already at limit; another caller won
       * ```
       */
      repo.registerMethod(
        'incrementIfBelow',
        async function (
          this: RepositoryInstance,
          id: string | ObjectId,
          field: string,
          ceiling: number,
          by: number = 1,
          options: Record<string, unknown> = {},
        ) {
          if (typeof ceiling !== 'number') {
            throw createError(400, 'incrementIfBelow ceiling must be a number');
          }
          if (typeof by !== 'number') {
            throw createError(400, 'incrementIfBelow `by` must be a number');
          }
          // Validate the caller-provided field path. The path lands inside
          // both the filter and the `$inc` update doc unescaped, so a
          // malicious / malformed value would let callers reach prototype
          // pollution targets (`__proto__`, `constructor`, `prototype`)
          // or inject Mongo operators by starting the segment with `$`.
          // Reject the obvious abuse vectors loudly.
          if (typeof field !== 'string' || field.length === 0) {
            throw createError(400, 'incrementIfBelow field must be a non-empty string');
          }
          for (const segment of field.split('.')) {
            if (segment.length === 0) {
              throw createError(400, `incrementIfBelow field has an empty segment ("${field}")`);
            }
            if (segment.startsWith('$')) {
              throw createError(
                400,
                `incrementIfBelow field segment cannot start with '$' ("${segment}") — Mongo would treat it as an operator`,
              );
            }
            if (segment === '__proto__' || segment === 'constructor' || segment === 'prototype') {
              throw createError(
                400,
                `incrementIfBelow field segment "${segment}" is reserved (prototype-pollution guard)`,
              );
            }
          }
          // Use findOneAndUpdate so the ceiling check + the $inc happen in
          // one wire-level CAS. Any other repo method that decomposes into
          // read-then-write would race.
          const idField = ((this as Record<string, unknown>).idField as string) || '_id';
          return this.findOneAndUpdate(
            { [idField]: id, [field]: { $lt: ceiling } },
            { $inc: { [field]: by } },
            { ...options, returnDocument: 'after' },
          );
        },
      );

      /**
       * Atomic update with multiple MongoDB operators in a single call
       *
       * Combines $inc, $set, $push, $pull, $addToSet, $unset, $setOnInsert, $min, $max, $mul, $rename
       * into one atomic database operation.
       *
       * @example
       * // Combine $inc + $set in one atomic call
       * await repo.atomicUpdate(id, {
       *   $inc: { views: 1, commentCount: 1 },
       *   $set: { lastActiveAt: new Date() }
       * });
       *
       * // Multiple operators: $inc + $set + $push
       * await repo.atomicUpdate(id, {
       *   $inc: { 'metrics.total': 1 },
       *   $set: { updatedAt: new Date() },
       *   $push: { history: { action: 'update', at: new Date() } }
       * });
       *
       * // $push with $each modifier
       * await repo.atomicUpdate(id, {
       *   $push: { tags: { $each: ['featured', 'popular'] } },
       *   $inc: { tagCount: 2 }
       * });
       *
       * // With arrayFilters for positional updates
       * await repo.atomicUpdate(id, {
       *   $set: { 'items.$[elem].quantity': 5 }
       * }, { arrayFilters: [{ 'elem._id': itemId }] });
       */
      repo.registerMethod(
        'atomicUpdate',
        async function (
          this: RepositoryInstance,
          id: string | ObjectId,
          operators: Record<string, Record<string, unknown>>,
          options: Record<string, unknown> = {},
        ) {
          // Validate that operators object contains valid MongoDB update operators
          const validOperators = new Set([
            '$inc',
            '$set',
            '$unset',
            '$push',
            '$pull',
            '$addToSet',
            '$pop',
            '$rename',
            '$min',
            '$max',
            '$mul',
            '$setOnInsert',
            '$bit',
            '$currentDate',
          ]);

          const keys = Object.keys(operators);
          if (keys.length === 0) {
            throw createError(400, 'atomicUpdate requires at least one operator');
          }

          for (const key of keys) {
            if (!validOperators.has(key)) {
              throw createError(
                400,
                `Invalid update operator: '${key}'. Valid operators: ${[...validOperators].join(', ')}`,
              );
            }
          }

          return this.update(id, operators, options);
        },
      );
    },
  };
}

/**
 * Type interface for repositories using mongoOperationsPlugin
 *
 * Use this interface to get TypeScript autocomplete and type safety
 * for the methods added by mongoOperationsPlugin.
 *
 * @example
 * ```typescript
 * import { Repository, mongoOperationsPlugin, methodRegistryPlugin } from '@classytic/mongokit';
 * import type { MongoOperationsMethods } from '@classytic/mongokit';
 *
 * // Without type safety (base is flexible)
 * class ProductRepo extends Repository<IProduct> {
 *   // Can add anything - fully flexible
 * }
 *
 * // With type safety for plugin methods
 * class ProductRepo extends Repository<IProduct> implements MongoOperationsMethods<IProduct> {
 *   // TypeScript knows about upsert, increment, decrement, etc.
 * }
 *
 * const repo = new ProductRepo(ProductModel, [
 *   methodRegistryPlugin(),
 *   mongoOperationsPlugin(),
 * ]);
 *
 * // Now TypeScript provides autocomplete and type checking
 * await repo.increment(productId, 'views', 1);
 * await repo.upsert({ sku: 'ABC' }, { name: 'Product' });
 * ```
 */
export interface MongoOperationsMethods<TDoc> {
  /**
   * Update existing document or insert new one
   * @param query - Query to find document
   * @param data - Data to update or insert
   * @param options - Operation options (session, etc.)
   * @returns Created or updated document
   */
  upsert(
    query: Record<string, unknown>,
    data: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<TDoc>;

  /**
   * Atomically increment numeric field
   * @param id - Document ID
   * @param field - Field name to increment
   * @param value - Value to increment by (default: 1)
   * @param options - Operation options (session, etc.)
   * @returns Updated document
   */
  increment(
    id: string | ObjectId,
    field: string,
    value?: number,
    options?: Record<string, unknown>,
  ): Promise<TDoc>;

  /**
   * Atomically decrement numeric field
   * @param id - Document ID
   * @param field - Field name to decrement
   * @param value - Value to decrement by (default: 1)
   * @param options - Operation options (session, etc.)
   * @returns Updated document
   */
  decrement(
    id: string | ObjectId,
    field: string,
    value?: number,
    options?: Record<string, unknown>,
  ): Promise<TDoc>;

  /**
   * Push value to array field
   * @param id - Document ID
   * @param field - Array field name
   * @param value - Value to push
   * @param options - Operation options (session, etc.)
   * @returns Updated document
   */
  pushToArray(
    id: string | ObjectId,
    field: string,
    value: unknown,
    options?: Record<string, unknown>,
  ): Promise<TDoc>;

  /**
   * Remove value from array field
   * @param id - Document ID
   * @param field - Array field name
   * @param value - Value to remove
   * @param options - Operation options (session, etc.)
   * @returns Updated document
   */
  pullFromArray(
    id: string | ObjectId,
    field: string,
    value: unknown,
    options?: Record<string, unknown>,
  ): Promise<TDoc>;

  /**
   * Add value to array only if not already present (unique)
   * @param id - Document ID
   * @param field - Array field name
   * @param value - Value to add
   * @param options - Operation options (session, etc.)
   * @returns Updated document
   */
  addToSet(
    id: string | ObjectId,
    field: string,
    value: unknown,
    options?: Record<string, unknown>,
  ): Promise<TDoc>;

  /**
   * Set field value (alias for update with $set)
   * @param id - Document ID
   * @param field - Field name
   * @param value - Value to set
   * @param options - Operation options (session, etc.)
   * @returns Updated document
   */
  setField(
    id: string | ObjectId,
    field: string,
    value: unknown,
    options?: Record<string, unknown>,
  ): Promise<TDoc>;

  /**
   * Unset (remove) field from document
   * @param id - Document ID
   * @param fields - Field name or array of field names to remove
   * @param options - Operation options (session, etc.)
   * @returns Updated document
   */
  unsetField(
    id: string | ObjectId,
    fields: string | string[],
    options?: Record<string, unknown>,
  ): Promise<TDoc>;

  /**
   * Rename field in document
   * @param id - Document ID
   * @param oldName - Current field name
   * @param newName - New field name
   * @param options - Operation options (session, etc.)
   * @returns Updated document
   */
  renameField(
    id: string | ObjectId,
    oldName: string,
    newName: string,
    options?: Record<string, unknown>,
  ): Promise<TDoc>;

  /**
   * Multiply numeric field by value
   * @param id - Document ID
   * @param field - Field name
   * @param multiplier - Multiplier value
   * @param options - Operation options (session, etc.)
   * @returns Updated document
   */
  multiplyField(
    id: string | ObjectId,
    field: string,
    multiplier: number,
    options?: Record<string, unknown>,
  ): Promise<TDoc>;

  /**
   * Set field to minimum value (only if current value is greater)
   * @param id - Document ID
   * @param field - Field name
   * @param value - Minimum value
   * @param options - Operation options (session, etc.)
   * @returns Updated document
   */
  setMin(
    id: string | ObjectId,
    field: string,
    value: unknown,
    options?: Record<string, unknown>,
  ): Promise<TDoc>;

  /**
   * Set field to maximum value (only if current value is less)
   * @param id - Document ID
   * @param field - Field name
   * @param value - Maximum value
   * @param options - Operation options (session, etc.)
   * @returns Updated document
   */
  setMax(
    id: string | ObjectId,
    field: string,
    value: unknown,
    options?: Record<string, unknown>,
  ): Promise<TDoc>;

  /**
   * Atomic update with multiple MongoDB operators in a single call.
   * Combines $inc, $set, $push, $pull, $addToSet, $unset, $setOnInsert, etc.
   *
   * @param id - Document ID
   * @param operators - MongoDB update operators (e.g. { $inc: { views: 1 }, $set: { lastViewed: new Date() } })
   * @param options - Operation options (session, arrayFilters, etc.)
   * @returns Updated document
   *
   * @example
   * await repo.atomicUpdate(postId, {
   *   $inc: { reactionCount: -1 },
   *   $set: { lastActiveAt: new Date() },
   *   $push: { history: { action: 'unreact', at: new Date() } }
   * });
   */
  atomicUpdate(
    id: string | ObjectId,
    operators: Record<string, Record<string, unknown>>,
    options?: Record<string, unknown>,
  ): Promise<TDoc>;

  /**
   * Atomic conditional increment — increments the field only when it is
   * strictly below `ceiling`. Returns the updated document on success,
   * `null` when already at/above the ceiling.
   *
   * Single-round-trip CAS via `findOneAndUpdate({ _id, field: { $lt:
   * ceiling }}, { $inc: { field: by }})`. Use for per-document
   * concurrency limits, quotas, and capacity caps where a read-then-
   * write loop would race.
   *
   * @param id - Document ID
   * @param field - Numeric field to increment
   * @param ceiling - Increment only when the field is `< ceiling`
   * @param by - Increment delta (default `1`; pass negative to decrement-with-floor by inverting the predicate via the call site)
   * @param options - Operation options (session, etc.)
   * @returns The updated document, or `null` when at/above ceiling
   *
   * @example Per-tenant concurrency limit
   * ```ts
   * const claimed = await repo.incrementIfBelow(tenantId, 'activeRuns', 10);
   * if (!claimed) throw new ConcurrencyLimitExceeded();
   * try { await runWorkflow(); } finally {
   *   await repo.decrement(tenantId, 'activeRuns');
   * }
   * ```
   */
  incrementIfBelow(
    id: string | ObjectId,
    field: string,
    ceiling: number,
    by?: number,
    options?: Record<string, unknown>,
  ): Promise<TDoc | null>;
}
