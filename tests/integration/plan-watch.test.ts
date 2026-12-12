/**
 * `watchQueryPlans` / `countCommands` (testkit): the passive watch flags what scans (an unindexed filter,
 * the default `-createdAt` sort with no index behind it, a raw driver read) and stays quiet on an indexed
 * read; each shape is explained a bounded number of times; `ignore` accepts a deliberate scan.
 * Found by the IMS lab S1 root-cause run (2026-12-12): a list endpoint sorted by an unindexed default.
 */

import mongoose, { type Connection, type Model, Schema } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Repository } from '../../src/index.js';
import { countCommands, shapeOf, watchQueryPlans } from '../../src/testkit/index.js';
import { connectDB, getMongoUri } from '../setup.js';

interface IDoc {
  status: string;
  priority: string;
  reportedAt: Date;
  createdAt: Date;
}

const DOCS = 600;

describe('watchQueryPlans', () => {
  let conn: Connection;
  let DocModel: Model<IDoc>;
  let repo: Repository<IDoc>;

  beforeAll(async () => {
    await connectDB();
    conn = await mongoose.createConnection(getMongoUri(), { monitorCommands: true }).asPromise();
    const schema = new Schema<IDoc>({
      status: String,
      priority: String,
      reportedAt: Date,
      createdAt: Date,
    });
    // ESR ending in `_id`: every offset page sends the tiebreaker (docs/pagination.md).
    schema.index({ status: 1, reportedAt: -1, _id: -1 });
    DocModel = conn.model<IDoc>('PlanWatchDoc', schema);
    await DocModel.deleteMany({});
    await DocModel.syncIndexes();
    await DocModel.insertMany(
      Array.from({ length: DOCS }, (_, i) => ({
        status: ['reported', 'validated', 'closed'][i % 3],
        priority: ['p1', 'p2', 'p3', 'p4'][i % 4],
        reportedAt: new Date(2026, 0, 1, 0, i),
        createdAt: new Date(2026, 0, 1, 0, i),
      })),
    );
    repo = new Repository<IDoc>(DocModel);
  }, 60_000);
  afterAll(async () => {
    await DocModel.deleteMany({});
    await conn.close();
  });

  it('refuses a connection without command monitoring', async () => {
    const plain = await mongoose.createConnection(getMongoUri()).asPromise();
    try {
      expect(() => watchQueryPlans({ connection: plain })).toThrow(/monitorCommands/);
      expect(() => countCommands(plain)).toThrow(/monitorCommands/);
    } finally {
      await plain.close();
    }
  });

  it('is quiet on an indexed, index-sorted page', async () => {
    const watch = watchQueryPlans({
      connection: conn,
      collections: [DocModel.collection.collectionName],
    });
    await repo.getAll({
      filters: { status: 'reported' },
      sort: { reportedAt: -1 },
      page: 1,
      limit: 20,
      countStrategy: 'none',
    });
    await watch.settle();
    watch.stop();
    expect(watch.violations().map((v) => `${v.shape}: ${v.reason}`)).toEqual([]);
    expect(watch.shapes()[0]?.indexes[0]).toEqual(['status', 'reportedAt', '_id']);
    watch.assertClean();
  });

  it('flags the default -createdAt sort without an index, an unindexed filter and a raw driver read', async () => {
    const watch = watchQueryPlans({
      connection: conn,
      collections: [DocModel.collection.collectionName],
    });
    // getAll with no sort: mongokit sorts by -createdAt, which no index serves (a blocking SORT over every row).
    await repo.getAll({ filters: {}, page: 1, limit: 20, countStrategy: 'none' });
    // A filter on a field no index leads with.
    await repo.getAll({
      filters: { priority: 'p1' },
      sort: { reportedAt: -1 },
      page: 1,
      limit: 20,
      countStrategy: 'none',
    });
    // A raw driver read never passes through a repository.
    await DocModel.collection.find({ priority: 'p2' }).toArray();
    await watch.settle();
    watch.stop();
    const reasons = watch.violations().map((v) => `${v.shape}: ${v.reason}`);
    expect(reasons.some((r) => /SORT|COLLSCAN/.test(r))).toBe(true);
    expect(watch.violations().length).toBeGreaterThanOrEqual(3);
    expect(watch.violations().every((v) => v.docsExamined >= 100)).toBe(true);
    expect(() => watch.assertClean()).toThrow(/query plan watch found/);
  });

  it('explains a shape at most samplesPerShape times and honours ignore', async () => {
    const watch = watchQueryPlans({
      connection: conn,
      collections: [DocModel.collection.collectionName],
      samplesPerShape: 2,
      ignore: (s) => s.command === 'find' && s.shape.includes('"priority"'),
    });
    for (const p of ['p1', 'p2', 'p3', 'p4', 'p1'])
      await DocModel.collection.find({ priority: p }).toArray();
    await watch.settle();
    watch.stop();
    const shape = watch.shapes().find((s) => s.shape.includes('"priority"'));
    expect(shape?.seen).toBe(5);
    expect(shape?.explained).toBe(2);
    expect(watch.violations()).toEqual([]);
  });

  it('counts commands and shapes filters without values', async () => {
    const counter = countCommands(conn);
    await DocModel.findOne({ status: 'closed' }).lean();
    await DocModel.countDocuments({ status: 'closed' });
    counter.stop();
    expect(counter.count()).toBe(2);
    expect(shapeOf({ status: 'x', $or: [{ a: 1 }], at: { $gte: new Date() } })).toEqual({
      $or: [{ a: '?' }],
      at: { $gte: '?' },
      status: '?',
    });
  });
});
