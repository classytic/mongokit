/**
 * Better Auth × Mongoose overlay.
 *
 * Better Auth owns writes to its own collections (`user`, `organization`,
 * `member`, `invitation`, `session`, `account`, `verification`, ...) via
 * its own driver — typically `@better-auth/mongo-adapter` (mongodb v7).
 * This module gives you a *read-side* overlay for those collections so
 * arc / any host that consumes `DataAdapter<TDoc>` from
 * `@classytic/repo-core/adapter` can expose them as fully-featured
 * resources — pagination, query parser, filters, sort, OpenAPI, audit,
 * permissions, multi-tenant scope — without re-implementing CRUD.
 *
 * **API symmetry with `@classytic/sqlitekit/better-auth`** — both kits
 * expose `createBetterAuthOverlay({ auth, db, collection })` (db is
 * mongoose vs Drizzle). Both are async because they read BA's resolved
 * schema (`auth.$context.tables`) at boot — picks up `additionalFields`,
 * `modelName` overrides, and plugin schema additions automatically.
 *
 * @example
 * ```ts
 * import mongoose from 'mongoose';
 * import { betterAuth } from 'better-auth';
 * import { mongodbAdapter } from '@better-auth/mongo-adapter';
 * import { organization } from 'better-auth/plugins/organization';
 * import {
 *   createBetterAuthOverlay,
 *   registerBetterAuthStubs,
 * } from '@classytic/mongokit/better-auth';
 *
 * const auth = betterAuth({
 *   database: mongodbAdapter(mongoose.connection.getClient().db()),
 *   plugins: [organization()],
 * });
 *
 * // Bulk-register stubs so populate('user'), ref: 'organization' work app-wide.
 * registerBetterAuthStubs(mongoose, { plugins: ['organization'] });
 *
 * // Per-resource overlay — async because we await BA's schema. Resolves once at boot.
 * const orgAdapter = await createBetterAuthOverlay({
 *   auth,
 *   mongoose,
 *   collection: 'organization',
 * });
 *
 * defineResource({
 *   name: 'organization',
 *   adapter: orgAdapter,
 *   permissions: { list: requireAuth(), create: requireOrgRole('admin') },
 * });
 * ```
 */

/** Index declared on an overlay call — compared against an existing schema on reuse. */
type OverlayIndex = { fields: Record<string, 1 | -1>; options?: Record<string, unknown> };

/**
 * Field key with ORDER PRESERVED — a compound index is identified by its key sequence.
 * `{ organizationId: 1, createdAt: -1 }` is a DIFFERENT index from `{ createdAt: -1, organizationId: 1 }`
 * (they serve different queries), so sorting the keys here would wrongly equate them.
 */
function indexFieldsKey(fields: Record<string, unknown>): string {
  return Object.entries(fields)
    .map(([k, v]) => `${k}:${String(v)}`)
    .join(',');
}

/** Deterministic canonical form (sorted object keys, recursive) for value equality. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return Object.keys(obj)
      .sort()
      .reduce<Record<string, unknown>>((acc, k) => {
        acc[k] = canonical(obj[k]);
        return acc;
      }, {});
  }
  return value;
}

/**
 * Is every DECLARED option satisfied by the existing index's options? A subset check, not
 * equality: Mongoose augments stored index options with defaults (e.g. `background`), so the
 * existing side legitimately carries extra keys. We require each declared key to deep-equal the
 * existing value — covering ALL declared options (unique, sparse, expireAfterSeconds, collation,
 * name, weights, default_language, partialFilterExpression, …) with no hand-maintained subset.
 */
function declaredOptionsSatisfied(
  declared: Record<string, unknown> = {},
  existing: Record<string, unknown> = {},
): boolean {
  for (const [key, value] of Object.entries(declared)) {
    if (JSON.stringify(canonical(value)) !== JSON.stringify(canonical(existing[key]))) return false;
  }
  return true;
}

/** Which declared indexes are NOT already present on the existing model's schema. */
function missingIndexesOn(
  existing: { schema?: unknown } | undefined,
  declared: readonly OverlayIndex[],
): OverlayIndex[] {
  if (declared.length === 0) return [];
  const schema = existing?.schema as
    | { indexes?: () => Array<[Record<string, unknown>, Record<string, unknown>]> }
    | undefined;
  const existingIndexes = schema?.indexes?.() ?? [];
  return declared.filter(
    (d) =>
      !existingIndexes.some(
        ([fields, options]) =>
          indexFieldsKey(fields) === indexFieldsKey(d.fields) &&
          declaredOptionsSatisfied(d.options ?? {}, options ?? {}),
      ),
  );
}

