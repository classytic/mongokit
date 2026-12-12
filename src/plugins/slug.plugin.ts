/**
 * Slug plugin: a UNIQUE slug derived from a source field on every repository write
 * that can create or rename one, backed by a unique index and race-safe.
 *
 *   create / createMany    → slug from `sourceField` unless the payload sets one
 *   update                 → regenerated when `updateOnChange` and the source changes,
 *                            or when the payload sets the slug to `''` / `null`
 *   updateMany / findOneAndUpdate / bulkWrite updates that change the source (with
 *   `updateOnChange`), and bulkWrite inserts without a slug → refused (400): no
 *   per-document unique slug can be chosen there
 *
 * A slug the caller sets is kept verbatim (specific beats general): its collision is
 * the unique index's 409, never a silent suffix. A generated slug that loses a race
 * (E11000 on the slug index) is re-picked and retried up to `maxAttempts`, then 409.
 * Inside a transaction the write is not retried: the server has aborted it.
 *
 * Text → slug is the caller's `slugify` (e.g. `createSlugifier()` from
 * `@classytic/primitives/slug`): this storage kit takes no domain dependency.
 * Tests: `tests/integration/slug-plugin.test.ts`.
 */

import { HOOK_PRIORITY } from '@classytic/repo-core/hooks';
import type { ClientSession, Model } from 'mongoose';
import type {
  Middleware,
  Plugin,
  RepositoryContext,
  RepositoryInstance,
} from '../types/repository.js';
import { createError, isDuplicateKeyError } from '../utils/error.js';

export interface SlugPluginOptions {
  /** Field the slug is derived from (e.g. `'name'`). */
  sourceField: string;
  /** Field that stores the slug. Default `'slug'`. */
  slugField?: string;
  /** Text → slug. Must return a non-empty string or throw. */
  slugify: (text: string) => string;
  /**
   * Fields the slug is unique within (e.g. `['organizationId']`). The schema must
   * declare a unique index on exactly these fields plus `slugField`.
   */
  scope?: readonly string[];
  /** Regenerate the slug when an `update` changes the source. Default `false`. */
  updateOnChange?: boolean;
  /**
   * A taken slug becomes `base-2`, `base-3`, ... (`'counter'`, default; the first free
   * number from `counterStart`) or `base-<6 chars>` from the document id (`'short-id'`).
   */
  collision?: 'counter' | 'short-id';
  /** First counter suffix. Default `2`. */
  counterStart?: number;
  /** Joins base and suffix. Default `'-'`. */
  separator?: string;
  /** Longest slug in code points, suffix included; the base is cut to fit. */
  maxLength?: number;
  /** Slugs never generated (they count as taken) and refused when set by hand. */
  reserved?: readonly string[];
  /**
   * Write attempts for a generated slug that collides. Default `10`: N parallel inserts
   * of one name need up to N.
   */
  maxAttempts?: number;
}

type Doc = Record<string, unknown>;

const isDoc = (v: unknown): v is Doc => typeof v === 'object' && v !== null && !Array.isArray(v);
const isOperatorUpdate = (u: Doc): boolean => Object.keys(u).some((k) => k.startsWith('$'));
const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The value an update gives `field`: flat, `$set`, or `$unset` (→ `null`). */
function assigned(update: unknown, field: string): { set: boolean; value?: unknown } {
  if (!isDoc(update)) return { set: false };
  if (!isOperatorUpdate(update)) {
    return field in update ? { set: true, value: update[field] } : { set: false };
  }
  const $set = update.$set;
  if (isDoc($set) && field in $set) return { set: true, value: $set[field] };
  const $unset = update.$unset;
  if (isDoc($unset) && field in $unset) return { set: true, value: null };
  return { set: false };
}

const isBlank = (v: unknown): boolean => v === undefined || v === null || v === '';

function fnv6(text: string): string {
  let h = 0x811c9dc5;
  for (const ch of text) {
    h ^= ch.codePointAt(0) as number;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36).padStart(7, '0').slice(-6);
}

/** Slug state a before-hook leaves for the retry middleware. */
interface Pending {
  target: Doc;
  base: string;
  scope: Doc;
  excludeId: unknown;
  idSeed: string;
  /** Last suffix used (a counter, or the short-id round); 0 while the base is tried. */
  attempt: number;
  /** The base lost a race once: never offer it again. */
  skipBase: boolean;
  slug: string;
}

