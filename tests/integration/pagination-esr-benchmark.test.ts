/**
 * Benchmark (docs/pagination.md, "Benchmark"): what the repository actually sends, explained, on 20,000 rows
 * with heavy ties, under the old index shape (`{ status: 1, reportedAt: -1 }`, IMS before) and the standard
 * one (`{ status: 1, reportedAt: -1, _id: -1 }`, declared through `declareListIndexes`).
 *
 * With the standard index every page has no SORT stage and examines what it returns (+1 for hasMore; plus
 * the skipped rows on an offset page). With the old shape the tiebreaker forces an in-memory sort of every
 * matching row on every page. `BENCH_ROWS` scales it; the table is printed to stderr.
 */

import mongoose, { type Connection, type Model, Schema } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { declareListIndexes, Repository } from '../../src/index.js';
import { explainCommands } from '../../src/testkit/index.js';
import { connectDB, getMongoUri } from '../setup.js';

interface Row {
  status: string;
  priority: string;
  reportedAt: Date;
}

const ROWS = Number(process.env.BENCH_ROWS ?? 20_000);
const LIMIT = 20;
let conn: Connection;
let Old: Model<Row>;
let Esr: Model<Row>;

beforeAll(async () => {
  await connectDB();
  conn = await mongoose.createConnection(getMongoUri(), { monitorCommands: true }).asPromise();
  const fields = { status: String, priority: String, reportedAt: Date };
  const old = new Schema<Row>(fields);
  old.index({ status: 1, reportedAt: -1 });
  old.index({ reportedAt: -1 });
  old.index({ priority: 1, reportedAt: -1 });
  Old = conn.model<Row>('BenchOldIdx', old);
  const esr = new Schema<Row>(fields);
  declareListIndexes(esr, { filters: ['status', 'priority'], sorts: ['-reportedAt'] });
  Esr = conn.model<Row>('BenchEsrIdx', esr);
  const docs = Array.from({ length: ROWS }, (_, i) => ({
    status: ['reported', 'validated', 'assigned', 'closed'][i % 4] as string,
    priority: ['p1', 'p2', 'p3', 'p4'][Math.floor(i / 7) % 4] as string,
    // 200 rows share each timestamp: the ties the tiebreaker exists for.
    reportedAt: new Date(Date.UTC(2026, 0, 1) + Math.floor(i / 200) * 60_000),
  }));
  for (const M of [Old, Esr]) {
    await M.deleteMany({});
    await M.syncIndexes();
    for (let i = 0; i < docs.length; i += 5000) await M.insertMany(docs.slice(i, i + 5000));
  }
}, 180_000);

afterAll(async () => {
  await Old.collection.drop().catch(() => undefined);
  await Esr.collection.drop().catch(() => undefined);
  await conn.close();
});

interface Measure {
  scenario: string;
  index: string;
  docsExamined: number;
  keysExamined: number;
  nReturned: number;
  sort: boolean;
  ms: number;
}

type Run = (repo: Repository<Row>, after: string | undefined) => Promise<unknown>;

async function measure(
  M: Model<Row>,
  run: Run,
  deep?: Record<string, unknown>,
): Promise<Omit<Measure, 'scenario' | 'index'>> {
  const repo = new Repository<Row>(M);
  // The cursor is minted BEFORE the measured call: only the page's own queries are explained.
  const after = deep ? await cursorAt(repo, deep, 4000) : undefined;
  const { explains } = await explainCommands(() => run(repo, after), {
    connection: conn,
    commands: ['find'],
  });
  // A segmented continuation is several finds: sum them.
  let docs = 0;
  let keys = 0;
  let n = 0;
  let sort = false;
  for (const e of explains) {
    const s = e.explain.executionStats as {
      totalDocsExamined: number;
      totalKeysExamined: number;
      nReturned: number;
    };
    docs += s.totalDocsExamined;
    keys += s.totalKeysExamined;
    n += s.nReturned;
    // The WINNING plan only: rejected alternatives may sort.
    sort ||= JSON.stringify(
      (e.explain.queryPlanner as { winningPlan: unknown }).winningPlan,
    ).includes('"stage":"SORT"');
  }
  const t0 = performance.now();
  await run(repo, after);
  return {
    docsExamined: docs,
    keysExamined: keys,
    nReturned: n,
    sort,
    ms: +(performance.now() - t0).toFixed(1),
  };
}