import type { DataAdapter, RepositoryLike } from '@classytic/repo-core/adapter';
import {
  type BetterAuthPluginKey,
  pluralizeBetterAuthCollection,
  resolveBetterAuthCollections,
} from '@classytic/repo-core/better-auth';
import { asReadOnlyRepo } from '@classytic/repo-core/repository';
import { createMongooseAdapter } from '../adapter/index.js';
import { type CollectionLister, collectionExists } from '../indexes/collection-exists.js';
import { Repository } from '../Repository.js';

// Re-export the registry types so callers don't need a second import line.
export type { BetterAuthPluginKey } from '@classytic/repo-core/better-auth';

/**
 * Minimal structural type for the Mongoose surface this module touches.
 * Declared structurally so the file has zero runtime `import` of mongoose —
 * mongoose stays a peer dep and is never bundled with mongokit.
 */
export interface MongooseLike {
  models: Record<string, unknown>;
  Schema: new (
    definition?: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => MongooseSchemaLike;
  model: (name: string, schema?: unknown) => MongooseModelLike;
}

interface MongooseSchemaLike {
  index(fields: Record<string, 1 | -1>, options?: Record<string, unknown>): MongooseSchemaLike;
}

interface MongooseModelLike {
  modelName: string;
  schema: { paths: Record<string, unknown> };
}

/**
 * Minimal structural type for a `betterAuth()` instance. We only need
 * `$context` (resolved tables map). Avoids a runtime peer dep on
 * `better-auth` from this module — declared as an *optional* peer in
 * package.json for hosts that import this subpath.
 */
export interface BetterAuthInstance {
  $context:
    | Promise<{ tables: Record<string, BATableConfig> }>
    | { tables: Record<string, BATableConfig> };
}

interface BATableConfig {
  modelName: string;
  fields?: unknown;
}

// ============================================================================
// registerBetterAuthStubs — bulk stub registration for populate() resolution
// ============================================================================

/**
 * How Better Auth's `_id` values are stored, so mongoose casts queries the same way.
 *
 * - `'objectid'` (DEFAULT) — BA's mongo adapter generating its own ids writes
 *   real ObjectIds. Mongoose's default `_id` SchemaType casts a hex string to
 *   ObjectId, which is what makes `findById`, `_id` filters and `populate`
 *   resolve.
 * - `'string'` — the host overrode `advanced.database.generateId` (commonly to
 *   `randomBytes(12).toString('hex')`, which AVOIDS a cross-driver ObjectId
 *   `instanceof` failure). BA then stores those ids as STRINGS.
 *
 * Getting this wrong fails in the quiet direction, in BOTH directions: an
 * ObjectId-typed schema over string ids casts every lookup to an ObjectId that
 * matches nothing, so `getById` 404s and `populate` yields null — no error, no
 * log. Measured on a real deployment: `GET /me`, `GET /users/:id` and
 * `GET /branches/code/:code` all 404'd for rows that existed.
 *
 * - `'uuid'` - the host set `advanced.database.generateId: 'uuid'`. BA then stores real BSON UUIDs
 *   (not strings), and the schema needs the UUID SchemaType so a string id is cast to one.
 *
 * There is no safe default that covers all three, which is why this is an explicit
 * option rather than a guess: read `typeof doc._id` from a live row.
 */
export type BetterAuthIdType = 'objectid' | 'string' | 'uuid';

/** The `_id` path for a stub/overlay schema, or `{}` to inherit mongoose's ObjectId default. */
function idPath(idType: BetterAuthIdType | undefined): Record<string, unknown> {
  if (idType === 'string') return { _id: { type: String } };
  if (idType === 'uuid') return { _id: { type: 'UUID' } };
  return {};
}

export interface RegisterBetterAuthStubsOptions {
  /** Plugin sets to include. `core` is always implied. */
  plugins?: BetterAuthPluginKey[];
  /** How BA stores `_id` — see {@link BetterAuthIdType}. Default `'objectid'`. */
  idType?: BetterAuthIdType;
  /** Additional collection names beyond the plugin set. */
  extraCollections?: string[];
  /** Mirror BA's `usePlural` flag — appends `s` to every collection name. */
  usePlural?: boolean;
  /** Per-collection model name override (mirrors BA's `user.modelName`). */
  modelOverrides?: Partial<Record<string, string>>;
  /**
   * Canonical collection names to SKIP — because something else owns their model.
   *
   * The normal reason is `createBetterAuthOverlay`: a host wants stubs for the collections it merely
   * REFERENCES (`organization`, `member`) and a full overlay for the one it exposes CRUD on (`user`).
   * Without this the two helpers collide — the stub registers `user` first, and the overlay then
   * THROWS, correctly, because mongoose locks a schema on first `model()` and its `additionalFields`
   * would be silently dropped.
   *
   * Names are CANONICAL (`'user'`, not a pluralised or overridden model name); exclusion is applied
   * before `usePlural` / `modelOverrides`, so a caller does not have to predict the final name.
   */
  exclude?: string[];
}

/**
 * Register stub Mongoose models for Better Auth's collections so that
 * Mongoose-based resources can `.populate()` references to BA-owned
 * documents. Idempotent — safe to call multiple times.
 *
 * Schemas are `strict: false` (so BA's writes flow through unchanged and
 * Mongoose hydrates whatever BA wrote) and keep the DEFAULT ObjectId `_id`
 * SchemaType — BA's mongo adapter stores ObjectId `_id`s, so the caster is
 * required for `findById`, `_id` filters, and `populate`/`ref` to resolve a
 * hex-string id (see the NOTE in the loop below). Use this when you have
 * resources that *reference* BA collections (`createdBy: { ref: 'user' }`)
 * but don't expose CRUD on the BA collection itself.
 *
 * For full CRUD on a BA collection, use `createBetterAuthOverlay` instead —
 * it registers the model AND wires it into a `DataAdapter<TDoc>`.
 *
 * @returns the model names that were newly registered (excluding any that
 *          already existed on `mongoose.models`).
 */
export function registerBetterAuthStubs(
  mongoose: MongooseLike,
  options: RegisterBetterAuthStubsOptions = {},
): string[] {
  const excluded = new Set(options.exclude ?? []);
  // Canonical names are resolved WITH the exclusion applied, so `usePlural` / `modelOverrides` cannot
  // reintroduce a collection the caller deliberately handed to an overlay.
  const names = resolveBetterAuthCollections({
    ...options,
    ...(excluded.size ? { exclude: [...excluded] } : {}),
  });

  const registered: string[] = [];
  for (const finalName of names) {
    // Check + register on the SUPPLIED Mongoose instance, never mongokit's global
    // registry. A host may pass a custom `mongoose.createConnection`-style instance (tests,
    // multi-registry apps); `isModelRegistered`/`defineModel` default to the global instance,
    // which would register the stub on the wrong registry. `MongooseLike` is not a mongoose
    // `Connection`, so it cannot be handed to those helpers — use its own `models`/`model`.
    if (finalName in mongoose.models) continue;
    // NOTE: do NOT set `_id: false`. The Better Auth mongo adapter stores
    // ObjectId `_id`s, so the schema needs a default `_id` SchemaType for
    // Mongoose to CAST query ids (string → ObjectId) on `findById`, `_id`
    // filters, and `populate`/`ref` resolution. Disabling `_id` removed that
    // caster, so a hex-string id was queried as a raw string and never matched
    // the ObjectId doc — every overlay `getById` 404'd. Matches the schema
    // built by `createBetterAuthOverlay` below (which correctly omits it).
    const schema = new mongoose.Schema(idPath(options.idType), {
      strict: false,
      collection: finalName,
      timestamps: false,
    });
    // The loop already `continue`d for an existing name, so this always registers fresh.
    mongoose.model(finalName, schema);
    registered.push(finalName);
  }
  return registered;
}

// ============================================================================
// createBetterAuthOverlay — per-collection DataAdapter factory
// ============================================================================

export interface BetterAuthOverlayOptions<TDoc = Record<string, unknown>> {
  /** A `betterAuth()` instance. Used to read the resolved schema (`auth.$context.tables`). */
  auth: BetterAuthInstance;
  /** Mongoose instance — passed in to keep mongoose a peer dep. */
  mongoose: MongooseLike;
  /**
   * Canonical BA collection name (`'user'`, `'organization'`, `'member'`, ...).
   * The factory looks up `auth.$context.tables[collection]` to derive the
   * actual model name (honoring BA's `user.modelName` overrides) and the
   * field set (honoring `additionalFields` and plugin schema additions).
   */
  collection: string;

