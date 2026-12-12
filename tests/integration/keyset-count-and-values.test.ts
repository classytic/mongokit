/**
 * Cursor pages count nothing unless asked (docs/pagination.md, "Counts"), and a sort value no cursor can
 * order is refused with a clear 400 instead of minting a cursor that skips or repeats rows.
 */

import mongoose, { type Connection, type Model, Schema } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  configurePaginationDefaults,
  PAGINATION_ERROR_CODES,
  Repository,
  resetPaginationDefaults,
} from '../../src/index.js';
import { recordCommands } from '../../src/testkit/index.js';
import { connectDB, getMongoUri } from '../setup.js';

interface Row {
  status: string;
  n: number;
  tags?: string[];
}

let conn: Connection;
let M: Model<Row>;

beforeAll(async () => {
  await connectDB();
  conn = await mongoose.createConnection(getMongoUri(), { monitorCommands: true }).asPromise();
  M = conn.model<Row>(
    'KeysetCountRow',
    new Schema<Row>({ status: String, n: Number, tags: [String] }),
  );
  await M.deleteMany({});
  await M.insertMany(
    Array.from({ length: 25 }, (_, i) => ({
      status: i % 2 ? 'a' : 'b',
      n: i,
      tags: [`t${i % 3}`],
    })),
  );
});
afterAll(async () => {
  resetPaginationDefaults();
  await M.deleteMany({});
  await conn.close();
});

describe('keyset counts are opt-in', () => {
  it('no count command by default, even when the deployment default counts offset pages', async () => {
    configurePaginationDefaults({ defaultCountStrategy: 'exact' });
    const repo = new Repository<Row>(M);
    const { commands, result } = await recordCommands(conn, () =>
      repo.getAll({ filters: { status: 'a' }, sort: { n: 1 }, limit: 5, mode: 'keyset' }),
    );
    expect(commands.map((c) => c.name)).toEqual(['find']);
    expect(result).not.toHaveProperty('total');
    resetPaginationDefaults();
  });

  it('an explicit countStrategy adds total over the whole filter (not what is left after the cursor)', async () => {
    const repo = new Repository<Row>(M);
    const first = (await repo.getAll({
      filters: { status: 'a' },
      sort: { n: 1 },
      limit: 5,
      mode: 'keyset',
    })) as {
      next: string;
    };
    const page = (await repo.getAll({
      filters: { status: 'a' },
      sort: { n: 1 },
      limit: 5,
      after: first.next,
      countStrategy: 'exact',
    })) as { total: number; totalIsEstimate: boolean; countedAt: Date };
    expect(page.total).toBe(12);
    expect(page.totalIsEstimate).toBe(false);
    expect(page.countedAt).toBeInstanceOf(Date);
  });

  it('capped with no filter reads the collection metadata, no scan', async () => {
    const repo = new Repository<Row>(M);
    const { commands, result } = await recordCommands(conn, () =>
      repo.getAll({ sort: { n: 1 }, limit: 5, mode: 'keyset', countStrategy: 'capped' }),
    );
    expect(commands.map((c) => c.name)).not.toContain('aggregate');
    expect((result as { total: number }).total).toBe(25);
  });
});

describe('sort values a cursor cannot order', () => {
  it('an array sort key is refused with a named 400', async () => {
    const repo = new Repository<Row>(M);
    await expect(
      repo.getAll({ sort: { tags: 1 }, limit: 3, mode: 'keyset' }),
    ).rejects.toMatchObject({
      status: 400,
      code: PAGINATION_ERROR_CODES.CURSOR_UNSUPPORTED_SORT_VALUE,
    });
  });

  it('non-finite numbers round-trip through the cursor', async () => {
    const S = conn.model('KeysetInfRow', new Schema({ v: Number }));
    await S.deleteMany({});
    await S.insertMany([
      { v: 1 },
      { v: Number.POSITIVE_INFINITY },
      { v: 2 },
      { v: Number.NEGATIVE_INFINITY },
    ]);
    const repo = new Repository(S);
    const seen: number[] = [];
    let after: string | undefined;
    for (let i = 0; i < 10; i++) {
      const p = (await repo.getAll({
        sort: { v: 1 },
        limit: 1,
        mode: 'keyset',
        ...(after ? { after } : {}),
      })) as {
        data: Array<{ v: number }>;
        next: string | null;
        hasMore: boolean;
      };
      seen.push(...p.data.map((d) => d.v));
      if (!p.hasMore) break;
      after = p.next ?? undefined;
    }
    expect(seen).toEqual([Number.NEGATIVE_INFINITY, 1, 2, Number.POSITIVE_INFINITY]);
    await S.deleteMany({});
  });
});
