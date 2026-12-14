/**
 * One shared MongoDB for every test run on a machine, one database per run and worker.
 *
 * ## Why
 *
 * Each test run that boots its own mongod (mongodb-memory-server, or a Docker
 * container per project) pays a full server: mongod sizes its WiredTiger cache
 * at half of (RAM - 1 GB), so every one of them believes it may take half the
 * machine. Six project containers plus a memory server per test worker ran a
 * 32 GB development PC out of memory (single test mongods at 2 to 4.5 GB).
 *
 * The standard instead: ONE long-running server per machine (dev-infra's
 * `test-mongo`: a single-node replica set rst on 127.0.0.1:27101, data on tmpfs, cache capped)
 * and an isolated DATABASE per run and worker on it:
 *
 *     test_<project>_<runId>_<worker>[_<suffix>]
 *
 * `runId` starts with the run's start time (base36, 8 chars), so a cleanup can
 * age databases a killed run left behind (`dropTestDatabases({ olderThanMs })`).
 *
 * ## Modes (`TEST_MONGO`)
 *
 * - `shared` (default): use `TEST_MONGO_URI`, else `TEST_MONGO_SERVER_URI`. Not reachable
 *   = the run fails at once with the command that starts it. Never a silent
 *   fallback: a hidden memory server is exactly the cost this removes.
 * - `memory` (default when `CI` is set): ONE mongodb-memory-server replica set per
 *   run, started in globalSetup, cache capped at 0.25 GB. Never one per test file.
 *
 * ## Usage (vitest)
 *
 * ```ts
 * // tests/global-setup.ts
 * import { sharedTestMongo } from '@classytic/mongokit/testkit';
 * export const { setup, teardown } = sharedTestMongo({ project: 'billing' });
 *
 * // a test file (or a setupFile)
 * import { useTestDatabase } from '@classytic/mongokit/testkit';
 * const { uri } = useTestDatabase({ project: 'billing' });
 * await mongoose.connect(uri);
 * ```
 *
 * Hosts on `@classytic/arc-testkit`'s pool keep the pool and point its server
 * at the shared one (see `TEST_MONGO_SERVER_URI`, `testDatabaseName`, `dropTestDatabases`).
 */

import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import {
  type LaunchedMongoMemory,
  launchMongoMemory,
  type MmsServerLike,
  stopOnProcessExit,
} from './mongo-tmp.js';

/**
 * dev-infra's DEV data server (`dev-mongo`, persistent volume). Since 3.51.1 tests no longer default to it:
 * collection and index creation there pays a disk fsync in the Docker VM (3.9 s per 200 indexes, measured).
 */
export const DEV_MONGO_URI = 'mongodb://127.0.0.1:27100/?replicaSet=rs0';

/** dev-infra's shared TEST server (`test-mongo`, data on tmpfs: 0.8 s per 200 indexes). The tests' default. */
export const TEST_MONGO_SERVER_URI = 'mongodb://127.0.0.1:27101/?replicaSet=rst';

/** What a run prints when the shared server is down. */
export const DEV_MONGO_START_HINT =
  'start dev-infra: docker compose -f D:/projects/dev-infra/compose.yaml up -d ' +
  '(or opt in to one capped in-memory server for this run: TEST_MONGO=memory)';

/** WiredTiger cache of the `memory` fallback, in GB (mongod's own floor). */
export const TEST_MEMORY_CACHE_GB = 0.25;

/** A database name a test run owns: `test_<project>_<runId>_...`. Group 1 is the run's start (base36). */
const TEST_DB_PATTERN = /^test_[a-z0-9]+_([0-9a-z]{8})[0-9a-f]{4}(?:_|$)/;

export type TestMongoMode = 'shared' | 'memory';

/** `TEST_MONGO`, else `memory` under CI, else `shared`. */
export function testMongoMode(env: NodeJS.ProcessEnv = process.env): TestMongoMode {
  const raw = env.TEST_MONGO?.trim() || (env.CI ? 'memory' : 'shared');
  if (raw !== 'shared' && raw !== 'memory') {
    throw new Error(`[mongokit/testkit] TEST_MONGO must be "shared" or "memory", not "${raw}"`);
  }
  return raw;
}

