/**
 * The keyset `_id` tiebreaker takes the LAST sort key's direction, the rule the offset path
 * (`withIdTiebreak`) and repo-core, pgkit and sqlitekit follow. Walking every keyset page of a
 * mixed sort with full ties must give exactly the offset order: no duplicate, no gap, same order.
 */

import { Schema, type Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Repository } from '../../src/index.js';
import { encodeCursor } from '../../src/pagination/utils/cursor.js';
import { cursorScope } from '../../src/pagination/utils/guards.js';
import { connectDB, createTestModel, disconnectDB } from '../setup.js';

interface IRow {
  _id: Types.ObjectId;
  createdAt: Date;
  name: string;
}

describe('keyset walk of a mixed-direction sort with full ties', () => {
  let repo: Repository<IRow>;

  beforeAll(async () => {
    await connectDB();
    const Model = await createTestModel<IRow>(
      'KeysetMixedWalk',
      new Schema<IRow>({ createdAt: Date, name: String }),
    );
    await Model.deleteMany({});
    const at = [new Date('2026-01-02'), new Date('2026-01-01')];
    // 2 timestamps x 3 names x 4 copies: every (createdAt, name) pair is tied four ways.
    const rows = [];
    for (const createdAt of at)
      for (const name of ['a', 'b', 'c'])
        for (let i = 0; i < 4; i++) rows.push({ createdAt, name });
    await Model.insertMany(rows);
    repo = new Repository<IRow>(Model);
  });
  afterAll(async () => {
    await disconnectDB();
  });

  it('every page, concatenated, equals the offset order', async () => {
    const sort = { createdAt: -1 as const, name: 1 as const };
    const offset = (await repo.getAll({ mode: 'offset', sort, page: 1, limit: 100 })) as {
      data: IRow[];
    };
    const expected = offset.data.map((r) => String(r._id));
    expect(expected).toHaveLength(24);

    const walked: string[] = [];
    let after: string | undefined;
    for (let guard = 0; guard < 50; guard++) {
      const page = (await repo.getAll({ mode: 'keyset', sort, limit: 5, after })) as {
        data: IRow[];
        next: string | null;
        hasMore: boolean;
      };
      walked.push(...page.data.map((r) => String(r._id)));
      if (!page.hasMore || !page.next) break;
      after = page.next;
    }

    expect(new Set(walked).size).toBe(walked.length); // no duplicate
    expect(walked).toHaveLength(expected.length); // no gap
    expect(walked).toEqual(expected); // the same order as offset
  });

  it('one keyset page holding every row equals the offset order', async () => {
    const sort = { createdAt: -1 as const, name: 1 as const };
    const first = (await repo.getAll({ mode: 'keyset', sort, limit: 24 })) as { data: IRow[] };
    const ids = first.data.map((r) => String(r._id));
    const offset = (await repo.getAll({ mode: 'offset', sort, page: 1, limit: 100 })) as {
      data: IRow[];
    };
    expect(ids).toEqual(offset.data.map((r) => String(r._id)));
  });

  it('a cursor minted under the old rule (_id in the primary direction) is refused', async () => {
    const sort = { createdAt: -1 as const, name: 1 as const };
    const page = (await repo.getAll({ mode: 'keyset', sort, limit: 5 })) as { data: IRow[] };
    const last = page.data.at(-1) as unknown as Record<string, unknown>;
    const old = encodeCursor(
      last,
      'createdAt',
      { createdAt: -1, name: 1, _id: -1 },
      1,
      cursorScope(repo.Model.collection.collectionName, {}, undefined),
    );
    await expect(repo.getAll({ mode: 'keyset', sort, limit: 5, after: old })).rejects.toThrow(
      /sort does not match/,
    );
  });
});
