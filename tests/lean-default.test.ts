/**
 * Single-document reads and `update` return hydrated documents unless asked otherwise, so schema
 * virtuals, getters and `toJSON` transforms (the wire shape every host serializes) apply by
 * default. `lean: true` per call, or per repository `new Repository(M, plugins, pagination,
 * { lean: true })`, returns plain objects; the per-call option wins.
 */

import mongoose, { Schema, type Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Repository } from '../src/index.js';
import { connectDB, createTestModel, disconnectDB } from './setup.js';

interface IItem {
  _id: Types.ObjectId;
  sku: string;
  qty: number;
  secret?: string;
  __v?: number;
}

const isDoc = (v: unknown) => v instanceof mongoose.Document;

describe('hydrated by default on single-document reads and update', () => {
  let Model: mongoose.Model<IItem>;
  let id: string;

  beforeAll(async () => {
    await connectDB();
    const schema = new Schema<IItem>(
      { sku: { type: String, required: true }, qty: Number, secret: String },
      {
        toJSON: {
          virtuals: true,
          transform: (_doc, ret: Record<string, unknown>) => {
            delete ret.secret;
            return ret;
          },
        },
      },
    );
    schema.virtual('label').get(function (this: IItem) {
      return `${this.sku}x${this.qty}`;
    });
    Model = await createTestModel<IItem>('LeanDefaultItem', schema);
  });
  afterAll(async () => {
    await disconnectDB();
  });
  beforeEach(async () => {
    await Model.deleteMany({});
    id = String((await Model.create({ sku: 'A', qty: 1, secret: 's3cret' }))._id);
  });

  it('a default getById keeps schema virtuals and the toJSON transform', async () => {
    const repo = new Repository<IItem>(Model);
    const doc = await repo.getById(id);
    expect(isDoc(doc)).toBe(true);
    const wire = JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
    expect(wire.label).toBe('Ax1');
    expect(wire.id).toBe(id);
    expect(wire).not.toHaveProperty('secret');
  });

  it('getByQuery, getOne and update are hydrated by default', async () => {
    const repo = new Repository<IItem>(Model);
    const reads = [
      await repo.getByQuery({ sku: 'A' }),
      await repo.getOne({ sku: 'A' }),
      await repo.update(id, { qty: 2 }),
      await repo.update(id, { qty: 3 }, { ifVersion: 0 }),
    ];
    for (const r of reads) expect(isDoc(r)).toBe(true);
    expect(JSON.parse(JSON.stringify(reads[3])).label).toBe('Ax3');
  });

  it('per call, lean: true returns a plain object', async () => {
    const repo = new Repository<IItem>(Model);
    expect(isDoc(await repo.getById(id, { lean: true }))).toBe(false);
    expect(isDoc(await repo.update(id, { qty: 4 }, { lean: true }))).toBe(false);
  });

  it('per repository, lean: true returns plain objects; a per-call lean: false still wins', async () => {
    const repo = new Repository<IItem>(Model, [], {}, { lean: true });
    expect(isDoc(await repo.getById(id))).toBe(false);
    expect(isDoc(await repo.getOne({ sku: 'A' }))).toBe(false);
    expect(isDoc(await repo.update(id, { qty: 5 }))).toBe(false);
    expect(isDoc(await repo.getById(id, { lean: false }))).toBe(true);
  });

  it('an update by a custom idField follows the repository option', async () => {
    const repo = new Repository<IItem>(Model, [], {}, { idField: 'sku', lean: true });
    const r = await repo.update('A', { qty: 9 });
    expect(isDoc(r)).toBe(false);
    expect(r?.qty).toBe(9);
  });

  it('create returns the saved document', async () => {
    const repo = new Repository<IItem>(Model);
    expect(isDoc(await repo.create({ sku: 'B', qty: 1 }))).toBe(true);
  });
});