/** The shared server's URI: `TEST_MONGO_URI`, else `TEST_MONGO_SERVER_URI`. */
export function sharedMongoUri(env: NodeJS.ProcessEnv = process.env): string {
  return env.TEST_MONGO_URI?.trim() || TEST_MONGO_SERVER_URI;
}

/**
 * This run's id, minted once and kept in `TEST_MONGO_RUN_ID` so vitest workers
 * (forked after globalSetup) inherit it. 8 base36 chars of the start time + 4 hex.
 */
export function testRunId(): string {
  const existing = process.env.TEST_MONGO_RUN_ID;
  if (existing) return existing;
  const id = `${Date.now().toString(36).padStart(8, '0')}${randomBytes(2).toString('hex')}`;
  process.env.TEST_MONGO_RUN_ID = id;
  return id;
}

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The worker id: vitest's pool id, else jest's, else the pid. */
function workerId(): string {
  return process.env.VITEST_POOL_ID ?? process.env.JEST_WORKER_ID ?? `p${process.pid}`;
}

/**
 * `test_<project>_<runId>_<worker>[_<suffix>]`, at most 63 characters (MongoDB's limit).
 * `project` and `suffix` keep `[a-z0-9]` only (the project takes at most 12).
 */
export function testDatabaseName(
  project: string,
  opts: { runId?: string; worker?: string | number; suffix?: string } = {},
): string {
  const p = slug(project).slice(0, 12);
  if (!p) throw new Error('[mongokit/testkit] testDatabaseName: project must contain [a-z0-9]');
  const parts = [
    'test',
    p,
    opts.runId ?? testRunId(),
    `w${slug(String(opts.worker ?? workerId()))}`,
  ];
  if (opts.suffix) parts.push(slug(opts.suffix));
  return parts.join('_').slice(0, 63);
}

/** Put `dbName` into a mongodb:// URI, keeping its query string. */
export function withDatabase(uri: string, dbName: string): string {
  const q = uri.indexOf('?');
  const query = q === -1 ? '' : uri.slice(q);
  let head = q === -1 ? uri : uri.slice(0, q);
  const slash = head.indexOf('/', head.indexOf('://') + 3);
  if (slash !== -1) head = head.slice(0, slash);
  return `${head}/${dbName}${query}`;
}

/** The run's start time encoded in a test database name, or undefined for any other name. */
export function testDatabaseStartedAt(name: string): number | undefined {
  const m = TEST_DB_PATTERN.exec(name);
  return m?.[1] ? Number.parseInt(m[1], 36) : undefined;
}

type Client = InstanceType<typeof mongoose.mongo.MongoClient>;

async function connectOrExplain(uri: string, timeoutMs = 2_000): Promise<Client> {
  const client = new mongoose.mongo.MongoClient(uri, { serverSelectionTimeoutMS: timeoutMs });
  try {
    await client.connect();
    return client;
  } catch {
    await client.close().catch(() => undefined);
    // The URI may hold credentials: never echo it.
    throw new Error(
      `[mongokit/testkit] the shared test MongoDB is not reachable: ${DEV_MONGO_START_HINT}`,
    );
  }
}

/** Whether a server answers at `uri` within `timeoutMs`. */
export async function isMongoReachable(
  uri: string = sharedMongoUri(),
  timeoutMs = 1_500,
): Promise<boolean> {
  try {
    const client = await connectOrExplain(uri, timeoutMs);
    await client.close();
    return true;
  } catch {
    return false;
  }
}

export interface DropTestDatabasesOptions {
  /** Server. Default `sharedMongoUri()`. */
  uri?: string;
  /** Only this project's databases. */
  project?: string;
  /** Only this run's databases. */
  runId?: string;
  /** Only databases whose run started longer ago than this. */
  olderThanMs?: number;
  /** Clock, for tests. */
  now?: number;
}

/**
 * Drop `test_<project>_<runId>_...` databases (never any other name) matching every given filter.
 * Returns the dropped names.
 */
