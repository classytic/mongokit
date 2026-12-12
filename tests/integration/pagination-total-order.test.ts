/**
 * The pagination standard's correctness properties (docs/pagination.md), against a real server:
 *
 *   - every paginated sort is a TOTAL order (the `_id` tiebreaker), so a forward keyset walk, a backward
 *     keyset walk and offset pages each return every row exactly once, in the order of one full sorted read;
 *   - null and missing sort values are one position (MongoDB sorts them together, lowest), never a gap or
 *     a repeat at the boundary (the Mixmax mongo-cursor-pagination #377 class of bug);
 *   - mixed directions work per position;
 *   - rows inserted DURING a walk never make it repeat a row or go backwards, and every row present at the
 *     start is still reached.
 *
 * Property style: seeded random datasets (many ties: 3 to 5 values per key, plus null and missing), random
 * page sizes, every sort below, with and without an equality filter, and with the list indexes declared
 * through `declareListIndexes` on one model and no index on the other (the plan must not change the rows).
 */

import mongoose, { type Model, Schema, Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { declareListIndexes, Repository } from '../../src/index.js';
import { connectDB, createTestModel } from '../setup.js';

type Dir = 1 | -1;
interface Row {
  _id: Types.ObjectId;
  g: string;
  a?: number | null;
  b?: string | null;
  d?: Date | null;
}

const SORTS: Array<Record<string, Dir>> = [
  { a: 1 },
  { a: -1 },
  { a: 1, b: -1 },
  { a: -1, d: 1 },
  { b: 1, a: -1, d: -1 },
  { d: -1 },
  { b: -1, _id: 1 },
];
const RUNS = Number(process.env.PAGINATION_PROPERTY_RUNS ?? 4);

/** mulberry32: a seeded PRNG so a failure names a reproducible seed. */
function prng(seed: number) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(rand: () => number, xs: readonly T[]): T =>
  xs[Math.floor(rand() * xs.length)] as T;
const MISSING = Symbol('missing');
const D1 = new Date('2026-01-01T00:00:00Z');
const D2 = new Date('2026-06-01T00:00:00Z');

function makeRow(rand: () => number): Record<string, unknown> {
  const row: Record<string, unknown> = { _id: new Types.ObjectId(), g: pick(rand, ['g1', 'g2']) };
  const a = pick(rand, [MISSING, null, 1, 2, 3] as const);
  const b = pick(rand, [MISSING, null, 'x', 'y', 'Y'] as const);
  const d = pick(rand, [MISSING, null, D1, D2] as const);
  if (a !== MISSING) row.a = a;
  if (b !== MISSING) row.b = b;
  if (d !== MISSING) row.d = d;
  return row;
}

/** The sort the server receives: `_id` appended in the last key's direction. */
function total(sort: Record<string, Dir>): Record<string, Dir> {
  if ('_id' in sort) return sort;
  const keys = Object.keys(sort);
  return { ...sort, _id: sort[keys[keys.length - 1] as string] as Dir };
}

/** MongoDB's order for one key holding one BSON type plus null/missing (which sort together, lowest). */
function cmpValue(x: unknown, y: unknown): number {
  const nx = x === null || x === undefined;
  const ny = y === null || y === undefined;
  if (nx || ny) return nx === ny ? 0 : nx ? -1 : 1;
  if (x instanceof Date && y instanceof Date) return x.getTime() - y.getTime();
  if (x instanceof Types.ObjectId && y instanceof Types.ObjectId)
    return x.toHexString() < y.toHexString() ? -1 : x.toHexString() > y.toHexString() ? 1 : 0;
  return (x as number | string) < (y as number | string) ? -1 : x === y ? 0 : 1;
}
function comparator(sort: Record<string, Dir>) {
  const s = total(sort);
  return (p: Row, q: Row) => {
    for (const [k, dir] of Object.entries(s)) {
      const c = cmpValue((p as never)[k], (q as never)[k]);
      if (c !== 0) return c * dir;
    }
    return 0;
  };
}

const ids = (rows: Row[]) => rows.map((r) => String(r._id));

let Indexed: Model<Row>;
let Bare: Model<Row>;

beforeAll(async () => {
  await connectDB();
  const fields = { g: String, a: Number, b: String, d: Date };
  const indexed = new Schema<Row>(fields);
  // The standard API: ESR + _id indexes for every sort, unfiltered and filtered by g.
  declareListIndexes(indexed, { filters: ['g'], sorts: SORTS, maxIndexes: 20 });
  Indexed = await createTestModel<Row>('TotalOrderIndexed', indexed);
  Bare = await createTestModel<Row>('TotalOrderBare', new Schema<Row>(fields));
}, 60_000);

afterAll(async () => {
  await Indexed?.deleteMany({});
  await Bare?.deleteMany({});
});

async function seed(M: Model<Row>, rand: () => number, n: number): Promise<void> {
  await M.deleteMany({});
  // Raw driver insert: Mongoose would not keep "missing" distinct from null.
  await M.collection.insertMany(Array.from({ length: n }, () => makeRow(rand)));
}

async function oracle(M: Model<Row>, filters: Record<string, unknown>, sort: Record<string, Dir>) {
  const rows = (await M.find(filters).sort(total(sort)).lean()) as Row[];
  // The JS model of MongoDB's order must agree with the server's, or the properties prove nothing.
  expect(ids([...rows].sort(comparator(sort)))).toEqual(ids(rows));
  return rows;
}

async function walkForward(
  repo: Repository<Row>,
  filters: Record<string, unknown>,
  sort: Record<string, Dir>,
  rand: () => number,
  between?: () => Promise<void>,
) {
  const seen: Row[] = [];
  let after: string | undefined;
  for (let guard = 0; guard < 1000; guard++) {
    const limit = 1 + Math.floor(rand() * 9);
    const page = (await repo.getAll({
      filters,
      sort,
      limit,
      mode: 'keyset',
      ...(after ? { after } : {}),
    })) as { data: Row[]; next: string | null; hasMore: boolean };
    seen.push(...page.data);
    if (!page.hasMore) return seen;
    after = page.next ?? undefined;
    await between?.();
  }
  throw new Error('walk did not end');
}

const MODELS = () =>
  [
    ['indexed', Indexed],
    ['bare', Bare],
  ] as const;

describe('every paginated walk returns each row exactly once, in total order', () => {
  for (let run = 0; run < RUNS; run++) {
    it(`seed ${run}: forward, backward and offset, every sort, filtered and not`, async () => {
      for (const [label, M] of MODELS()) {
        const rand = prng(1000 + run);
        await seed(M, rand, 30 + Math.floor(rand() * 90));
        const repo = new Repository<Row>(M);
        for (const sort of SORTS) {
          for (const filters of [{}, { g: 'g1' }] as Array<Record<string, unknown>>) {
            const where = `${label} sort=${JSON.stringify(sort)} filters=${JSON.stringify(filters)}`;
            const expected = ids(await oracle(M, filters, sort));

            // Forward keyset.
            expect(ids(await walkForward(repo, filters, sort, rand)), `forward ${where}`).toEqual(
              expected,
            );

            // Backward keyset, from a cursor on the last row.
            if (expected.length > 1) {
              const all = (await M.find(filters).sort(total(sort)).lean()) as Row[];
              const last = all[all.length - 1] as Row;
              let before: string | undefined = await repo.keysetCursor(last, { sort, filters });
              const back: Row[] = [];
              for (let guard = 0; guard < 1000 && before; guard++) {
                const page = (await repo.getAll({
                  filters,
                  sort,
                  limit: 1 + Math.floor(rand() * 9),
                  before,
                })) as { data: Row[]; prev: string | null; hasPrev: boolean };
                back.unshift(...page.data);
                before = page.hasPrev ? (page.prev ?? undefined) : undefined;
              }
              expect([...ids(back), String(last._id)], `backward ${where}`).toEqual(expected);
            }

            // Offset pages, deterministic through the same tiebreaker.
            const limit = 1 + Math.floor(rand() * 9);
            const offset: Row[] = [];
            for (let p = 1; p <= Math.ceil(expected.length / limit) + 1; p++) {
              const page = (await repo.getAll({
                filters,
                sort,
                page: p,
                limit,
                mode: 'offset',
                countStrategy: 'none',
              })) as { data: Row[] };
              offset.push(...page.data);
            }
            expect(ids(offset), `offset ${where}`).toEqual(expected);
          }
        }
      }
    }, 120_000);
  }
});

describe('rows inserted during a walk never cause a repeat, a skip or a step backwards', () => {
  for (let run = 0; run < RUNS; run++) {
    it(`seed ${run}: concurrent inserts between pages`, async () => {
      for (const [label, M] of MODELS()) {
        const rand = prng(5000 + run);
        await seed(M, rand, 60);
        const repo = new Repository<Row>(M);
        for (const sort of SORTS) {
          const where = `${label} sort=${JSON.stringify(sort)}`;
          const before = ids(await oracle(M, {}, sort));
          const seen = await walkForward(repo, {}, sort, rand, async () => {
            // A burst of writers: rows landing before, at and after the cursor's position.
            await M.collection.insertMany(Array.from({ length: 3 }, () => makeRow(rand)));
          });
          const seenIds = ids(seen);
          expect(new Set(seenIds).size, `no repeats ${where}`).toBe(seenIds.length);
          for (const id of before) expect(seenIds, `reached ${id} ${where}`).toContain(id);
          const cmp = comparator(sort);
          for (let i = 1; i < seen.length; i++) {
            expect(
              cmp(seen[i - 1] as Row, seen[i] as Row),
              `ascending at ${i} ${where}`,
            ).toBeLessThan(0);
          }
        }
      }
    }, 120_000);
  }
});

describe('null and missing are one sort position', () => {
  it('a walk across the null / missing boundary, in both directions, with page size 1', async () => {
    const M = Indexed;
    await M.deleteMany({});
    // Interleave missing, null and typed values so every page boundary lands on the edge at least once.
    const docs = Array.from({ length: 24 }, (_, i) => {
      const doc: Record<string, unknown> = { _id: new Types.ObjectId(), g: 'g1' };
      if (i % 3 === 1) doc.a = null;
      if (i % 3 === 2) doc.a = i % 2;
      return doc;
    });
    await M.collection.insertMany(docs);
    const repo = new Repository<Row>(M);
    for (const sort of [{ a: 1 }, { a: -1 }] as Array<Record<string, Dir>>) {
      const expected = ids(await oracle(M, {}, sort));
      const rand = () => 0; // limit 1 on every page
      expect(ids(await walkForward(repo, {}, sort, rand))).toEqual(expected);
    }
  });
});

afterAll(async () => {
  // Leave the shared connection as found.
  if (mongoose.connection.readyState === 1) await Bare?.collection.drop().catch(() => undefined);
});
