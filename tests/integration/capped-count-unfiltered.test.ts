/**
 * `countStrategy: 'capped'` (arc's list default) with no filter answers from the collection's own count
 * instead of `countDocuments({})`, which read every document up to the cap on every page (IMS lab S1,
 * 2026-12-12). A filtered, session-bound or hinted count is unchanged.
 */

import mongoose, { type Connection, type Model, Schema } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Repository } from '../../src/index.js';
import { recordCommands } from '../../src/testkit/index.js';
import { connectDB, getMongoUri } from '../setup.js';

interface IDoc {
  status: string;
  at: Date;
}

describe('capped count without a filter', () => {
  let conn: Connection;
  let M: Model<IDoc>;

  beforeAll(async () => {
    await connectDB();
    conn = await mongoose.createConnection(getMongoUri(), { monitorCommands: true }).asPromise();
    const schema = new Schema<IDoc>({ status: String, at: Date });
    schema.index({ status: 1, at: -1 });
    M = conn.model<IDoc>('CappedCountUnfiltered', schema);
    await M.deleteMany({});
    await M.insertMany(
      Array.from({ length: 250 }, (_, i) => ({
        status: i % 2 ? 'a' : 'b',
        at: new Date(2026, 0, 1, 0, i),
      })),
    );
  });
  afterAll(async () => {
    await M.deleteMany({});
    await conn.close();
  });

  const list = (filters: Record<string, unknown>, countLimit?: number) =>
    new Repository<IDoc>(M).getAll({
      filters,
      sort: { at: -1 },
      page: 1,
      limit: 10,
      countStrategy: 'capped',
      ...(countLimit ? { countLimit } : {}),
    }) as Promise<{ total: number; totalIsEstimate?: boolean }>;

  it('uses the collection count, not an aggregate over every document', async () => {
    const { result, commands } = await recordCommands(conn, () => list({}));
    expect(result.total).toBe(250);
    expect(result.totalIsEstimate).toBe(false);
    expect(commands.map((c) => c.name)).not.toContain('aggregate');
    expect(commands.map((c) => c.name)).toContain('count');
  });

  it('reports the cap as an estimate at or above it', async () => {
    const result = await list({}, 100);
    expect(result.total).toBe(100);
    expect(result.totalIsEstimate).toBe(true);
  });

  it('still counts a filtered list exactly below the cap', async () => {
    const { result, commands } = await recordCommands(conn, () => list({ status: 'a' }));
    expect(result.total).toBe(125);
    expect(commands.map((c) => c.name)).toContain('aggregate');
  });
});
