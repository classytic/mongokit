/**
 * Mongoose Adapter — produces a framework-agnostic `DataAdapter<TDoc>`.
 *
 * Bridges a Mongoose `Model<TDoc>` + a repository implementing
 * `MinimalRepo<TDoc>` into the cross-framework `DataAdapter` contract from
 * `@classytic/repo-core/adapter`. Any HTTP framework that consumes that
 * contract (arc, custom hosts, future arc-next) can wire the result
 * straight into its resource layer.
 *
 * No framework peer-dep — this module imports only from
 * `@classytic/repo-core` and `mongoose`.
 */

import type {
  AdapterRepositoryInput,
  AdapterSchemaContext,
  AdapterValidationResult,
  DataAdapter,
  OpenApiSchemas,
  RepositoryLike,
  SchemaMetadata,
} from '@classytic/repo-core/adapter';
import { asRepositoryLike, isRepository } from '@classytic/repo-core/adapter';
import { matchesRecordFilter } from '@classytic/repo-core/filter';
import type { SchemaBuilderOptions, SchemaGenerator } from '@classytic/repo-core/schema';
import { mergeFieldRuleConstraints } from '@classytic/repo-core/schema';
import type { Model } from 'mongoose';
import { warn } from '../utils/logger.js';
import { buildCrudSchemasFromModel } from '../utils/mongooseToJsonSchema.js';
import { isMongooseModel, type MongooseSchemaType } from './types.js';

const REQUIRED_REPO_METHODS = ['getAll', 'getById', 'create', 'update', 'delete'] as const;

/**
 * A Mongoose document as a plain record, for anything that reads fields directly.
 *
 * Hydrated documents hold their values in `_doc` and surface them through prototype getters, so
 * `Object.hasOwn(doc, 'status')` is FALSE even though `doc.status` reads fine. Any consumer that
 * refuses to walk the prototype chain — as a prototype-pollution-safe field resolver must — sees
 * an empty document. See `matchesFilter` for what that cost us.
 *
 * `toObject` over `toJSON`: it keeps `ObjectId` and `Date` as values rather than stringifying
 * them, and callers here compare by type. Anything already plain (a `.lean()` result, a POJO) is
 * returned untouched, and a `toObject` that throws degrades to the original rather than taking
 * the caller down.
 */
function toPlainRecord(item: unknown): unknown {
  if (item === null || typeof item !== 'object') return item;
  const maybe = item as { toObject?: unknown };
  if (typeof maybe.toObject !== 'function') return item;
  try {
    return (maybe.toObject as () => unknown)();
  } catch {
    return item;
  }
}

/** The schema surface `selectFalsePaths` walks; duck-typed so a second mongoose copy still matches. */
interface WalkableSchema {
  eachPath(fn: (path: string, type: unknown) => void): unknown;
}

function isWalkableSchema(value: unknown): value is WalkableSchema {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { eachPath?: unknown }).eachPath === 'function'
  );
}

/** Every `select: false` path under `schema`; a hidden path's children are not listed again. */
function selectFalsePaths(schema: unknown, prefix: string): string[] {
  if (!isWalkableSchema(schema)) return [];
  const out: string[] = [];
  schema.eachPath((path, type) => {
    const t = type as { options?: { select?: unknown }; selected?: unknown; schema?: unknown };
    if (t.options?.select === false || t.selected === false) {
      out.push(prefix + path);
      return;
    }
    // Single-nested and array subdocuments carry their own schema.
    out.push(...selectFalsePaths(t.schema, `${prefix}${path}.`));
  });
  return out;
}

function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  const t = typeof value;
  if (t !== 'object' && t !== 'function') return t;
  const ctor = (value as { constructor?: { name?: string } }).constructor?.name;
  return ctor && ctor !== 'Object' ? `${t} (${ctor})` : t;
}

function formatInvalidModelError(model: unknown): string {
  const got = describeValue(model);
  const looksLikeSchema =
    typeof model === 'object' && model !== null && 'paths' in (model as object);
  const hint = looksLikeSchema
    ? "Got a Schema — pass the value returned by mongoose.model('Name', schema), not the schema itself."
    : "Pass the value returned by mongoose.model('Name', schema).";

  return [
    'MongooseAdapter: invalid `model` — expected a Mongoose Model.',
    `Got: ${got}`,
    hint,
    '',
    'Example:',
    "  import { Repository, createMongooseAdapter } from '@classytic/mongokit';",
    "  const ProductModel = mongoose.model('Product', schema);",
    '  const adapter = createMongooseAdapter({',
    '    model: ProductModel,',
    '    repository: new Repository(ProductModel),',
    '  });',
  ].join('\n');
}