export function slugPlugin(options: SlugPluginOptions): Plugin {
  const {
    sourceField,
    slugField = 'slug',
    slugify,
    scope = [],
    updateOnChange = false,
    collision = 'counter',
    counterStart = 2,
    separator = '-',
    maxLength,
    reserved = [],
    maxAttempts = 10,
  } = options;
  const fail: (message: string) => never = (message) => {
    throw new TypeError(`[mongokit] slugPlugin: ${message}`);
  };
  if (typeof sourceField !== 'string' || !sourceField) fail('`sourceField` is required');
  if (typeof slugify !== 'function') {
    fail('`slugify` is required: pass createSlugifier() from @classytic/primitives/slug');
  }
  if (collision !== 'counter' && collision !== 'short-id') {
    fail(`collision must be 'counter' or 'short-id', got ${JSON.stringify(collision)}`);
  }
  if (!Number.isInteger(counterStart) || counterStart < 1)
    fail('`counterStart` must be an integer >= 1');
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1)
    fail('`maxAttempts` must be an integer >= 1');
  if (maxLength !== undefined && !(Number.isInteger(maxLength) && maxLength >= 1)) {
    fail('`maxLength` must be a positive integer');
  }
  if (typeof separator !== 'string' || !separator) fail('`separator` must be a non-empty string');
  const reservedSet = new Set(reserved);
  const stateKey = `slugPlugin:${slugField}`;

  /** `slug` cut to `max` code points at the last separator that fits. */
  const fit = (slug: string, max: number): string => {
    const points = [...slug];
    if (points.length <= max) return slug;
    let head = points.slice(0, max).join('');
    if (!slug.startsWith(separator, head.length)) {
      const boundary = head.lastIndexOf(separator);
      if (boundary > 0) head = head.slice(0, boundary);
    }
    while (head.endsWith(separator)) head = head.slice(0, -separator.length);
    return head;
  };

  /** `base` joined to `suffix`, the base cut to fit `maxLength`. */
  const join = (base: string, suffix: string): string => {
    const tail = `${separator}${suffix}`;
    if (maxLength === undefined) return `${base}${tail}`;
    const room = maxLength - [...tail].length;
    if (room < 1) {
      throw createError(409, `slugPlugin: maxLength ${maxLength} leaves no room for "${tail}"`);
    }
    return `${fit(base, room)}${tail}`;
  };

  const baseOf = (source: unknown): string => {
    if (isBlank(source)) {
      throw createError(400, `Cannot generate ${slugField}: ${sourceField} is required`);
    }
    let slug: string;
    try {
      slug = slugify(String(source));
    } catch (error) {
      // @classytic/primitives/slug's refusal (no slug character, reserved) is the caller's input: 400.
      const e = error as { name?: string; code?: string; message?: string };
      if (e?.name !== 'SlugError') throw error;
      throw createError(400, `Cannot generate ${slugField} from ${sourceField}: ${e.message}`, {
        ...(e.code ? { code: e.code } : {}),
      });
    }
    if (typeof slug !== 'string' || slug === '') {
      throw createError(
        400,
        `Cannot generate ${slugField} from ${sourceField}: slugify returned nothing`,
      );
    }
    return maxLength === undefined ? slug : fit(slug, maxLength);
  };

  return {
    name: 'slug',

    apply(repo: RepositoryInstance): void {
      const Model = repo.Model as Model<Doc>;
      const schema = Model.schema;
      for (const path of [sourceField, slugField, ...scope]) {
        if (!schema.path(path)) fail(`'${path}' is not a path of ${Model.modelName}`);
      }
      const wanted = [...scope, slugField].sort().join(',');
      const indexed = schema
        .indexes()
        .some(
          ([fields, opts]) =>
            opts?.unique === true && Object.keys(fields).sort().join(',') === wanted,
        );
      if (!indexed) {
        fail(
          `${Model.modelName} needs a unique index on { ${[...scope, slugField].map((f) => `${f}: 1`).join(', ')} }: ` +
            'it is what makes the slug unique under concurrent writes',
        );
      }
      const useMiddleware = repo.useMiddleware as ((mw: Middleware) => unknown) | undefined;
      if (typeof useMiddleware !== 'function') fail('the repository has no useMiddleware()');

      /** Slugs already held in `scope` that start with `base` (the base itself included). */
      const taken = async (
        base: string,
        scopeValues: Doc,
        excludeId: unknown,
        session: unknown,
      ) => {
        const filter: Doc = {
          ...scopeValues,
          [slugField]: { $regex: `^${escapeRegExp(base)}(?:${escapeRegExp(separator)}.+)?$` },
        };
        if (excludeId !== undefined) filter._id = { $ne: excludeId };
        const rows = await Model.find(filter, { [slugField]: 1, _id: 0 })
          .session((session as ClientSession | undefined) ?? null)
          .limit(10_000)
          .lean();
        return new Set(rows.map((r) => String((r as Doc)[slugField])));
      };

      /**
       * The first free candidate for `p` after its last attempt. `alsoTaken`: slugs an
       * earlier document of the same batch took. A candidate the base scan cannot see
       * (cut to `maxLength`) is checked on its own.
       */
      const pick = async (
        p: Pending,
        session: unknown,
        alsoTaken?: ReadonlySet<string>,
      ): Promise<string> => {
        const held = await taken(p.base, p.scope, p.excludeId, session);
        const free = async (s: string): Promise<boolean> => {
          if (held.has(s) || reservedSet.has(s) || alsoTaken?.has(s)) return false;
          if (s.startsWith(p.base)) return true;
          const filter: Doc = { ...p.scope, [slugField]: s };
          if (p.excludeId !== undefined) filter._id = { $ne: p.excludeId };
          return !(await Model.exists(filter).session(
            (session as ClientSession | undefined) ?? null,
          ));
        };
        if (!p.skipBase && p.attempt === 0 && (await free(p.base))) return p.base;
        for (let n = Math.max(p.attempt + 1, collision === 'counter' ? counterStart : 1); ; n++) {
          const s = join(p.base, collision === 'counter' ? String(n) : fnv6(`${p.idSeed}:${n}`));
          if (await free(s)) {
            p.attempt = n;
            return s;
          }
        }
      };

      const scopeOf = (doc: Doc, current?: Doc | null): Doc => {
        const out: Doc = {};
        for (const f of scope) {
          const a = assigned(doc, f);
          out[f] = (a.set ? a.value : current?.[f]) ?? null;
        }
        return out;
      };

      const refuseReserved = (slug: unknown): void => {
        if (typeof slug === 'string' && reservedSet.has(slug)) {
          throw createError(400, `${slugField} "${slug}" is reserved`);
        }
      };

      const writeSlug = (target: Doc, slug: string): void => {
        if (!isOperatorUpdate(target)) {
          target[slugField] = slug;
          return;
        }
        target.$set = { ...(isDoc(target.$set) ? target.$set : {}), [slugField]: slug };
        if (isDoc(target.$unset)) delete target.$unset[slugField];
      };

      const PRIORITY = HOOK_PRIORITY.DEFAULT + 100;

      repo.on(
        'before:create',
        async (ctx: RepositoryContext) => {
          const data = ctx.data as Doc | undefined;
          if (!isDoc(data)) return;
          if (!isBlank(data[slugField])) return refuseReserved(data[slugField]);
          if (collision === 'short-id' && data._id === undefined) {
            data._id = new Model.base.Types.ObjectId();
          }
          const p: Pending = {
            target: data,
            base: baseOf(data[sourceField]),
            scope: scopeOf(data),
            excludeId: undefined,
            idSeed: String(data._id ?? ''),
            attempt: 0,
            skipBase: false,
            slug: '',
          };
          p.slug = await pick(p, ctx.session);
          writeSlug(data, p.slug);
          ctx[stateKey] = p;
        },
        { priority: PRIORITY },
      );

      repo.on(
        'before:createMany',
        async (ctx: RepositoryContext) => {
          const docs = (ctx.dataArray as unknown[] | undefined) ?? [];
          const inBatch = new Map<string, Set<string>>();
          for (const data of docs) {
            if (!isDoc(data)) continue;
            if (!isBlank(data[slugField])) {
              refuseReserved(data[slugField]);
              continue;
            }
            if (collision === 'short-id' && data._id === undefined) {
              data._id = new Model.base.Types.ObjectId();
            }
            const scopeValues = scopeOf(data);
            const key = JSON.stringify(scopeValues);
            const batch = inBatch.get(key) ?? new Set<string>();
            inBatch.set(key, batch);
            const p: Pending = {
              target: data,
              base: baseOf(data[sourceField]),
              scope: scopeValues,
              excludeId: undefined,
              idSeed: String(data._id ?? ''),
              attempt: 0,
              skipBase: false,
              slug: '',
            };
            // Later documents of the batch see the slugs earlier ones took.
            p.slug = await pick(p, ctx.session, batch);
            batch.add(p.slug);
            writeSlug(data, p.slug);
          }
        },
        { priority: PRIORITY },
      );

      repo.on(
        'before:update',
        async (ctx: RepositoryContext) => {
          const data = ctx.data as Doc | undefined;
          if (!isDoc(data)) return;
          const slug = assigned(data, slugField);
          if (slug.set && !isBlank(slug.value)) return refuseReserved(slug.value);
          const source = assigned(data, sourceField);
          const regenerate = (slug.set && isBlank(slug.value)) || (updateOnChange && source.set);
          if (!regenerate) return;
          const load = ctx.loadTarget;
          const current = typeof load === 'function' ? await load.call(ctx) : null;
          if (!current) return; // nothing matches: the write is a miss
          const sourceValue = source.set ? source.value : current[sourceField];
          if (!(slug.set && isBlank(slug.value)) && sourceValue === current[sourceField]) return;
          const p: Pending = {
            target: data,
            base: baseOf(sourceValue),
            scope: scopeOf(data, current),
            excludeId: current._id,
            idSeed: String(current._id),
            attempt: 0,
            skipBase: false,
            slug: '',
          };
          p.slug = await pick(p, ctx.session);
          writeSlug(data, p.slug);
          ctx[stateKey] = p;
        },
        { priority: PRIORITY },
      );

      const refuseMulti = (op: string, update: unknown): void => {
        const slug = assigned(update, slugField);
        if (slug.set && isBlank(slug.value)) {
          throw createError(
            400,
            `${op} cannot clear ${slugField}: a unique slug is chosen per document; use update()`,
          );
        }
        if (slug.set) refuseReserved(slug.value);
        if (updateOnChange && assigned(update, sourceField).set) {
          throw createError(
            400,
            `${op} changes ${sourceField}, which regenerates ${slugField} per document; use update() for each document`,
          );
        }
      };
      repo.on(
        'before:updateMany',
        (ctx: RepositoryContext) => refuseMulti('updateMany', ctx.data),
        {
          priority: PRIORITY,
        },
      );
      repo.on(
        'before:findOneAndUpdate',
        (ctx: RepositoryContext) => refuseMulti('findOneAndUpdate', ctx.data),
        { priority: PRIORITY },
      );
      repo.on(
        'before:bulkWrite',
        (ctx: RepositoryContext) => {
          for (const op of (ctx.operations as unknown[] | undefined) ?? []) {
            if (!isDoc(op)) continue;
            const insert = op.insertOne as Doc | undefined;
            if (insert && isDoc(insert.document)) {
              const s = insert.document[slugField];
              if (isBlank(s)) {
                throw createError(
                  400,
                  `bulkWrite insertOne needs ${slugField}: a unique slug is chosen per document; use create()`,
                );
              }
              refuseReserved(s);
            }
            for (const kind of ['updateOne', 'updateMany'] as const) {
              const u = op[kind] as Doc | undefined;
              if (u) refuseMulti(`bulkWrite ${kind}`, u.update);
            }
          }
        },
        { priority: PRIORITY },
      );

      /** Re-pick a generated slug that lost a race on the unique index. */
      const retry: Middleware = async ({ operation, context, next }) => {
        if (operation !== 'create' && operation !== 'update') return next();
        for (let attempt = 1; ; attempt++) {
          try {
            return await next();
          } catch (error) {
            const p = context[stateKey] as Pending | undefined;
            if (!p || !isSlugCollision(error, slugField)) throw error;
            const session = context.session as ClientSession | undefined;
            if (session?.inTransaction?.()) {
              throw createError(
                409,
                `${slugField} "${p.slug}" was taken concurrently; the transaction was aborted, retry it`,
              );
            }
            if (attempt >= maxAttempts) {
              throw createError(
                409,
                `${slugField}: no free slug for "${p.base}" after ${maxAttempts} attempts`,
              );
            }
            p.skipBase = true;
            p.slug = await pick(p, session);
            writeSlug(p.target, p.slug);
          }
        }
      };
      useMiddleware.call(repo, retry);
    },
  };
}

/** A duplicate key on the slug index (driver E11000 or mongokit's 409 HttpError). */
function isSlugCollision(error: unknown, slugField: string): boolean {
  if (!isDuplicateKeyError(error)) return false;
  const e = error as { keyPattern?: Doc; duplicate?: { fields?: unknown } };
  const fields = e.keyPattern ? Object.keys(e.keyPattern) : e.duplicate?.fields;
  return Array.isArray(fields) && fields.includes(slugField);
}