  /**
   * Additional fields to declare on the Mongoose schema. Use this when:
   *   - You added them via `betterAuth({ user: { additionalFields: { ... } } })`
   *     and want typed access from your repository
   *   - You want to declare validators / defaults / indexes on those fields
   *
   * Schema stays `strict: false`, so any field BA writes that you DON'T
   * declare here still round-trips — declaring is about typed access and
   * Mongoose-side concerns (validators, indexes, defaults).
   */
  additionalFields?: Record<string, unknown>;
  /** How BA stores `_id` — see {@link BetterAuthIdType}. Default `'objectid'`. */
  idType?: BetterAuthIdType;

  /**
   * Mongoose schema indexes to attach to the overlay model.
   *
   * @example [{ fields: { code: 1 }, options: { unique: true, sparse: true } }]
   */
  indexes?: Array<{ fields: Record<string, 1 | -1>; options?: Record<string, unknown> }>;

  /**
   * Mirror BA's `usePlural: true` flag. Only used as a fallback when
   * `auth.$context.tables[collection].modelName` doesn't already include
   * the pluralization (rare — BA's resolver normally bakes it in).
   */
  usePlural?: boolean;

  /**
   * Subclass `Repository<TDoc>` to add domain methods (e.g. `getByEmail`,
   * `deactivate`, `getAdmins`). When omitted, the default `Repository<TDoc>`
   * is used — the standard CRUD surface is already complete.
   *
   * **Plugin composition warning.** The default overlay repo is built with
   * NO plugins, deliberately:
   *
   *   - **Do NOT apply `multiTenantPlugin` to BA overlays.** Better Auth's
   *     tables are global by design — `user`, `session`, `account`,
   *     `verification` have no tenant column at all, and `member` /
   *     `invitation` carry `organizationId` under BA's OWN semantics
   *     (membership rows, not tenant-scoped data). A tenant plugin with
   *     `required: true` would break every read; scope BA queries with
   *     explicit filters (`{ organizationId }`) at the call site instead.
   *   - **`cachePlugin` is safe only because the data is global** — if you
   *     wire it in a custom `RepositoryClass`, remember BA's own writes go
   *     through BA's driver and will NOT invalidate mongokit's cache. Use
   *     short TTLs or skip caching BA collections entirely.
   */
  RepositoryClass?: new (
    Model: ReturnType<MongooseLike['model']>,
  ) => RepositoryLike<TDoc>;