function formatInvalidRepositoryError(repository: unknown, model: unknown): string {
  const passedTheModel =
    repository != null && typeof repository === 'object' && repository === model;
  const looksLikeMongooseModel = isMongooseModel(repository);

  const missing =
    repository && typeof repository === 'object'
      ? REQUIRED_REPO_METHODS.filter(
          (m) => typeof (repository as Record<string, unknown>)[m] !== 'function',
        )
      : [...REQUIRED_REPO_METHODS];

  const cause = passedTheModel
    ? 'Got the same Mongoose Model that was passed as `model` — a Model is not a Repository.'
    : looksLikeMongooseModel
      ? 'Got a Mongoose Model — wrap it in a Repository first.'
      : `Got: ${describeValue(repository)}` +
        (missing.length && missing.length < REQUIRED_REPO_METHODS.length
          ? ` (missing method${missing.length === 1 ? '' : 's'}: ${missing.join(', ')})`
          : '');

  return [
    'MongooseAdapter: invalid `repository` — expected a Repository instance',
    `(or any object implementing ${REQUIRED_REPO_METHODS.join(', ')}).`,
    cause,
    '',
    'Fix: pass `new Repository(model)` from @classytic/mongokit.',
    '',
    'Example:',
    "  import { Repository, createMongooseAdapter } from '@classytic/mongokit';",
    '  const adapter = createMongooseAdapter({',
    '    model: ProductModel,',
    '    repository: new Repository(ProductModel),',
    '  });',
  ].join('\n');
}

/**
 * Options for creating a Mongoose adapter.
 *
 * `TDoc` is auto-inferred from the Mongoose model — no explicit type
 * needed in most call sites.
 */
/**
 * The model and the repository must name the SAME collection.
 *
 * Decoupling their document types (so a lean repository pairs with a hydrated
 * schema-inferred model) removes the static cross-check that `Model<TDoc>` +
 * `AdapterRepositoryInput<TDoc>` gave. This restores it where it can actually be
 * decided — at construction, against `Repository.Model`, which every kit-native
 * repository carries. It is strictly stronger than the type was: two different
 * collections sharing a document shape were always statically indistinguishable.
 *
 * Silent when the repository does not expose a model (a BYO/mock repository) —
 * absence of an answer is not a negative answer, and refusing there would break
 * every legitimate custom repository.
 */
function assertModelMatchesRepository(model: { modelName: string }, repository: unknown): void {
  const repoModel = (repository as { Model?: { modelName?: unknown } } | null)?.Model;
  const repoModelName = typeof repoModel?.modelName === 'string' ? repoModel.modelName : undefined;
  if (repoModelName === undefined || repoModelName === model.modelName) return;

  throw new TypeError(
    [
      `MongooseAdapter: model/repository mismatch — model is '${model.modelName}' but the ` +
        `repository is bound to '${repoModelName}'.`,
      '',
      'The adapter reads schema metadata from the MODEL (arc infers a missing',
      '`tenantField` from it) and reads/writes through the REPOSITORY. Mismatched,',
      'the tenant probe answers about the wrong collection and queries are either',
      'filtered to zero rows or left unscoped — neither of which errors.',
      '',
      'Fix: pass the model that repository was constructed with.',
    ].join('\n'),
  );
}