async function cursorAt(
  repo: Repository<Row>,
  filters: Record<string, unknown>,
  rowsDeep: number,
): Promise<string> {
  const rows = await repo.Model.find(filters)
    .sort({ reportedAt: -1, _id: -1 })
    .skip(rowsDeep)
    .limit(1)
    .lean();
  return repo.keysetCursor(rows[0], { sort: { reportedAt: -1 }, filters });
}

const SCENARIOS: Array<[string, Run, Record<string, unknown>?]> = [
  [
    'offset p1 status=',
    (r) =>
      r.getAll({
        filters: { status: 'reported' },
        sort: { reportedAt: -1 },
        page: 1,
        limit: LIMIT,
        countStrategy: 'none',
      }),
  ],
  [
    'offset p10 status=',
    (r) =>
      r.getAll({
        filters: { status: 'reported' },
        sort: { reportedAt: -1 },
        page: 10,
        limit: LIMIT,
        countStrategy: 'none',
      }),
  ],
  [
    'offset p1 unfiltered',
    (r) => r.getAll({ sort: { reportedAt: -1 }, page: 1, limit: LIMIT, countStrategy: 'none' }),
  ],
  [
    'keyset first status=',
    (r) =>
      r.getAll({
        filters: { status: 'reported' },
        sort: { reportedAt: -1 },
        limit: LIMIT,
        mode: 'keyset',
      }),
  ],
  [
    'keyset deep status= (row 4000)',
    (r, after) =>
      r.getAll({ filters: { status: 'reported' }, sort: { reportedAt: -1 }, limit: LIMIT, after }),
    { status: 'reported' },
  ],
  [
    'keyset deep priority= (row 4000)',
    (r, after) =>
      r.getAll({ filters: { priority: 'p2' }, sort: { reportedAt: -1 }, limit: LIMIT, after }),
    { priority: 'p2' },
  ],
];

describe(`ESR + _id index vs the old shape (${ROWS} rows, ${LIMIT} per page)`, () => {
  const results: Measure[] = [];

  it('measures every scenario on both indexes', async () => {
    for (const [scenario, run, deep] of SCENARIOS) {
      for (const [index, M] of [
        ['old {status,reportedAt}', Old],
        ['ESR {status,reportedAt,_id}', Esr],
      ] as const) {
        results.push({ scenario, index, ...(await measure(M, run, deep)) });
      }
    }
    process.stderr.write(
      `\n${['scenario', 'index', 'docsExamined', 'keysExamined', 'nReturned', 'SORT', 'ms'].join(' | ')}\n${results
        .map((r) =>
          [
            r.scenario,
            r.index,
            r.docsExamined,
            r.keysExamined,
            r.nReturned,
            r.sort ? 'yes' : 'no',
            r.ms,
          ].join(' | '),
        )
        .join('\n')}\n`,
    );
  }, 180_000);

  it('the ESR + _id index: no SORT stage, docs examined = returned (+ skipped rows on offset)', () => {
    for (const r of results.filter((x) => x.index.startsWith('ESR'))) {
      expect(r.sort, r.scenario).toBe(false);
      const skipped = r.scenario.startsWith('offset p10') ? 9 * LIMIT : 0;
      // A continuation's `$or` is merged from one index scan per branch, each reading one look-ahead row.
      const lookAhead = r.scenario.includes('deep') ? 3 : 0;
      expect(r.docsExamined, r.scenario).toBeLessThanOrEqual(r.nReturned + skipped + lookAhead);
    }
  });

  it('the old shape: an in-memory SORT over every matching row on filtered pages', () => {
    for (const r of results.filter(
      (x) => x.index.startsWith('old') && x.scenario.includes('status='),
    )) {
      expect(r.sort, r.scenario).toBe(true);
      expect(r.docsExamined, r.scenario).toBeGreaterThan(20 * r.nReturned);
    }
  });
});
