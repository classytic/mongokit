/**
 * Build the declared indexes a database lacks: the one standard boot step for hosts that run with
 * `autoIndex: false` (production), so an index declared by the host, by a package (outbox, Better Auth
 * overlay, locks) or by `declareListIndexes` exists without a separate deploy script.
 *
 * Lab S1 (2026-12-12) found, in production configuration, 15 declared indexes never built: the outbox
 * claim index among them, which alone was 70% of all documents examined. Each module built only its own
 * models' indexes; models registered by packages were built by nobody.
 *
 * Rules:
 *   - Only MISSING indexes are created, one `createIndex` each (MongoDB 4.2+ builds without blocking reads
 *     and writes; a concurrent boot creating the same index is a no-op). Nothing is ever dropped.
 *   - A live index on the same keys with different options (`unique`, `partialFilterExpression`, collation,
 *     TTL) is reported as `incompatible` and left alone: changing it is a migration, not a boot step.
 *   - A model whose collection does not exist yet gets its indexes now (`createCollections`, default true):
 *     a unique index created after the first writes can already have admitted duplicates.
 *   - Never throws for one index: a failure is reported in `failed` and the next index is tried.
 */

import { warn } from '../utils/logger.js';
import {
  type IncompatibleIndex,
  type IndexVerifiableConnection,
  type IndexVerifiableModel,
  type IndexVerifyReport,
  type MissingIndex,
  type VerifyIndexesOptions,
  verifyIndexes,
} from './verify-indexes.js';

/** A model whose collection can create an index. */
export interface IndexBuildingModel extends IndexVerifiableModel {
  collection: IndexVerifiableModel['collection'] & {
    createIndex(key: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
  };
}

/** A connection whose models can create an index (Mongoose's `Connection` fits). */
export interface IndexBuildingConnection extends IndexVerifiableConnection {
  model(name: string): IndexBuildingModel;
}

export interface EnsureDeclaredIndexesOptions extends VerifyIndexesOptions {
  /** Create the indexes of a model whose collection does not exist yet (creates the collection). Default true. */
  createCollections?: boolean;
  /** Report what would be built; build nothing. */
  dryRun?: boolean;
  /** Log one line through mongokit's logger when something was built or failed (default true). */
  log?: boolean;
}

export interface EnsureDeclaredIndexesReport {
  /** The comparison it acted on. */
  verified: IndexVerifyReport;
  /** Created (or, with `dryRun`, would be created). */
  built: MissingIndex[];
  failed: Array<MissingIndex & { error: string }>;
  /** Same keys, different options: left as they are (a rebuild is a migration). */
  incompatible: IncompatibleIndex[];
}

export async function ensureDeclaredIndexes(
  connection: IndexBuildingConnection,
  options: EnsureDeclaredIndexesOptions = {},
): Promise<EnsureDeclaredIndexesReport> {
  const verified = await verifyIndexes(connection, options);
  const wanted = new Map<string, Set<string>>();
  const add = (model: string, key: string) => {
    const set = wanted.get(model) ?? new Set<string>();
    set.add(key);
    wanted.set(model, set);
  };
  for (const m of [...verified.missingUnique, ...verified.missingRegular]) add(m.model, m.key);
  if (options.createCollections !== false) {
    for (const name of verified.unreadable) {
      for (const [key] of connection.model(name).schema.indexes()) add(name, JSON.stringify(key));
    }
  }

  const built: MissingIndex[] = [];
  const failed: EnsureDeclaredIndexesReport['failed'] = [];
  for (const [name, keys] of wanted) {
    const model = connection.model(name);
    for (const [key, indexOptions] of model.schema.indexes()) {
      const keyText = JSON.stringify(key);
      if (!keys.has(keyText)) continue;
      const entry: MissingIndex = { model: name, collection: model.collection.name, key: keyText };
      if (options.dryRun) {
        built.push(entry);
        continue;
      }
      try {
        await model.collection.createIndex(key, { ...(indexOptions ?? {}) });
        built.push(entry);
      } catch (err) {
        failed.push({ ...entry, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  if (options.log !== false && (built.length > 0 || failed.length > 0) && !options.dryRun) {
    warn(
      `[mongokit] ensureDeclaredIndexes: built ${built.length} declared index(es) the database lacked` +
        (built.length ? ` (${built.map((b) => `${b.collection} ${b.key}`).join('; ')})` : '') +
        (failed.length
          ? `; ${failed.length} failed (${failed.map((f) => `${f.collection} ${f.key}: ${f.error}`).join('; ')})`
          : ''),
    );
  }
  return { verified, built, failed, incompatible: verified.incompatible };
}