export interface MongooseAdapterOptions<TDoc = unknown, TModelDoc = unknown> {
  /**
   * The Mongoose model. Still a real `Model`, so a Schema or a hand-built
   * object literal is a COMPILE error — but its document type is INDEPENDENT of
   * `TDoc`.
   *
   * `Model<T>` is invariant in `T`, so `Model<TDoc>` here forced every caller
   * whose repository speaks a lean entity (string ids) while its schema-inferred
   * model carries hydrated documents to cast: the two describe one collection
   * and can never unify. The adapter reads the model for `modelName` and
   * `.schema.paths` metadata only, never for document typing.
   *
   * Decoupling the two parameters removes a static check, so the constructor
   * restores it at RUNTIME by comparing this model against the one the
   * repository owns — see `assertModelMatchesRepository`. That check is
   * strictly stronger: it also rejects two DIFFERENT collections that happen to
   * share a document shape, which no type could distinguish.
   */
  model: Model<TModelDoc>;
  /**
   * Repository implementing CRUD operations.
   *
   * Typed as `AdapterRepositoryInput<TDoc>` (permissive structural shape)
   * so kit-native repository classes plug in directly. See
   * `AdapterRepositoryInput` JSDoc in `@classytic/repo-core/adapter` for
   * why the wider input exists at the boundary.
   */
  repository: AdapterRepositoryInput<TDoc>;
  /**
   * Schema generator for OpenAPI / introspection docs.
   *
   * **Defaults to mongokit's own `buildCrudSchemasFromModel`** (3.21) — the
   * canonical Mongoose→JSON-Schema generator ships in this package, so
   * omitting the option now means "use it" rather than "no schemas". An
   * audit of a 68-resource production host found 28 adapters that omitted
   * it by accident and silently shipped `null` OpenAPI bodies + empty MCP
   * tool schemas — correct-by-default closes that failure class.
   *
   * Pass `false` to opt OUT of schema generation entirely (`generateSchemas`
   * returns `null`, hosts fall back to permissive bodies). Pass your own
   * `SchemaGenerator` to replace the default.
   *
   * **Model type is intentionally `Model<unknown>`, not `Model<TDoc>`**:
   * schema generators introspect `.schema.paths` — they read metadata,
   * not document types. Typing as `Model<TDoc>` would force every host
   * to cast `m as unknown as Model<unknown>` when handing the model to
   * `buildCrudSchemasFromModel`, because `Model<T>` is invariant in T.
   * Widening here at the callback boundary trades one documented internal
   * cast for zero host-side casts.
   *
   * @example
   * ```ts
   * // Default — full OpenAPI/MCP schemas, zero config:
   * createMongooseAdapter({ model: ProductModel, repository: productRepository });
   *
   * // Explicit opt-out (permissive bodies, no generated schemas):
   * createMongooseAdapter({ model, repository, schemaGenerator: false });
   * ```
   */
  schemaGenerator?: SchemaGenerator<Model<unknown>> | false;
}

/**
 * Mongoose data adapter — implements the `DataAdapter<TDoc>` contract from
 * `@classytic/repo-core/adapter`.
 */
export class MongooseAdapter<TDoc = unknown, TModelDoc = unknown> implements DataAdapter<TDoc> {
  readonly type = 'mongoose' as const;
  readonly name: string;
  /**
   * The model as given. Its document type is NOT `TDoc` — a lean repository
   * legitimately pairs with a hydrated schema-inferred model, so claiming
   * `Model<TDoc>` here was an assertion the code could not honour. Read it for
   * `modelName` and `.schema`; narrow it yourself if you need document typing.
   */
  readonly model: Model<unknown>;
  readonly repository: RepositoryLike<TDoc>;
  // Stored as the canonical `SchemaGenerator<Model<unknown>>` from
  // `@classytic/repo-core/schema` so `buildCrudSchemasFromModel` plugs in
  // directly without glue. The internal call site in `generateSchemas`
  // widens `this.model` to `Model<unknown>` once when invoking — the one
  // documented cast that lets every host stop eating one each.
  private readonly schemaGenerator?: SchemaGenerator<Model<unknown>>;

  constructor(options: MongooseAdapterOptions<TDoc, TModelDoc>) {
    if (!isMongooseModel(options.model)) {
      throw new TypeError(formatInvalidModelError(options.model));
    }

    if (!isRepository(options.repository)) {
      throw new TypeError(formatInvalidRepositoryError(options.repository, options.model));
    }

    assertModelMatchesRepository(options.model, options.repository);

    // The model's document type is deliberately independent of `TDoc` (see
    // `MongooseAdapterOptions.model`). Erasing only the document generic —
    // `Model<T>` is invariant, so no direct assignment exists — keeps the field
    // honest without claiming a `Model<TDoc>` the code cannot honour.
    this.model = options.model as unknown as Model<unknown>;
    // Single documented widening from the permissive boundary input to the
    // strict internal view — see `AdapterRepositoryInput` JSDoc.
    this.repository = asRepositoryLike<TDoc>(options.repository);
    // Correct-by-default: omitted → mongokit's own generator; `false` →
    // explicit opt-out (generateSchemas returns null).
    this.schemaGenerator =
      options.schemaGenerator === false
        ? undefined
        : (options.schemaGenerator ?? buildCrudSchemasFromModel);
    this.name = `MongooseAdapter<${options.model.modelName}>`;
  }

