/**
 * Passive query-plan watch for dev and test runs: every read (and, opt-in, every write's match) a whole
 * app issues is explained in the background and flagged when it scans. `assertQueryPlan` gates ONE call a
 * test names; this watches EVERYTHING a suite or a local load run sends, including raw driver calls that
 * never pass through a repository (`model.collection.find`, aggregations, Better Auth's adapter).
 *
 * Flagged (a violation), once the examined count reaches `minExamined`:
 *   - a forbidden plan stage (default `COLLSCAN`, and `SORT`, a blocking in-memory sort);
 *   - `docsExamined / max(nReturned, 1)` above `maxExaminedRatio` (default 10): the index does not
 *     narrow the query to what it returns (a filter or sort no index serves).
 *
 * Cost: one `explain` per sampled command, after it ran. Each query SHAPE (collection, command, filter
 * keys and operators without values, sort keys) is explained at most `samplesPerShape` times, so a load
 * run pays a bounded number of explains. Opt-in only: nothing runs unless this is called, and the
 * connection must be opened with `{ monitorCommands: true }`, which production does not set.
 *
 * ```ts
 * const watch = watchQueryPlans({ connection });   // dev server boot or a test's beforeAll
 * // ... run the suite / the load ...
 * await watch.settle();
 * watch.assertClean();                              // or read watch.violations() / watch.shapes()
 * watch.stop();
 * ```
 */

import type { Connection } from 'mongoose';
import {
  collectPlanNodes,
  explainTargets,
  type PlanNode,
  type RecordedCommand,
} from './query-plan.js';

const DEFAULT_COMMANDS = ['find', 'aggregate', 'count', 'distinct'] as const;
const WATCHABLE = new Set([
  'find',
  'aggregate',
  'count',
  'distinct',
  'findAndModify',
  'update',
  'delete',
]);
const LOGICAL = new Set(['$and', '$or', '$nor', '$not', '$elemMatch']);

export interface WatchQueryPlansOptions {
  /** Opened with `{ monitorCommands: true }` (refused otherwise: nothing could be observed). */
  connection: Connection;
  /** Commands to watch. Default the reads: `find`, `aggregate`, `count`, `distinct`. Add `findAndModify`, `update`, `delete` for writes. */
  commands?: readonly string[];
  /** Only these collections (default every one). */
  collections?: readonly string[];
  /** Plan stages that are a violation once `minExamined` is reached. Default `['COLLSCAN', 'SORT']`. */
  forbid?: readonly string[];
  /** Flag when documents examined exceed this multiple of documents returned. Default 10. */
  maxExaminedRatio?: number;
  /** Below this many documents (or keys) examined nothing is flagged: a tiny collection may scan. Default 100. */
  minExamined?: number;
  /** Explain each query shape at most this many times. Default 3. */
  samplesPerShape?: number;
  /** Shapes to accept as they are (a deliberate full read: a report over a range). */
  ignore?: (shape: QueryShapeStats) => boolean;
  /** Called for every violation (after `ignore`). Default: collected only; read `violations()`. */
  onViolation?: (violation: QueryPlanViolation) => void;
}

export interface QueryShapeStats {
  /** `<collection> <command> <filter shape> sort=<keys>` */
  shape: string;
  collection: string;
  command: string;
  /** Commands seen with this shape (all of them, not only the explained ones). */
  seen: number;
  explained: number;
  /** Sums over the explained samples. */
  docsExamined: number;
  keysExamined: number;
  nReturned: number;
  /** Plan stages of the last explained sample, root first. */
  stages: string[];
  /** Index key patterns used by the last explained sample. */
  indexes: string[][];
}

export interface QueryPlanViolation {
  shape: string;
  collection: string;
  command: string;
  reason: string;
  docsExamined: number;
  keysExamined: number;
  nReturned: number;
  stages: string[];
  /** The command as explained (session fields stripped); values are the sample's, never logged by this module. */
  explained: Record<string, unknown>;
}

export interface QueryPlanWatch {
  /** Wait for the explains already queued. */
  settle(): Promise<void>;
  /** Detach from the connection (queued explains still finish; `settle()` waits for them). */
  stop(): void;
  violations(): QueryPlanViolation[];
  /** Every shape seen, most documents examined first. */
  shapes(): QueryShapeStats[];
  /** Throw one error listing every violation (code `mongokit.testkit.plan_watch`). */
  assertClean(): void;
}

