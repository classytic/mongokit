/**
 * `getAll` takes repo-core's `PaginationParams.filters`: a Filter IR is compiled to Mongo before
 * the `before:getAll` hooks run, so a hook that merges a record (multi-tenant, soft-delete) merges
 * into a Mongo filter, never into an IR node.
 */

import { and, eq, gt } from '@classytic/repo-core/filter';
import { Schema, type Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Repository } from '../../src/index.js';
import { connectDB, createTestModel, disconnectDB } from '../setup.js';

interface IRow {
  _id: Types.ObjectId;
  code: string;
  qty: number;
  branch: string;
}

describe('getAll with Filter IR filters', () => {
  let repo: Repository<IRow>;
  let seen: unknown;

  beforeAll(async () => {
    await connectDB();
    const Model = await createTestModel<IRow>(
      'GetAllFilterIr',
      new Schema<IRow>({ code: String, qty: Number, branch: String }),
    );
    await Model.deleteMany({});
    await Model.insertMany([
      { code: 'a', qty: 1, branch: 'x' },
      { code: 'a', qty: 5, branch: 'x' },
      { code: 'a', qty: 5, branch: 'y' },
      { code: 'b', qty: 9, branch: 'x' },
    ]);
    repo = new Repository<IRow>(Model);
    // A record-merging hook, the shape of the multi-tenant plugin's scope injection.
    repo.on('before:getAll', (context: { filters?: Record<string, unknown> }) => {
      seen = context.filters;
      context.filters = { ...(context.filters ?? {}), branch: 'x' };
    });
  });
  afterAll(async () => {
    await disconnectDB();
  });

  it('applies the IR and a hook-merged record together', async () => {
    const page = await repo.getAll({
      mode: 'offset',
      filters: and(eq('code', 'a'), gt('qty', 2)),
    });
    expect(page.data.map((d) => [d.code, d.qty, d.branch])).toEqual([['a', 5, 'x']]);
    expect(page.total).toBe(1);
  });

  it('hands the hooks a Mongo record, not an IR node', async () => {
    await repo.getAll({ filters: eq('code', 'b') });
    expect(seen).toEqual({ code: 'b' });
  });

  it('compiles the IR on the noPagination path', async () => {
    const rows = await repo.getAll({ noPagination: true, filters: eq('code', 'a') });
    expect(rows.map((d) => d.qty).sort()).toEqual([1, 5]);
  });
});