  /**
   * Lightweight path-existence check for hosts that infer absent fields
   * (e.g. arc's `defineResource()` infers `tenantField: false` when the
   * configured tenant field doesn't exist on the model). Reads
   * `model.schema.paths[name]` directly — no allocation, no metadata walk.
   */
  hasFieldPath(name: string): boolean {
    return Boolean(this.model.schema?.paths?.[name]);
  }

  /**
   * Paths a default read omits: `select: false` on the schema, dotted for nested and subdocument
   * paths. A host strips them from every response, because a document a write returns (`save()`,
   * `insertMany`) still carries them. Test: `tests/unit/adapter-hidden-field-paths.test.ts`.
   */
  hiddenFieldPaths(): string[] {
    return selectFalsePaths(this.model.schema, '');
  }

  /**
   * Get schema metadata from a Mongoose model.
   */
  getSchemaMetadata(): SchemaMetadata {
    const schema = this.model.schema;
    const paths = schema.paths;
    const fields: SchemaMetadata['fields'] = {};

    for (const [fieldName, schemaType] of Object.entries(paths)) {
      if (fieldName.startsWith('_') && fieldName !== '_id') continue;

      // Mongoose >=9.8.1 types `Model.schema` properly (it resolved to `any`
      // before — mongoose#16402/"keep `Model.schema` typed when `TSchema` is
      // omitted"), so `schemaType` now arrives as a real `SchemaType`. That
      // class has no `[key: string]: unknown` index signature, so casting it to
      // `MongooseSchemaType` is a TS2352 error rather than the silent no-op it
      // used to be. Read the three fields we actually need through a narrow
      // structural view: `instance` / `isRequired` / `options` are present on
      // every mongoose version, typed or `any`, so this needs no cast at all.
      const typeInfo: Pick<MongooseSchemaType, 'instance' | 'isRequired' | 'options'> = schemaType;
      const mongooseType = typeInfo.instance || 'Mixed';

      const typeMap: Record<
        string,
        'string' | 'number' | 'boolean' | 'date' | 'object' | 'array' | 'objectId' | 'enum'
      > = {
        String: 'string',
        Number: 'number',
        Boolean: 'boolean',
        Date: 'date',
        ObjectID: 'objectId',
        ObjectId: 'objectId',
        Array: 'array',
        Mixed: 'object',
        Buffer: 'object',
        Embedded: 'object',
      };

      fields[fieldName] = {
        type: typeMap[mongooseType] ?? 'object',
        required: !!typeInfo.isRequired,
        ref: typeInfo.options?.ref,
      };
    }

    return {
      name: this.model.modelName,
      fields,
      relations: this.extractRelations(paths),
    };
  }

  /**
   * Generate OpenAPI-shaped schemas from the model.
   *
   * Delegates to the `schemaGenerator` callback supplied at construction.
   * Returns `null` when no callback is configured — hosts treat that as
   * "no schemas available" and skip OpenAPI generation for the resource.
   *
   * Most call sites pass mongokit's own `buildCrudSchemasFromModel`:
   *
   * ```ts
   * createMongooseAdapter({
   *   model,
   *   repository,
   *   schemaGenerator: buildCrudSchemasFromModel,
   * });
   * ```
   */
  generateSchemas(
    schemaOptions?: SchemaBuilderOptions,
    context?: AdapterSchemaContext,
  ): OpenApiSchemas | Record<string, unknown> | null {
    if (!this.schemaGenerator) return null;
    try {
      // `Model<T>` is invariant in T — we widen via `unknown` at this
      // single call boundary so hosts pass `buildCrudSchemasFromModel`
      // without a cast. See `MongooseAdapterOptions.schemaGenerator`.
      const generated = this.schemaGenerator(
        this.model as unknown as Model<unknown>,
        schemaOptions,
        context,
      ) as unknown as OpenApiSchemas | Record<string, unknown>;
      // Layer portable `fieldRules` constraints onto the kit-emitted
      // property schemas (nullable, enum-with-null, minLength, ...).
      mergeFieldRuleConstraints(generated, schemaOptions);
      return generated;
    } catch (err) {
      // A field rule no consumer can apply (repo-core `NestedFieldRuleError`) is a configuration
      // error: skipping the schema would also drop the body validation it sat beside.
      if ((err as { code?: string } | null)?.code === 'repo_core.field_rule.nested_path') throw err;
      // Schema generation is best-effort — never bubble up to the host's
      // request path — but a silent failure leaves consumers staring at
      // a missing resource in OpenAPI with no diagnostic. Emit a `warn`
      // through the configurable logger so misconfigured generators
      // surface during dev / boot, while production hosts can still
      // route the message into their own logging stack via
      // `configureLogger({ warn: ... })`.
      const message = err instanceof Error ? err.message : String(err);
      warn(
        `[MongooseAdapter:${this.model.modelName}] schemaGenerator threw — schema generation skipped: ${message}`,
      );
      return null;
    }
  }

