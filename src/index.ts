/**
 * MongoKit - Event-driven repository pattern for MongoDB
 *
 * Production-grade MongoDB repositories with zero dependencies -
 * smart pagination, events, and plugins.
 *
 * @module @classytic/mongokit
 * @author Classytic (https://github.com/classytic)
 * @license MIT
 *
 * @example
 * ```typescript
 * import { createRepository } from '@classytic/mongokit';
 *
 * // Create repository with declarative config (plugins composed in the
 * // canonical safe order automatically)
 * const userRepo = createRepository(UserModel, {
 *   timestamps: true,
 *   softDelete: true,
 * });
 *
 * // Create
 * const user = await userRepo.create({ name: 'John', email: 'john@example.com' });
 *
 * // Read with pagination (auto-detects offset vs keyset)
 * const users = await userRepo.getAll({ page: 1, limit: 20 });
 *
 * // Keyset pagination for infinite scroll
 * const stream = await userRepo.getAll({ sort: { createdAt: -1 }, limit: 50 });
 * const nextStream = await userRepo.getAll({ after: stream.next, sort: { createdAt: -1 } });
 *
 * // Update
 * await userRepo.update(user._id, { name: 'John Doe' });
 *
 * // Delete
 * await userRepo.delete(user._id);
 * ```
 */

export {
  type CascadePurgeReferencesOptions,
  type CollectionRWLike,
  cascadePurgeReferences,
  type PurgeableRepoLike,
  type PurgeMode,
  type ReferencePurgeResult,
  type ReferenceRelation,
} from './actions/cascade-references.js';
// `createMany` rejects on a partial write and attaches a report of what
// landed. Consumers need to NAME that shape to act on it.
export {
  type CreateManyFailure,
  type CreateManyPartial,
  type CreateManyPartialError,
  isCreateManyPartialError,
} from './actions/create.js';
// Repo-core-owned types are NOT re-exported from this barrel by design.
// `OffsetPaginationResult` / `KeysetPaginationResult` /
// `AggregatePaginationResult` / `AnyPaginationResult` (formerly
// `PaginationResult`) live in `@classytic/repo-core/pagination`;
// `HttpError` lives in `@classytic/repo-core/errors`; `CrudSchemas` lives
// in `@classytic/repo-core/schema`. Two import paths for the same type
// would defeat the "single source of truth" migration that 3.12
// completed — consumers must import them from repo-core directly.
// See CHANGELOG 3.12.0 ("Breaking changes — type re-export removals").
// Actions (for advanced use cases - standalone utilities)
export * as actions from './actions/index.js';
export type { RetentionTenantPurgeOptions } from './actions/purge.js';
export type {
  CapabilityConnectionLike,
  CapabilityProbeOptions,
  CapabilityResolution,
  MongoRepoCapabilities,
  TransactionSupport,
} from './capabilities.js';
// Query primitives are NOT re-exported from the top-level barrel on purpose —
// that would defeat tree-shaking. Import them directly from their module:
//
//   import { parseGeoFilter } from '@classytic/mongokit/query/primitives/geo';
//   import { coerceFieldValue } from '@classytic/mongokit/query/primitives/coercion';
//   import { extractSchemaIndexes } from '@classytic/mongokit/query/primitives/indexes';
//
// See package.json `exports` for the available subpaths.
// Core exports
export {
  capabilitiesForSupport,
  classifyHelloReply,
  MONGOKIT_CAPABILITIES,
  probeMongoCapabilities,
  resetCapabilityProbeCache,
  resolveMongoCapabilities,
  resolveTransactionSupport,
  transactionResolutionOf,
} from './capabilities.js';
export type { AuditConfig, CreateRepositoryConfig } from './create-repository.js';
export { createRepository } from './create-repository.js';
// Filter compiler — exposed for hosts that want to reuse mongokit's
// bracket-syntax + Filter-IR → Mongo query translation in materialized
// aggregation hooks or custom routes (mirrors what arc's IR aggregation
// path uses internally so wire-shape stays consistent across both).
export { compileFilterToMongo } from './filter/compile.js';
/** The pagination index standard (docs/pagination.md): declare ESR + `_id` list indexes, build them at boot. */
export {
  type EnsureDeclaredIndexesOptions,
  type EnsureDeclaredIndexesReport,
  ensureDeclaredIndexes,
} from './indexes/ensure-indexes.js';
export {
  declareListIndexes,
  type IndexDirection,
  type ListIndexReport,
  type ListIndexSpec,
  listIndexSpecFrom,
  type RecommendedIndex,
  recommendListIndexes,
} from './indexes/list-indexes.js';
export {
  defineModels,
  type ExistingModelPolicy,
  type ModelBlueprint,
  type ModelSpec,
} from './model-blueprint.js';
export {
  type DefineModelOptions,
  defineModel,
  isModelRegistered,
  ModelCollisionError,
} from './model-registry.js';
export type { OperationDescriptor, PolicyKey } from './operations.js';
// Operation registry — single source of truth that classifies every
// repository operation. Custom plugin authors can drive their own
// op-iteration loops from this instead of maintaining parallel lists.
// Other repository kits (pgkit, prismakit, etc.) can ship the same
// registry shape so cross-driver plugins work identically.
export {
  ALL_OPERATIONS,
  MUTATING_OPERATIONS,
  OP_REGISTRY,
  operationsByPolicyKey,
  READ_OPERATIONS,
} from './operations.js';
/**
 * Deployment-wide pagination policy — the seam a kernel-composed host needs.
 * A host never constructs the repositories an engine builds, so without this
 * it cannot set `defaultCountStrategy` and inherits a `countDocuments` per
 * page on every list endpoint. See `pagination/defaults.ts`.
 */