export async function dropTestDatabases(options: DropTestDatabasesOptions = {}): Promise<string[]> {
  const client = await connectOrExplain(options.uri ?? sharedMongoUri());
  const now = options.now ?? Date.now();
  const prefix = options.project ? `test_${slug(options.project).slice(0, 12)}_` : 'test_';
  try {
    const { databases } = await client.db('admin').admin().listDatabases({ nameOnly: true });
    const dropped: string[] = [];
    for (const { name } of databases) {
      const startedAt = testDatabaseStartedAt(name);
      if (startedAt === undefined || !name.startsWith(prefix)) continue;
      if (
        options.runId &&
        !name.includes(`_${options.runId}_`) &&
        !name.endsWith(`_${options.runId}`)
      )
        continue;
      if (options.olderThanMs !== undefined && now - startedAt <= options.olderThanMs) continue;
      await client.db(name).dropDatabase();
      dropped.push(name);
    }
    return dropped;
  } finally {
    await client.close().catch(() => undefined);
  }
}

export interface SharedTestMongoOptions {
  /** Short project name, the `<project>` in database names (e.g. `ims`, `billing`). */
  project: string;
  /** Shared server URI. Default `sharedMongoUri()`. */
  uri?: string;
  /** Drop `test_*` databases of ANY project older than this at setup. Default 24 h; `0` = off. */
  staleAfterMs?: number;
}

export interface SharedTestMongo {
  /** vitest globalSetup `setup`: resolves the server and publishes `TEST_MONGO_BASE_URI` + `TEST_MONGO_RUN_ID`. */
  setup(): Promise<void>;
  /** vitest globalSetup `teardown`: drops this run's databases (shared) or stops the server (memory). */
  teardown(): Promise<void>;
}

/** The vitest globalSetup pair for the shared test MongoDB (see the module docs). */
export function sharedTestMongo(options: SharedTestMongoOptions): SharedTestMongo {
  let memory: LaunchedMongoMemory<MmsServerLike> | undefined;
  let untrack: (() => void) | undefined;
  return {
    async setup() {
      const runId = testRunId();
      if (testMongoMode() === 'memory') {
        const { MongoMemoryReplSet } = await import('mongodb-memory-server');
        memory = await launchMongoMemory(
          MongoMemoryReplSet as unknown as new (
            opts?: never,
          ) => MmsServerLike,
          'replset',
          {
            replSet: {
              count: 1,
              storageEngine: 'wiredTiger',
              args: [
                '--wiredTigerCacheSizeGB',
                String(TEST_MEMORY_CACHE_GB),
                '--setParameter',
                'diagnosticDataCollectionEnabled=false',
              ],
            },
          },
        );
        untrack = stopOnProcessExit(memory);
        process.env.TEST_MONGO_BASE_URI = memory.server.getUri();
        return;
      }
      const uri = options.uri ?? sharedMongoUri();
      const stale = options.staleAfterMs ?? 24 * 3_600_000;
      if (stale > 0) await dropTestDatabases({ uri, olderThanMs: stale });
      else await (await connectOrExplain(uri)).close();
      process.env.TEST_MONGO_BASE_URI = uri;
      process.env.TEST_MONGO_RUN_ID = runId;
    },
    async teardown() {
      if (memory) {
        await memory.stop();
        untrack?.();
        memory = undefined;
        return;
      }
      const runId = process.env.TEST_MONGO_RUN_ID;
      if (!runId) return;
      await dropTestDatabases({
        uri: options.uri ?? sharedMongoUri(),
        project: options.project,
        runId,
      }).catch(() => undefined);
    },
  };
}

export interface TestDatabase {
  /** Full URI with the database selected. */
  uri: string;
  dbName: string;
}

/**
 * This worker's database on the run's server: `test_<project>_<runId>_w<worker>[_<suffix>]`.
 * Needs `sharedTestMongo().setup()` in globalSetup (or `TEST_MONGO_BASE_URI`); without it, the
 * shared server is used directly (a single-process script).
 */
export function useTestDatabase(options: { project: string; suffix?: string }): TestDatabase {
  const base = process.env.TEST_MONGO_BASE_URI ?? sharedMongoUri();
  const dbName = testDatabaseName(options.project, { suffix: options.suffix });
  return { uri: withDatabase(base, dbName), dbName };
}
