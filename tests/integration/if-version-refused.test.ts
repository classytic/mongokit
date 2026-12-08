/**
 * `ifVersion` is honoured by `update` and refused by every other write: `UnsupportedOptionError`
 * before the database is touched, so the collection is byte-for-byte unchanged afterwards.
 * repo-core's conformance case covers `create`, `createMany` and `updateMany`; this covers the rest.
 */

import { isUnsupportedOptionError, isVersionConflictError } from '@classytic/repo-core/errors';
import { Schema, type Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  methodRegistryPlugin,
  mongoOperationsPlugin,
  Repository,
  subdocumentPlugin,
} from '../../src/index.js';
import { connectDB, createTestModel, disconnectDB } from '../setup.js';

interface IRow {
  _id: Types.ObjectId;
  name: string;
  status: string;
  n: number;
  items: { _id?: Types.ObjectId; label: string }[];
}

type Call = (...args: unknown[]) => Promise<unknown>;

describe('ifVersion on a write other than update', () => {
  let repo: Repository<IRow>;
  let Model: Awaited<ReturnType<typeof createTestModel<IRow>>>;
  let id: string;
  let itemId: string;
  const ifv = { ifVersion: 0 };

  beforeAll(async () => {
    await connectDB();
    Model = await createTestModel<IRow>(
      'IfVersionRefused',
      new Schema<IRow>({
        name: String,
        status: String,
        n: Number,
        items: [{ label: String }],
      }),
    );
    repo = new Repository<IRow>(Model, [
      methodRegistryPlugin(),
      mongoOperationsPlugin(),
      subdocumentPlugin(),
    ]);
  });
  beforeEach(async () => {
    await Model.deleteMany({});
    const row = await Model.create({ name: 'seed', status: 'open', n: 1, items: [{ label: 'a' }] });
    id = String(row._id);
    itemId = String(row.items[0]?._id);
  });
  afterAll(async () => {
    await disconnectDB();
  });

  const snapshot = async () => JSON.stringify(await Model.find({}).sort({ _id: 1 }).lean());

  const writes: Array<[string, () => Promise<unknown>]> = [
    ['getOrCreate', () => (repo.getOrCreate as Call)({ name: 'new' }, { name: 'new' }, ifv)],
    [
      'findOneAndUpdate',
      () => (repo.findOneAndUpdate as Call)({ name: 'seed' }, { name: 'x' }, ifv),
    ],
    ['delete', () => (repo.delete as Call)(id, ifv)],
    ['deleteMany', () => (repo.deleteMany as Call)({ name: 'seed' }, ifv)],
    [
      'claim',
      () => (repo.claim as Call)(id, { field: 'status', from: 'open', to: 'done' }, {}, ifv),
    ],
    [
      'claimVersion',
      () => (repo.claimVersion as Call)(id, { field: 'n', from: 1 }, { $set: { name: 'x' } }, ifv),
    ],
    [
      'bulkUpsert',
      () => (repo.bulkUpsert as Call)([{ name: 'seed', n: 9 }], { key: ['name'], ...ifv }),
    ],
    [
      'upsert',
      () => (repo as unknown as { upsert: Call }).upsert({ name: 'up' }, { name: 'up' }, ifv),
    ],
    [
      'updateSubdocument',
      () =>
        (repo as unknown as { updateSubdocument: Call }).updateSubdocument(
          id,
          'items',
          itemId,
          { label: 'z' },
          ifv,
        ),
    ],
  ];

  for (const [op, write] of writes) {
    it(`${op} refuses ifVersion and writes nothing`, async () => {
      const before = await snapshot();
      let err: unknown;
      try {
        await write();
      } catch (e) {
        err = e;
      }
      expect(isUnsupportedOptionError(err), `${op}: got ${String(err)}`).toBe(true);
      expect(await snapshot()).toBe(before);
    });
  }

  it('increment rides update, so a stale ifVersion is a version conflict, not a refusal', async () => {
    const before = await snapshot();
    let err: unknown;
    try {
      await (repo as unknown as { increment: Call }).increment(id, 'n', 1, { ifVersion: 99 });
    } catch (e) {
      err = e;
    }
    expect(isVersionConflictError(err), String(err)).toBe(true);
    expect(await snapshot()).toBe(before);
  });
});