export {
  configurePaginationDefaults,
  getPaginationDefaults,
  type PaginationDefaults,
  resetPaginationDefaults,
} from './pagination/defaults.js';
/** A repository as a repo-core `KeysetSource` for `mergeKeysetPages`. */
export { type KeysetSourceOptions, keysetSource } from './pagination/keyset-source.js';
export { type CountMemoKey, PaginationEngine } from './pagination/PaginationEngine.js';
/** Plan advisor: explain each list shape once and warn on COLLSCAN / in-memory SORT (dev by default). */
export {
  type PlanAdvice,
  type PlanAdvisorOptions,
  resetPlanAdvisor,
} from './pagination/plan-advisor.js';
/** Closed codes of the pagination guards (deep offset, invalid / out-of-scope cursor). */
export { PAGINATION_ERROR_CODES } from './pagination/utils/guards.js';
export type { SchemaIndexTuple } from './pagination/utils/index-hint.js';
export type { AggregateHelpersMethods } from './plugins/aggregate-helpers.plugin.js';
export { aggregateHelpersPlugin } from './plugins/aggregate-helpers.plugin.js';
export {
  type AppendOnlyPluginOptions,
  type AppendOnlyPurgeEvent,
  appendOnlyPlugin,
} from './plugins/append-only.plugin.js';
export { auditLogPlugin } from './plugins/audit-log.plugin.js';
export type {
  AuditEntry,
  AuditOperation,
  AuditQueryOptions,
  AuditQueryResult,
  AuditTrailMethods,
  AuditTrailMode,
  AuditTrailOptions,
  AuditTrailQueryOptions,
  EnsureAuditTrailReadyOptions,
} from './plugins/audit-trail.plugin.js';
export {
  AuditTrailQuery,
  auditTrailPlugin,
  ensureAuditTrailReady,
} from './plugins/audit-trail.plugin.js';
export type {
  BatchOperationsMethods,
  BulkWriteOptions,
  BulkWriteResult,
} from './plugins/batch-operations.plugin.js';
export { batchOperationsPlugin } from './plugins/batch-operations.plugin.js';
export {
  type CacheAdapter,
  type CacheOptions,
  cachePlugin,
  type RepositoryCacheHandle,
  type RepositoryCachePluginOptions,
} from './plugins/cache.plugin.js';
export { cascadePlugin } from './plugins/cascade.plugin.js';
export type {
  CustomIdOptions,
  DateSequentialIdOptions,
  IdGenerator,
  PeriodSequenceKeyOptions,
  PeriodSequenceOptions,
  PeriodSequenceResult,
  PrefixedIdOptions,
  SequenceCounter,
  SequenceCounterOptions,
  SequencePeriod,
  SequentialIdOptions,
} from './plugins/custom-id.plugin.js';
export {
  civilPeriodKey,
  createSequenceCounter,
  customIdPlugin,
  dateSequentialId,
  ensureSequenceAtLeast,
  getNextPeriodSequence,
  getNextSequence,
  periodCounterKey,
  prefixedId,
  readSequence,
  sequentialId,
} from './plugins/custom-id.plugin.js';
export type { ElasticSearchOptions } from './plugins/elastic.plugin.js';
export { elasticSearchPlugin } from './plugins/elastic.plugin.js';
// Plugins
export { fieldFilterPlugin } from './plugins/field-filter.plugin.js';
export type {
  IdempotencyClaim,
  IdempotencyStoreMethods,
  IdempotencyStorePluginOptions,
} from './plugins/idempotency-store.plugin.js';
export { idempotencyStorePlugin } from './plugins/idempotency-store.plugin.js';
export {
  type ImmutableClaimView,
  type ImmutablePurgeEvent,
  type ImmutablePurgeRequest,
  type ImmutableStatesPluginOptions,
  immutableStatesPlugin,
} from './plugins/immutable-states.plugin.js';
export type {
  LeaseMethods,
  LeasePendingFilter,
  LeasePluginOptions,
} from './plugins/lease.plugin.js';
export { leasePlugin } from './plugins/lease.plugin.js';
export { methodRegistryPlugin } from './plugins/method-registry.plugin.js';
export type { MongoOperationsMethods } from './plugins/mongo-operations.plugin.js';
export { mongoOperationsPlugin } from './plugins/mongo-operations.plugin.js';
export type { MultiTenantOptions } from './plugins/multi-tenant.plugin.js';
export { adminBypass, multiTenantPlugin } from './plugins/multi-tenant.plugin.js';
export {
  MONGOKIT_PLUGIN_NAMES,
  type MongoKitPluginName,
  type RepositoryPluginName,
} from './plugins/names.js';
export type {
  ObservabilityOptions,
  OperationMetric,
} from './plugins/observability.plugin.js';
export { observabilityPlugin } from './plugins/observability.plugin.js';
export {
  RETENTION_PURGE_ERROR_CODES,
  type RetentionPurgeEvent,
  type RetentionPurgeRequest,
} from './plugins/retention-purge.js';
// Prefix search (`searchMode: 'prefix'`): the write plugin, the backfill, and the pure
// text rules (also published alone, mongoose-free, as `@classytic/mongokit/search`).
export {
  type SearchKeysPluginOptions,
  searchKeysPlugin,
} from './plugins/search-keys.plugin.js';
export { type SlugPluginOptions, slugPlugin } from './plugins/slug.plugin.js';
export type { SoftDeleteMethods } from './plugins/soft-delete.plugin.js';
export { softDeletePlugin } from './plugins/soft-delete.plugin.js';
export type { SubdocumentMethods } from './plugins/subdocument.plugin.js';
export { subdocumentPlugin } from './plugins/subdocument.plugin.js';
export type { TenantContext, TenantStore } from './plugins/tenant-context.js';
export { createTenantContext } from './plugins/tenant-context.js';
export { timestampPlugin } from './plugins/timestamp.plugin.js';
export type { OperationType } from './plugins/validation-chain.plugin.js';
export {
  autoInject,
  blockIf,
  immutableField,
  requireField,
  uniqueField,
  validationChainPlugin,
} from './plugins/validation-chain.plugin.js';
// Query types
export type {
  // The AggregationBuilder-shaped sort spec — wider than `SortSpec` below
  // (accepts 'asc' | 'desc'), and in `AggregationBuilder.sort()`'s parameter
  // position, so hosts need to be able to name it.
  AggregationPlan,
  AggregationSortOrder,
  AggregationSortSpec,
  FieldType,
  FilterQuery,
  GroupSpec,
  LookupOptions,
  ParsedQuery,
  PopulateOption,
  ProjectionSpec,
  QueryParserOptions,
  QuerySchema,
  SchemaLike,
  SearchMode,
  SortSpec,
  VectorSearchOptions,
} from './query/index.js';
// Query utilities - Modern MongoDB query building
export {
  AggregationBuilder,
  LookupBuilder,
  QueryParser,
} from './query/index.js';
export {
  type GetAllParams,
  HOOK_PRIORITY,
  Repository,
  type TransitionMachine,
} from './Repository.js';
/** Join scoping: a joined collection is read under its own repository's policy (repository/join-scope.ts). */
export {
  type CollectionScopeRule,
  declareCollectionScope,
  JOIN_ERROR_CODES,
} from './repository/join-scope.js';
/** Time bound and concerns for every command, per repository and per deployment (repository/query-defaults.ts). */
export {
  type AggregateDefaults,
  assertQueryDefaultsConfigured,
  type CommandKind,
  configureAggregateDefaults,
  configureQueryDefaults,
  getQueryDefaults,
  type PerCallQueryOptions,
  QUERY_DEFAULTS_ERROR_CODES,
  type QueryDefaults,
  type ReadConcernLevel,
  type ResolvedQueryOptions,
  resetQueryDefaults,
  resolveQueryOptions,
  type WriteConcernSpec,
} from './repository/query-defaults.js';
export * from './search/index.js';
export {
  type RebuildSearchKeysOptions,
  type RebuildSearchKeysResult,
  rebuildSearchKeys,
  type SearchKeysSource,
} from './search/rebuild.js';
export type { SessionStarter } from './transaction.js';
export {
  batchTransaction,
  isTransactionUnsupported,
  runTransaction,
  supportsTransactions,
  TRANSACTION_ERROR_CODES,
  withTransaction,
} from './transaction.js';
// Types — core query/document primitives
export type {
  AnyDocument,
  AnyModel,
  ObjectId,
  PopulateSpec,
  ReadPreferenceType,
  SelectSpec,
  SortDirection,
} from './types/core.js';
// Types — per-operation option bags + cross-kit result envelopes
export type {
  AggregateCallOptions,
  AggregateOptions,
  CacheableOptions,
  CacheOperationOptions,
  ConvenientTransactionOptions,
  CreateOptions,
  DeleteResult,
  FindOneAndUpdateOptions,
  GetByIdsOptions,
  GroupResult,
  LookupPopulateOptions,
  LookupPopulateResult,
  MinMaxResult,
  OperationOptions,
  ReadOptions,
  SessionOptions,
  UpdateManyResult,
  UpdateOptions,
  WithTransactionOptions,
} from './types/operations.js';
// Types — pagination + cursor wire format
export type {
  AggregatePaginationOptions,
  BasePaginationOptions,
  CollationOptions,
  CountStrategy,
  CursorPayload,
  CursorSecret,
  DecodedCursor,
  KeysetCountExtras,
  KeysetPaginationOptions,
  MongokitPageExtras,
  OffsetPaginationOptions,
  PaginationConfig,
  ValueType,
} from './types/pagination.js';
// Types — bundled-plugin option shapes
export type {
  CascadeOptions,
  CascadeRelation,
  FieldPreset,
  Logger,
  SoftDeleteFilterMode,
  SoftDeleteOptions,
  SoftDeleteRepository,
  ValidationChainOptions,
  ValidatorDefinition,
} from './types/plugin-options.js';
// Types — repository contracts, plugin protocol, middleware, events
export type {
  AllPluginMethods,
  EventHandlers,
  EventPayload,
  EventPhase,
  HookMode,
  Middleware,
  MiddlewareContext,
  MinimalRepoView,
  Plugin,
  PluginFunction,
  PluginType,
  PrioritizedHook,
  RepositoryContext,
  RepositoryEvent,
  RepositoryInstance,
  RepositoryOperation,
  RepositoryOptions,
  RepositorySearchMode,
  UserContext,
  WithPlugins,
} from './types/repository.js';
// Types — utility types (modern TS patterns) + write-payload shapes
export type {
  CreateInput,
  DeepPartial,
  DocField,
  InferDocument,
  InferRawDoc,
  KeysOfType,
  MongoOperatorUpdate,
  NonNullableFields,
  PartialBy,
  RequiredBy,
  Strict,
  UpdatePatch,
  UpdateWithValidationResult,
} from './types/type-utils.js';
export type { CreateErrorOptions, ParseDuplicateKeyOptions } from './utils/error.js';
export {
  createError,
  DB_UNAVAILABLE_RETRY_AFTER_SECONDS,
  isDuplicateKeyError,
  isMongoUnavailableError,
  parseDuplicateKeyError,
  parseUnavailableError,
} from './utils/error.js';
// Utilities
export {
  createFieldPreset,
  filterResponseData,
  getFieldsForUser,
  getMongooseProjection,
} from './utils/field-selection.js';
export { idVariants } from './utils/id-resolution.js';
export type { LoggerConfig } from './utils/logger.js';
export { configureLogger } from './utils/logger.js';
export { createMemoryCache } from './utils/memory-cache.js';
// Schema builders — the mongoose-specific introspectors. Policy helpers
// (`getImmutableFields`, `validateUpdateBody`, etc.) are shipped by
// `@classytic/repo-core/schema` for cross-kit consistency.
export type { CrudSchemasFramework } from './utils/mongooseToJsonSchema.js';
export {
  buildCrudSchemasFromModel,
  buildCrudSchemasFromMongooseSchema,
} from './utils/mongooseToJsonSchema.js';
export { createOptionsExtractor, repoOptionsFromCtx, systemContext } from './utils/repo-options.js';
export {
  declareTenantContextKey,
  forwardScope,
  type RepoScope,
  tenantContextKeysOf,
} from './utils/scope.js';
export { toPlain } from './utils/to-plain.js';

// Re-export Repository as default
import { Repository } from './Repository.js';

export default Repository;