  /**
   * Default `validate` — kits typically override or hosts skip this since
   * Mongoose enforces validation at save time. Provided for adapter-
   * contract completeness so consumers that branch on `adapter.validate`
   * find a no-op success path.
   */
  validate(_data: unknown): AdapterValidationResult {
    return { valid: true };
  }

  /**
   * In-memory matcher for the `DataAdapter.matchesFilter` seam. Hosts
   * (arc's `AccessControl.validateItemAccess`, the realtime change feed)
   * validate an already-fetched document against arc's Mongo-shaped
   * `_policyFilters` (`{ ownerId }`, `{ $or: [...] }`, `{ _id: { $in } }`,
   * `{ organizationId }`) WITHOUT a DB round-trip. Without this, arc falls
   * back to its flat-equality helper and operator-shaped filters become
   * unenforceable in-process (`requireGrant` list resolutions → fail-closed
   * 501 on realtime). Delegates to repo-core's canonical
   * `matchesRecordFilter` — one shared contract/IR across every kit; its
   * evaluator is id-coercion aware so a Mongo `ObjectId` `_id` matches its
   * string form. Arrow field: keeps its binding when passed by reference.
   *
   * The document is flattened to a plain record FIRST, and that step is the
   * whole reason this is not a one-liner. The evaluator resolves field paths
   * with `Object.hasOwn`, own-properties-only and deliberately so: it must not
   * walk a prototype chain, or a crafted `{ 'constructor.x': … }` policy filter
   * could match an inherited member. A HYDRATED Mongoose document keeps its
   * values in `_doc` and exposes them through prototype getters, so it has no
   * own `status`, no own `organizationId` — every path resolves to absent and
   * the filter matches NOTHING. Fail-closed, so it does not leak; it denies.
   *
   * That turned any policy at all into a blanket 404 on every non-compound
   * fetch (`getBySlug`, cache revalidation, the realtime feed) while the same
   * policy worked perfectly on list/get, which filter at the DB. The asymmetry
   * is what made it so hard to see: a resource reads fine until the day someone
   * gives it a row-level policy, and then one route starts lying.
   *
   * Knowing that a Mongoose document is not a plain record is the MONGO kit's
   * job, not the dialect-agnostic evaluator's, so the normalisation lives here.
   * `toObject` rather than `toJSON`: it preserves `ObjectId` and `Date` values,
   * which the evaluator compares by type. A `.lean()` result is already plain
   * and passes through untouched.
   */
  readonly matchesFilter = (item: unknown, filters: Record<string, unknown>): boolean =>
    matchesRecordFilter(toPlainRecord(item), filters);

  /**
   * No-op — mongokit's per-call resources (`watch()` change streams,
   * `cursor()` iterators) are released by their own `AbortSignal` /
   * end-of-iteration, so the adapter holds nothing long-lived. Provided
   * so hosts can call `adapter.close()` uniformly across every kit. Per
   * the `DataAdapter.close` ownership rule the host owns the mongoose
   * connection (`mongoose.connect(...)`) and closes it itself.
   */
  async close(): Promise<void> {
    // Nothing kit-owned to release.
  }