/** A filter's keys and operators without its values, keys sorted: `{status:?,$or:[{a:?}]}`. */
export function shapeOf(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== 'object' || depth > 8) return '?';
  if (Array.isArray(value)) return value.length > 0 ? [shapeOf(value[0], depth + 1)] : [];
  const bson = (value as { _bsontype?: unknown })._bsontype;
  if (bson !== undefined || value instanceof Date || value instanceof RegExp) return '?';
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const inner = (value as Record<string, unknown>)[key];
    out[key] = key.startsWith('$') && !LOGICAL.has(key) ? '?' : shapeOf(inner, depth + 1);
  }
  return out;
}

function filterOf(name: string, command: Record<string, unknown>): unknown {
  if (name === 'find' || name === 'count' || name === 'distinct')
    return command.filter ?? command.query ?? {};
  if (name === 'findAndModify') return command.query ?? {};
  if (name === 'aggregate') {
    const first = (command.pipeline as Array<Record<string, unknown>> | undefined)?.[0];
    return first && '$match' in first ? first.$match : {};
  }
  const list = (command.updates ?? command.deletes) as Array<{ q?: unknown }> | undefined;
  return list?.[0]?.q ?? {};
}

function sortOf(command: Record<string, unknown>): string {
  const sort = command.sort as Map<string, unknown> | Record<string, unknown> | undefined;
  if (!sort) return '';
  const entries = sort instanceof Map ? [...sort.entries()] : Object.entries(sort);
  return entries.map(([k, v]) => `${k}:${String(v)}`).join(',');
}

/** The figures of an explain: the top-level executionStats, else the first nested one (an aggregate's `$cursor`). */
function statsOf(explain: Record<string, unknown>): {
  docs: number;
  keys: number;
  returned: number;
} {
  const found: Array<Record<string, unknown>> = [];
  const walk = (node: unknown) => {
    if (found.length > 0 || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const n of node) walk(n);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (obj.executionStats && typeof obj.executionStats === 'object') {
      found.push(obj.executionStats as Record<string, unknown>);
      return;
    }
    for (const v of Object.values(obj)) walk(v);
  };
  walk(explain);
  const s = found[0] ?? {};
  // An aggregate's `nReturned` in the explain is what the cursor stage returned to the pipeline; the
  // pipeline may reduce it further ($group). That is still the honest "read N to answer" figure.
  return {
    docs: Number(s.totalDocsExamined ?? 0),
    keys: Number(s.totalKeysExamined ?? 0),
    returned: Number(s.nReturned ?? 0),
  };
}