  /**
   * Optional schema generator. Pass `buildCrudSchemasFromModel` from
   * `@classytic/mongokit` to wire OpenAPI auto-gen.
   */
  // biome-ignore lint/suspicious/noExplicitAny: schema generator signature is owned by repo-core.
  schemaGenerator?: any;

  /**
   * Return a WRITABLE repository. Default `false` — the overlay is a
   * read-side projection, and its repository is sealed
   * (`asReadOnlyRepo`): writes throw, and `capabilities.readOnly` lets a
   * host refuse write ROUTES at boot.
   *
   * Better Auth owns writes to these collections and enforces invariants
   * the documents cannot: password hashing, session revocation, org
   * membership cascades, and every plugin hook (passkey, SSO, ...). A
   * generic `POST /users` through this repository bypasses all of it and
   * writes a row Better Auth never saw. That is one route-config line away
   * whenever the repository is writable, so the seal is the default rather
   * than a docstring.
   *
   * Set `true` ONLY for administrative repair paths where you have
   * accepted that responsibility. Normal identity mutations go through
   * `auth.api`.
   */
  unsafeWritable?: boolean;
}

/**
 * Create a `DataAdapter<TDoc>` over a Better Auth collection.
 *
 * Reads `auth.$context.tables[collection]` to resolve the actual model
 * name and any BA-declared fields. Registers a `strict: false` Mongoose
 * model, wraps it in a `Repository`, and returns the framework-agnostic
 * adapter ready for `defineResource({ adapter })`.
 *
 * Async because we await BA's resolved schema. Resolves once at boot —
 * there's no per-request cost. Symmetric with
 * `@classytic/sqlitekit/better-auth.createBetterAuthOverlay`.
 *
 * @throws if `collection` doesn't match any table BA knows about (typo or
 *         missing plugin), or if a model with the resolved name is already
 *         registered on `mongoose.models` from a prior call (re-registration
 *         would silently drop this call's `additionalFields` / `indexes`).
 */
export async function createBetterAuthOverlay<TDoc = Record<string, unknown>>(
  options: BetterAuthOverlayOptions<TDoc>,
): Promise<DataAdapter<TDoc>> {
  const {
    auth,
    mongoose,
    collection,
    additionalFields = {},
    indexes = [],
    usePlural = false,
    RepositoryClass,
    schemaGenerator,
    unsafeWritable = false,
  } = options;

  // Resolve BA's authoritative table config — honors modelName overrides + additionalFields.
  const ctx = await auth.$context;
  const tableConfig = ctx.tables[collection];
  if (!tableConfig) {
    throw new Error(
      `[mongokit:better-auth] Better Auth has no table named '${collection}'. Available: ${Object.keys(ctx.tables).join(', ')}. Did you enable the right plugin in your betterAuth() config?`,
    );
  }

  // BA's `modelName` is authoritative for the actual collection name.
  // `usePlural` only kicks in when BA hasn't already pluralized.
  const finalName = usePlural
    ? pluralizeBetterAuthCollection(tableConfig.modelName)
    : tableConfig.modelName;

  // Refuse to overwrite a pre-existing model — additionalFields / indexes
  // declared on this call would be silently dropped, masking real bugs.
  // If the host called `registerBetterAuthStubs` first, they should
  // either drop that call OR pass additionalFields THERE, not here.
  if (finalName in mongoose.models) {
    const declared = Object.keys(additionalFields);
    if (declared.length > 0 || indexes.length > 0) {
      /**
       * Distinguish "a STUB got here first" from "this same overlay already ran in this process".
       *
       * The guard exists because mongoose locks a schema on first `model()`, so declared
       * `additionalFields` would be silently dropped. That danger is real when a
       * `registerBetterAuthStubs()` call registered an EMPTY `strict: false` schema first.
       *
       * It is NOT real on a re-boot: a process that composes the app twice (every integration suite,
       * and any host that recomposes) hits an existing model whose schema ALREADY carries these exact
       * paths, because an identical overlay call put them there. Throwing then just makes the second
       * boot impossible — which is precisely why hosts hand-rolled `models.X || model(X, schema)` and
       * inherited the silent-drop bug this guard was written to stop.
       *
       * So the test is the SCHEMA, not the mere presence of a model: if every declared field is
       * already a path, the fields are applied and reuse is safe. If any is missing, something else
       * owns this model and the throw stands.
       */
      const existing = mongoose.models[finalName] as MongooseModelLike | undefined;
      const paths = existing?.schema?.paths ?? {};
      const missing = declared.filter((f) => !(f in paths));
      // Indexes are subject to the SAME lock: a schema is frozen on first model(), so a
      // declared index that is not already present would be silently dropped. Reuse is only
      // safe when every declared index is ALSO already on the existing schema (the re-boot case
      // where an identical overlay ran earlier). Compare fields + relevant uniqueness options.
      const missingIdx = missingIndexesOn(existing, indexes);
      if (missing.length > 0 || missingIdx.length > 0) {
        const parts: string[] = [];
        if (missing.length > 0) {
          parts.push(
            `${missing.length === 1 ? 'field' : 'fields'} ${missing.map((f) => `'${f}'`).join(', ')}`,
          );
        }
        if (missingIdx.length > 0) {
          parts.push(
            `${missingIdx.length === 1 ? 'index' : 'indexes'} on ${missingIdx.map((i) => `{${Object.keys(i.fields).join(',')}}`).join(', ')}`,
          );
        }
        throw new Error(
          `[mongokit:better-auth] '${finalName}' already registered on mongoose.models WITHOUT ${parts.join(' and ')}. ` +
            `Cannot apply additionalFields / indexes from this createBetterAuthOverlay() call — ` +
            `mongoose locks schema on first model() call, so they would be SILENTLY DROPPED. ` +
            `Either: (a) exclude '${finalName}' from the prior registerBetterAuthStubs() call ` +
            `(\`exclude: ['${collection}']\`), or (b) move additionalFields / indexes there.`,
        );
      }
      // Same fields AND indexes already present — an identical overlay ran earlier. Reuse.
    }
    // No additions requested — reuse the existing model. Fine.
  }

  let Model = mongoose.models[finalName] as MongooseModelLike | undefined;
  if (!Model) {
    // `_id` first so an explicit `additionalFields._id` still wins.
    const schema = new mongoose.Schema(
      { ...idPath(options.idType), ...additionalFields },
      { strict: false, collection: finalName, timestamps: false },
    );
    for (const idx of indexes) {
      schema.index(idx.fields, idx.options);
    }
    Model = mongoose.model(finalName, schema);
  }

  const RepoCtor =
    RepositoryClass ?? (Repository as unknown as new (m: unknown) => RepositoryLike<TDoc>);
  // biome-ignore lint/suspicious/noExplicitAny: caller-supplied or cast-widened ctor; the runtime model is mongoose-compatible by construction.
  const built = new RepoCtor(Model as any);
  const repository = unsafeWritable
    ? built
    : asReadOnlyRepo(built, {
        reason:
          `Better Auth owns writes to '${finalName}' (hashing, session revocation, org ` +
          'cascades, plugin hooks) — mutate via auth.api, not generic CRUD. Pass ' +
          '`unsafeWritable: true` to this overlay if raw administrative writes are required',
      });

  return createMongooseAdapter<TDoc>({
    // biome-ignore lint/suspicious/noExplicitAny: structural Mongoose type bridges to the real Model<T> the adapter expects.
    model: Model as any,
    repository,
    schemaGenerator,
  });
}

// ============================================================================
// Better Auth indexes — declared through Better Auth's schema; TTLs beside it
// ============================================================================

const MAX_INDEX_NAME_BYTES = 63;

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

function truncateUtf8(value: string, maxBytes: number): string {
  let result = '';
  let bytes = 0;
  for (const character of value) {
    const size = utf8Length(character);
    if (bytes + size > maxBytes) break;
    result += character;
    bytes += size;
  }
  return result;
}

function stableIndexNameHash(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Better Auth's index-name rule (`@better-auth/core` `getDatabaseIndexName`):
 * `${table}_${fields}_${uidx|idx}`, hashed past 63 bytes. Pinned against Better Auth's
 * own function in `tests/integration/better-auth-indexes.test.ts`.
 */
export function betterAuthIndexName(
  table: string,
  fields: readonly string[],
  unique = false,
): string {
  const kind = unique ? 'uidx' : 'idx';
  const generated = `${table}_${fields.join('_')}_${kind}`;
  if (utf8Length(generated) <= MAX_INDEX_NAME_BYTES) return generated;
  const suffix = `_${stableIndexNameHash(generated)}_${kind}`;
  return `${truncateUtf8(generated.slice(0, -kind.length - 1), MAX_INDEX_NAME_BYTES - utf8Length(suffix))}${suffix}`;
}

/** A table-level index in Better Auth's schema shape (`DBTableIndex` in `@better-auth/core`). */
export interface BetterAuthTableIndex {
  fields: readonly [string, ...string[]];
  unique?: boolean;
}

/**
 * Lookups Better Auth runs that its own schema declares no index for, by the plugin that owns
 * the table. Fields are LOGICAL names; Better Auth resolves `fieldName` overrides and names the index.
 *   - `account (providerId, accountId)`: one local owner per provider identity
 *   - `member (organizationId, userId)`: the membership check; one row per user per organization
 *   - `teamMember (teamId, userId)`: the team membership check
 */
export const BA_SCHEMA_INDEXES_BY_PLUGIN: Readonly<
  Record<string, Readonly<Record<string, readonly BetterAuthTableIndex[]>>>
> = {
  core: { account: [{ fields: ['providerId', 'accountId'], unique: true }] },
  organization: { member: [{ fields: ['organizationId', 'userId'], unique: true }] },
  'organization-teams': { teamMember: [{ fields: ['teamId', 'userId'] }] },
};

/** The plugin object {@link betterAuthIndexPlugin} returns; structurally a Better Auth plugin. */
export interface BetterAuthIndexPlugin {
  id: 'mongokit-indexes';
  schema: Record<
    string,
    { fields: Record<string, never>; indexes: readonly BetterAuthTableIndex[] }
  >;
}

/**
 * A Better Auth plugin that adds {@link BA_SCHEMA_INDEXES_BY_PLUGIN} to Better Auth's schema, so
 * Better Auth itself creates and names those indexes (its mongo adapter on first write, its
 * migrations on SQL). List it BEFORE the plugins that own the tables: Better Auth takes a plugin
 * table's `modelName` from the last plugin that declares the table.
 */
export function betterAuthIndexPlugin(
  options: { plugins?: BetterAuthPluginKey[] } = {},
): BetterAuthIndexPlugin {
  const schema: BetterAuthIndexPlugin['schema'] = {};
  for (const key of ['core', ...(options.plugins ?? [])]) {
    for (const [table, indexes] of Object.entries(BA_SCHEMA_INDEXES_BY_PLUGIN[key] ?? {})) {
      schema[table] = { fields: {}, indexes: [...(schema[table]?.indexes ?? []), ...indexes] };
    }
  }
  return { id: 'mongokit-indexes', schema };
}

// ============================================================================
// ensureBetterAuthIndexes — the TTL reapers Better Auth's schema cannot declare
// ============================================================================

/**
 * Collections whose rows expire, by the plugin that owns them. Each gets a TTL index on
 * `expiresAt` from {@link ensureBetterAuthIndexes}: Better Auth's `DBTableIndex` carries only
 * `fields`, `name` and `unique` (`packages/core/src/db/type.ts`), so its schema cannot declare
 * `expireAfterSeconds`, and nothing else reaps these rows.
 */
export const BA_TTL_COLLECTIONS_BY_PLUGIN: Readonly<Record<string, readonly string[]>> = {
  core: ['session', 'verification'],
  organization: ['invitation'],
  deviceAuthorization: ['deviceCode'],
};

/** Outcome of one TTL index. `exists` names the index already serving it, under any name. */
export interface BetterAuthIndexResult {
  collection: string;
  name: string;
  status: 'created' | 'exists' | 'degraded' | 'failed' | 'blocked';
  /**
   * Set on `degraded` (an index on the same key with other options holds the slot), `failed`, and
   * `blocked` (an index under another name makes Better Auth's own index, and the write that
   * creates it, fail; a host refuses boot on it).
   */
  reason?: string;
}

export interface EnsureBetterAuthIndexesOptions {
  /** Plugin sets to include beyond `core` (always implied). */
  plugins?: BetterAuthPluginKey[];
  /** Mirror BA's `usePlural` — appends `s` to every collection name. */
  usePlural?: boolean;
  /** Per-collection name override (mirrors BA's `user.modelName`). */
  modelOverrides?: Partial<Record<string, string>>;
  /** Canonical collection names to skip entirely. */
  exclude?: string[];
  /**
   * Better Auth's `rateLimit.storage`. `'database'` ensures `{ lastRequest: 1 }` on the `rateLimit` collection, the
   * key its window sweep reads; an equivalent index under another name is accepted.
   */
  rateLimitStorage?: 'database';
}

/**
 * The collection surface the TTL ensure needs; a mongoose `Connection` or a driver `Db` fits.
 * `listCollections` lets a collection that does not exist yet skip `listIndexes`, which fails on it.
 */
export interface IndexCreator extends CollectionLister {
  collection(name: string): {
    createIndex(keys: Record<string, 1 | -1>, opts: Record<string, unknown>): Promise<unknown>;
    listIndexes(): { toArray(): Promise<Array<Record<string, unknown>>> };
  };
}

/** Key spec in its declared order, numbers normalised: `{a:1,b:-1}` and `{b:-1,a:1}` differ. */
function keySignature(key: unknown): string {
  if (!key || typeof key !== 'object') return '';
  return Object.entries(key as Record<string, unknown>)
    .map(([k, v]) => `${k}:${Number(v)}`)
    .join(',');
}

/** Live indexes of `target`; none for a collection that does not exist (listed first, never by a failing `listIndexes`). */
async function listIndexesOf(
  connection: IndexCreator,
  target: string,
): Promise<Array<Record<string, unknown>>> {
  if ((await collectionExists(connection, target)) === false) return [];
  try {
    return await connection.collection(target).listIndexes().toArray();
  } catch {
    // A collection that does not exist yet has no indexes; any other failure resurfaces on createIndex.
    return [];
  }
}

/** Ensure one `expiresAt` TTL index, accepting an equivalent index under any name. */
async function ensureTtlIndex(
  connection: IndexCreator,
  target: string,
): Promise<BetterAuthIndexResult> {
  const keys = { expiresAt: 1 as const };
  const name = betterAuthIndexName(target, ['expiresAt']);
  const collection = connection.collection(target);
  const existing = await listIndexesOf(connection, target);
  const sameKey = existing.filter((ix) => keySignature(ix.key) === keySignature(keys));
  const serving = sameKey.find(
    (ix) => ix.expireAfterSeconds === 0 && ix.partialFilterExpression === undefined,
  );
  if (serving) return { collection: target, name: String(serving.name), status: 'exists' };
  if (sameKey.length > 0) {
    return {
      collection: target,
      name,
      status: 'degraded',
      reason:
        `index ${sameKey.map((ix) => `"${String(ix.name)}"`).join(', ')} on { expiresAt: 1 } is not ` +
        '`expireAfterSeconds: 0`, so expired rows are not reaped; recreate it as that TTL index',
    };
  }
  const clash = existing.find((ix) => ix.name === name);
  if (clash) {
    return {
      collection: target,
      name,
      status: 'failed',
      reason: `an index named "${name}" exists on another key (${keySignature(clash.key)})`,
    };
  }
  try {
    await collection.createIndex(keys, { name, expireAfterSeconds: 0 });
    return { collection: target, name, status: 'created' };
  } catch (err) {
    return {
      collection: target,
      name,
      status: 'failed',
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Ensure a plain ascending index on one field, named by Better Auth's rule, accepting an equivalent one under any name. */
async function ensureLookupIndex(
  connection: IndexCreator,
  target: string,
  field: string,
): Promise<BetterAuthIndexResult> {
  const keys = { [field]: 1 as const };
  const name = betterAuthIndexName(target, [field]);
  const collection = connection.collection(target);
  const existing = await listIndexesOf(connection, target);
  const serving = existing.find(
    (ix) => keySignature(ix.key) === keySignature(keys) && ix.partialFilterExpression === undefined,
  );
  if (serving) return { collection: target, name: String(serving.name), status: 'exists' };
  const clash = existing.find((ix) => ix.name === name);
  if (clash) {
    return {
      collection: target,
      name,
      status: 'failed',
      reason: `an index named "${name}" exists on another key (${keySignature(clash.key)})`,
    };
  }
  try {
    await collection.createIndex(keys, { name });
    return { collection: target, name, status: 'created' };
  } catch (err) {
    return {
      collection: target,
      name,
      status: 'failed',
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Ensure the `expiresAt` TTL index on every self-expiring Better Auth collection
 * ({@link BA_TTL_COLLECTIONS_BY_PLUGIN}), named by Better Auth's rule. Idempotent, never throws.
 *
 * Every other Better Auth index is Better Auth's to create: its schema declares them and its
 * mongo adapter builds them; {@link betterAuthIndexPlugin} adds the lookups that schema lacks.
 * An existing TTL index on the same key under any name is `exists`; one on the same key with
 * other options is `degraded` and left in place. Call once at boot, after the connection is live.
 */
export async function ensureBetterAuthIndexes(
  connection: IndexCreator,
  options: EnsureBetterAuthIndexesOptions = {},
): Promise<BetterAuthIndexResult[]> {
  const excluded = new Set(options.exclude ?? []);
  const resolveName = (canonical: string): string => {
    const overridden = options.modelOverrides?.[canonical] ?? canonical;
    return options.usePlural ? pluralizeBetterAuthCollection(overridden) : overridden;
  };
  const collections = new Set<string>();
  for (const key of ['core', ...(options.plugins ?? [])]) {
    for (const collection of BA_TTL_COLLECTIONS_BY_PLUGIN[key] ?? []) {
      if (!excluded.has(collection)) collections.add(collection);
    }
  }
  const results: BetterAuthIndexResult[] = [];
  for (const collection of collections) {
    results.push(await ensureTtlIndex(connection, resolveName(collection)));
  }
  if (options.rateLimitStorage === 'database' && !excluded.has('rateLimit')) {
    results.push(await ensureLookupIndex(connection, resolveName('rateLimit'), 'lastRequest'));
  }
  for (const key of ['core', ...(options.plugins ?? [])]) {
    for (const [table, indexes] of Object.entries(BA_SCHEMA_INDEXES_BY_PLUGIN[key] ?? {})) {
      if (excluded.has(table)) continue;
      const target = resolveName(table);
      const existing = await listIndexesOf(connection, target);
      for (const index of indexes) {
        const blocker = schemaIndexBlocker(target, index, existing);
        if (blocker) results.push(blocker);
      }
    }
  }
  return results;
}

/**
 * Better Auth creates a schema-declared table index on the first write to its table, and that
 * write fails when MongoDB refuses the index; an index with the same key and uniqueness under
 * another name is such a refusal (code 85). Reported as `blocked`, never dropped here.
 */
function schemaIndexBlocker(
  target: string,
  index: BetterAuthTableIndex,
  existing: Array<Record<string, unknown>>,
): BetterAuthIndexResult | undefined {
  const name = betterAuthIndexName(target, index.fields, index.unique);
  const key = keySignature(Object.fromEntries(index.fields.map((f) => [f, 1])));
  const holder = existing.find(
    (ix) =>
      ix.name !== name &&
      keySignature(ix.key) === key &&
      (ix.unique === true) === (index.unique === true) &&
      ix.partialFilterExpression === undefined,
  );
  if (!holder) return undefined;
  return {
    collection: target,
    name,
    status: 'blocked',
    reason:
      `index "${String(holder.name)}" holds { ${index.fields.join(', ')} } under another name, so ` +
      `Better Auth cannot create "${name}" and every write to ${target} fails; replace it with "${name}"`,
  };
}

/**
 * Ensure the TTL index that reaps expired Better Auth sessions; the session slice of
 * {@link ensureBetterAuthIndexes}. Returns `false` only when the index could not be ensured.
 */
export async function ensureBetterAuthSessionTtl(
  connection: IndexCreator,
  options: { collection?: string } = {},
): Promise<boolean> {
  const result = await ensureTtlIndex(connection, options.collection ?? 'session');
  return result.status === 'created' || result.status === 'exists';
}

// ============================================================================
// clearActiveOrganizationFromSessions — org-delete / member-removal integrity
// ============================================================================

/**
 * Minimal structural surface for the one write we need. Satisfied by BOTH a
 * native MongoDB `Collection` (`db.collection('session')`) and a Mongoose
 * `Model` — so the host passes whichever it has, and mongokit keeps mongoose +
 * the mongodb driver as peer deps with zero runtime import.
 */

export interface SessionUpdaterLike {
  updateMany(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
  ): Promise<{ modifiedCount?: number }>;
}

/**
 * Clear a dangling `activeOrganizationId` from Better Auth `session` rows.
 *
 * WHY THIS EXISTS: Better Auth purges its `member` / `invitation` rows when an
 * org is deleted (or a member removed), but it NEVER clears
 * `session.activeOrganizationId`. A session left pointing at an org the user is
 * no longer a member of makes `organization.getActiveMember()` return
 * `MEMBER_NOT_FOUND`, and any frontend that trusts that stale pointer hangs —
 * amplified by `session.cookieCache`, which serves the dead pointer for minutes.
 *
 * This is intentionally a host-invoked helper, NOT part of the arc org-delete
 * cascade: arc is DB-agnostic (it purges through `@classytic/repo-core`
 * adapters and must not reach a raw collection), whereas the `session`
 * collection is a Better-Auth/mongo concern this kit already owns. Hosts wire
 * it into their `organizationHooks`:
 *   - `afterDeleteOrganization` → org-wide (omit `userId`)
 *   - `afterRemoveMember`       → one user (pass `userId`)
 *
 * The mongodb adapter stores `activeOrganizationId` as a STRING, so the org id
 * is matched as-is (no ObjectId construction). `session.userId` is an ObjectId,
 * so for the member-removal path pass `userId` already in the form your driver
 * compares against (a constructed ObjectId) — it's matched verbatim.
 *
 * @returns the number of sessions whose pointer was cleared.
 */
export async function clearActiveOrganizationFromSessions(
  sessions: SessionUpdaterLike,
  organizationId: string,
  options?: { userId?: unknown },
): Promise<number> {
  const filter: Record<string, unknown> = {
    activeOrganizationId: organizationId,
  };
  if (options?.userId != null) filter.userId = options.userId;

  const res = await sessions.updateMany(filter, {
    $set: { activeOrganizationId: null },
  });
  return res.modifiedCount ?? 0;
}