  /**
   * Extract relation metadata from Mongoose ref paths.
   *
   * Cardinality rules:
   *   - `field: { type: ObjectId, ref }`  → one-to-one (single ref)
   *   - `field: [{ type: ObjectId, ref }]` → one-to-many (array of refs)
   *
   * Mongoose surfaces array paths with `instance === 'Array'` and a
   * `caster` SchemaType holding the element-side metadata (including the
   * `ref` and inner instance). Reading the caster lets us distinguish
   * one-to-many from a scalar-array path that just happens to declare
   * something else. Pre-3.12.x this method always returned `'one-to-one'`
   * regardless of cardinality — wrong metadata for OpenAPI / docs hosts.
   */
  private extractRelations(paths: Record<string, unknown>): SchemaMetadata['relations'] {
    const relations: Record<
      string,
      {
        type: 'one-to-one' | 'one-to-many' | 'many-to-many';
        target: string;
        foreignKey?: string;
      }
    > = {};

    for (const [fieldName, schemaType] of Object.entries(paths)) {
      // Mongoose 9 surfaces array-element metadata under
      // `embeddedSchemaType` for `[{ type: ObjectId, ref }]` and
      // `{ type: [ObjectId], ref }` alike. Older mongoose versions used
      // `caster` for the same role — read either to stay
      // version-resilient.
      const path = schemaType as MongooseSchemaType & {
        instance?: string;
        caster?: MongooseSchemaType;
        embeddedSchemaType?: MongooseSchemaType;
      };

      // 1. Array-of-refs → one-to-many. The element-side `ref` lives
      //    on `embeddedSchemaType` (or `caster` on older mongoose).
      if (path.instance === 'Array') {
        const elementRef =
          path.embeddedSchemaType?.options?.ref ?? path.caster?.options?.ref ?? path.options?.ref;
        if (elementRef) {
          relations[fieldName] = {
            type: 'one-to-many',
            target: elementRef,
            foreignKey: fieldName,
          };
        }
        continue;
      }

      // 2. Scalar ref → one-to-one.
      const ref = path.options?.ref;
      if (ref) {
        relations[fieldName] = {
          type: 'one-to-one',
          target: ref,
          foreignKey: fieldName,
        };
      }
    }

    return Object.keys(relations).length > 0 ? relations : undefined;
  }
}

/**
 * Create a Mongoose adapter — produces a framework-agnostic
 * `DataAdapter<TDoc>` that any host consuming
 * `@classytic/repo-core/adapter` can wire in.
 *
 * Two call shapes:
 *
 * ```ts
 * // Object form (explicit)
 * const adapter = createMongooseAdapter({
 *   model: ProductModel,
 *   repository: productRepository,
 *   schemaGenerator: buildCrudSchemasFromModel,
 * });
 *
 * // Shorthand form (2-arg) — most common path
 * const adapter = createMongooseAdapter(ProductModel, productRepository);
 * ```
 */
export function createMongooseAdapter<TDoc = unknown, TModelDoc = unknown>(
  model: Model<TModelDoc>,
  repository: AdapterRepositoryInput<TDoc>,
): DataAdapter<TDoc>;
export function createMongooseAdapter<TDoc = unknown, TModelDoc = unknown>(
  options: MongooseAdapterOptions<TDoc, TModelDoc>,
): DataAdapter<TDoc>;
export function createMongooseAdapter<TDoc = unknown, TModelDoc = unknown>(
  modelOrOptions: Model<TModelDoc> | MongooseAdapterOptions<TDoc, TModelDoc>,
  repository?: AdapterRepositoryInput<TDoc>,
): DataAdapter<TDoc> {
  if (isMongooseModel(modelOrOptions)) {
    if (!repository) {
      throw new TypeError(
        [
          'createMongooseAdapter: `repository` argument is required.',
          '',
          'Fix: pass `new Repository(model)` from @classytic/mongokit.',
          '',
          'Example:',
          "  import { Repository, createMongooseAdapter } from '@classytic/mongokit';",
          '  const adapter = createMongooseAdapter(ProductModel, new Repository(ProductModel));',
        ].join('\n'),
      );
    }
    // `isMongooseModel` narrowed the union to the model arm; its own generic
    // parameters are not inferable through the guard, so name them here.
    return new MongooseAdapter<TDoc, TModelDoc>({
      model: modelOrOptions as Model<TModelDoc>,
      repository,
    });
  }
  return new MongooseAdapter<TDoc, TModelDoc>(
    modelOrOptions as MongooseAdapterOptions<TDoc, TModelDoc>,
  );
}
