/**
 * Offset pages ALWAYS end the sort with the unique `_id` tiebreaker (docs/pagination.md, "Total order"),
 * and the speed comes from the index, not from dropping the tiebreaker: an ESR index ending in `_id`
 * (`{ status: 1, reportedAt: -1, _id: -1 }`) serves the page from the index, while an index stopping at the
 * sort field (`{ status: 1, reportedAt: -1 }`, IMS lab S1, 2026-12-12) makes every page read and sort every
 * matching row. Asserted on the commands actually sent and on their explain; pages over ties partition the
 * rows either way.
 */

import mongoose, { type Connection, type Model, Schema } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Repository } from '../../src/index.js';
import { explainCommands, recordCommands } from '../../src/testkit/index.js';
import { connectDB, getMongoUri } from '../setup.js';

interface IDoc {
  status: string;
  reportedAt: Date;
  code: string;
  n: number;
}

const DOCS = 900;

describe('offset pages are a total order; the ESR + _id index keeps them cheap', () => {
  let conn: Connection;
  let Plain: Model<IDoc>;
  let WithId: Model<IDoc>;

  const seed = (i: number): IDoc => ({
    status: ['reported', 'validated', 'closed'][i % 3] as string,
    // Ties: every 3 consecutive rows of one status share a timestamp.
    reportedAt: new Date(Date.UTC(2026, 0, 1, 0, Math.floor(i / 9))),
    code: `c${i % 50}`,
    n: i,
  });

  beforeAll(async () => {
    await connectDB();
    conn = await mongoose.createConnection(getMongoUri(), { monitorCommands: true }).asPromise();
    const plain = new Schema<IDoc>({ status: String, reportedAt: Date, code: String, n: Number });
    plain.index({ status: 1, reportedAt: -1 });
    Plain = conn.model<IDoc>('OffsetTiebreakPlain', plain);
    const withId = new Schema<IDoc>({ status: String, reportedAt: Date, code: String, n: Number });
    withId.index({ status: 1, reportedAt: -1, _id: -1 });
    WithId = conn.model<IDoc>('OffsetTiebreakWithId', withId);
    for (const M of [Plain, WithId]) {
      await M.deleteMany({});
      await M.syncIndexes();
      await M.insertMany(Array.from({ length: DOCS }, (_, i) => seed(i)));
    }
  }, 60_000);
  afterAll(async () => {
    await Plain.deleteMany({});
    await WithId.deleteMany({});
    await conn.close();
  });

  const page = (
    M: Model<IDoc>,
    p: number,
    filters: Record<string, unknown> = { status: 'reported' },
  ) =>
    new Repository<IDoc>(M).getAll({
      filters,
      sort: { reportedAt: -1 },
      page: p,
      limit: 20,
      countStrategy: 'none',
    });

  const sentSort = async (fn: () => Promise<unknown>) => {
    const { commands } = await recordCommands(conn, fn);
    const sort = commands.find((c) => c.name === 'find')?.command.sort as
      | Map<string, number>
      | Record<string, number>;
    return sort instanceof Map ? Object.fromEntries(sort) : sort;
  };

  const plan = async (fn: () => Promise<unknown>) => {
    const { explains } = await explainCommands(fn, { connection: conn, commands: ['find'] });
    const stats = explains[0]?.explain.executionStats as {
      totalDocsExamined: number;
      nReturned: number;
    };
    return {
      examined: stats.totalDocsExamined,
      returned: stats.nReturned,
      blockingSort: JSON.stringify(
        (explains[0]?.explain.queryPlanner as { winningPlan?: unknown } | undefined)?.winningPlan,
      ).includes('"stage":"SORT"'),
    };
  };

  it('every page sends the tiebreaker, whatever the indexes', async () => {
    expect(await sentSort(() => page(Plain, 1))).toEqual({ reportedAt: -1, _id: -1 });
    expect(await sentSort(() => page(WithId, 1))).toEqual({ reportedAt: -1, _id: -1 });
  });

  it('ESR index ending in _id: no SORT stage, examines only the page (+1)', async () => {
    for (const p of [1, 5]) {
      const r = await plan(() => page(WithId, p));
      expect(r.blockingSort).toBe(false);
      // Never more than the skipped rows plus the page (+1): the offset cost, linear in the page number.
      expect(r.examined).toBeLessThanOrEqual((p - 1) * 20 + 21);
    }
  });

  it('index stopping at the sort field: an in-memory SORT over every matching row (the cost to fix)', async () => {
    const r = await plan(() => page(Plain, 1));
    expect(r.blockingSort).toBe(true);
    expect(r.examined).toBe(DOCS / 3);
  });

  it('a sort a declared unique index makes total keeps its own order (the unique key is the tiebreaker)', async () => {
    const schema = new Schema({ incidentId: String, seq: Number });
    schema.index({ incidentId: 1, seq: 1 }, { unique: true });
    const Timeline = conn.model('OffsetTiebreakTimeline', schema);
    await Timeline.syncIndexes();
    await Timeline.deleteMany({});
    await Timeline.insertMany(
      Array.from({ length: 60 }, (_, i) => ({ incidentId: `i${i % 2}`, seq: Math.floor(i / 2) })),
    );
    const list = (filters: Record<string, unknown>) =>
      new Repository(Timeline).getAll({
        filters,
        sort: { seq: 1 },
        page: 1,
        limit: 10,
        countStrategy: 'none',
      });
    // Pinned by equality: total without _id, and served by the unique index.
    expect(await sentSort(() => list({ incidentId: 'i1' }))).toEqual({ seq: 1 });
    const r = await plan(() => list({ incidentId: 'i1' }));
    expect(r.blockingSort).toBe(false);
    // `$in` pins nothing (two incidents share every seq): the tiebreaker stays.
    expect(await sentSort(() => list({ incidentId: { $in: ['i0', 'i1'] } }))).toEqual({
      seq: 1,
      _id: 1,
    });
    await Timeline.collection.drop();
  });

  it('pages over ties partition the rows (no row twice, none lost), with either index', async () => {
    for (const M of [Plain, WithId]) {
      const seen: string[] = [];
      for (let p = 1; p <= 16; p++) {
        const res = (await page(M, p)) as { data: Array<{ _id: unknown }> };
        seen.push(...res.data.map((d) => String(d._id)));
      }
      expect(seen.length).toBe(DOCS / 3);
      expect(new Set(seen).size).toBe(DOCS / 3);
    }
  });
});