export function watchQueryPlans(options: WatchQueryPlansOptions): QueryPlanWatch {
  const { connection } = options;
  const client = connection.getClient();
  if ((client.options as { monitorCommands?: boolean }).monitorCommands !== true) {
    throw new Error(
      '[mongokit/testkit] watchQueryPlans needs a connection opened with { monitorCommands: true }',
    );
  }
  const names = new Set(options.commands ?? DEFAULT_COMMANDS);
  for (const name of names) {
    if (!WATCHABLE.has(name)) throw new Error(`[mongokit/testkit] '${name}' cannot be watched`);
  }
  const forbid = options.forbid ?? ['COLLSCAN', 'SORT'];
  const ratio = options.maxExaminedRatio ?? 10;
  const minExamined = options.minExamined ?? 100;
  const perShape = options.samplesPerShape ?? 3;
  const dbName = connection.db?.databaseName;
  const stats = new Map<string, QueryShapeStats>();
  const found: QueryPlanViolation[] = [];
  let queue: Promise<void> = Promise.resolve();

  const explainOne = async (shape: QueryShapeStats, c: RecordedCommand) => {
    const db = connection.db;
    if (!db) return;
    for (const target of explainTargets(c)) {
      let explain: Record<string, unknown>;
      try {
        explain = (await db.command({ explain: target, verbosity: 'executionStats' })) as Record<
          string,
          unknown
        >;
      } catch {
        return; // the collection went away, a transaction-only command: not this watch's concern
      }
      const nodes: PlanNode[] = [];
      const planner = (explain.queryPlanner as Record<string, unknown> | undefined) ?? explain;
      collectPlanNodes(planner, nodes);
      const stages = nodes.map((n) => n.stage as string);
      const indexes = nodes
        .filter((n) => n.keyPattern && typeof n.keyPattern === 'object')
        .map((n) => Object.keys(n.keyPattern as Record<string, unknown>));
      const { docs, keys, returned } = statsOf(explain);
      shape.explained++;
      shape.docsExamined += docs;
      shape.keysExamined += keys;
      shape.nReturned += returned;
      shape.stages = stages;
      shape.indexes = indexes;
      if (Math.max(docs, keys) < minExamined) continue;
      const reasons: string[] = [];
      for (const stage of forbid) if (stages.includes(stage)) reasons.push(`plan has ${stage}`);
      if (c.name !== 'count' && docs / Math.max(returned, 1) > ratio) {
        reasons.push(`examined ${docs} documents to return ${returned}`);
      }
      if (reasons.length === 0 || options.ignore?.(shape)) continue;
      const violation: QueryPlanViolation = {
        shape: shape.shape,
        collection: shape.collection,
        command: shape.command,
        reason: reasons.join('; '),
        docsExamined: docs,
        keysExamined: keys,
        nReturned: returned,
        stages,
        explained: target,
      };
      found.push(violation);
      options.onViolation?.(violation);
    }
  };

  const listener = (event: {
    commandName: string;
    command: Record<string, unknown>;
    databaseName?: string;
  }) => {
    if (!names.has(event.commandName)) return;
    if (dbName && event.databaseName && event.databaseName !== dbName) return;
    const target = event.command[event.commandName];
    if (typeof target !== 'string') return;
    if (options.collections && !options.collections.includes(target)) return;
    const key = `${target} ${event.commandName} ${JSON.stringify(shapeOf(filterOf(event.commandName, event.command)))} sort=${sortOf(event.command)}`;
    let shape = stats.get(key);
    if (!shape) {
      shape = {
        shape: key,
        collection: target,
        command: event.commandName,
        seen: 0,
        explained: 0,
        docsExamined: 0,
        keysExamined: 0,
        nReturned: 0,
        stages: [],
        indexes: [],
      };
      stats.set(key, shape);
    }
    shape.seen++;
    if (shape.seen > perShape) return;
    const recorded: RecordedCommand = {
      name: event.commandName,
      collection: target,
      command: event.command,
    };
    const s = shape;
    queue = queue.then(() => explainOne(s, recorded)).catch(() => undefined);
  };

  client.on('commandStarted', listener);
  return {
    settle: () => queue,
    stop: () => {
      client.off('commandStarted', listener);
    },
    violations: () => [...found],
    shapes: () => [...stats.values()].sort((a, b) => b.docsExamined - a.docsExamined),
    assertClean: () => {
      if (found.length === 0) return;
      const lines = found.map((v) => `${v.shape}: ${v.reason} (stages ${v.stages.join('>')})`);
      const error = new Error(
        `[mongokit/testkit] query plan watch found ${found.length} scan(s):\n  ${lines.join('\n  ')}`,
      );
      Object.assign(error, { code: 'mongokit.testkit.plan_watch', violations: [...found] });
      throw error;
    },
  };
}

/**
 * A command counter for budgets: `count()` is the number of commands started on the connection since
 * the call (excluding handshakes and session housekeeping). Pair with arc's `measureRoute` counters.
 * Needs `{ monitorCommands: true }`.
 */
export function countCommands(connection: Connection): { count: () => number; stop: () => void } {
  const client = connection.getClient();
  if ((client.options as { monitorCommands?: boolean }).monitorCommands !== true) {
    throw new Error(
      '[mongokit/testkit] countCommands needs a connection opened with { monitorCommands: true }',
    );
  }
  const SKIP = new Set([
    'hello',
    'isMaster',
    'ismaster',
    'ping',
    'endSessions',
    'saslStart',
    'saslContinue',
    'killCursors',
  ]);
  let n = 0;
  const listener = (event: { commandName: string }) => {
    if (!SKIP.has(event.commandName)) n++;
  };
  client.on('commandStarted', listener);
  return { count: () => n, stop: () => client.off('commandStarted', listener) };
}
