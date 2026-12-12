/**
 * `ensureDeclaredIndexes`: the standard boot step when `autoIndex` is off. Builds only what is missing
 * (including the indexes of a collection that does not exist yet), never drops, never rebuilds an index
 * whose options differ (reported as incompatible), and is a no-op the second time.
 */

import mongoose, { type Connection, Schema } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { declareListIndexes, ensureDeclaredIndexes } from '../../src/index.js';
import { connectDB, getMongoUri } from '../setup.js';

let conn: Connection;

beforeAll(async () => {
  await connectDB();
  conn = await mongoose
    .createConnection(getMongoUri(), {
      dbName: 'mongokit_ensure_indexes',
      autoIndex: false,
      autoCreate: false,
    })
    .asPromise();
  await conn.dropDatabase();
});
afterAll(async () => {
  await conn.dropDatabase();
  await conn.close();
});

describe('ensureDeclaredIndexes', () => {
  it('builds the missing declared indexes, collection absent included; second run builds nothing', async () => {
    const schema = new Schema({ status: String, reportedAt: Date, code: String });
    declareListIndexes(schema, { filters: ['status'], sorts: ['-reportedAt'] });
    schema.index({ code: 1 }, { unique: true });
    const M = conn.model('EnsureIdxIncident', schema);

    const dry = await ensureDeclaredIndexes(conn, { dryRun: true, log: false });
    expect(dry.built.map((b) => b.key).sort()).toEqual(
      ['{"code":1}', '{"reportedAt":-1,"_id":-1}', '{"status":1,"reportedAt":-1,"_id":-1}'].sort(),
    );
    expect(await conn.db?.listCollections({ name: M.collection.name }).toArray()).toEqual([]);

    const first = await ensureDeclaredIndexes(conn, { log: false });
    expect(first.built).toHaveLength(3);
    expect(first.failed).toEqual([]);
    const live = (await M.collection.listIndexes().toArray()).map((i) => i.key);
    expect(live).toEqual(
      expect.arrayContaining([
        { status: 1, reportedAt: -1, _id: -1 },
        { reportedAt: -1, _id: -1 },
        { code: 1 },
      ]),
    );
    const unique = (await M.collection.listIndexes().toArray()).find((i) => i.key.code === 1);
    expect(unique?.unique).toBe(true);

    const second = await ensureDeclaredIndexes(conn, { log: false });
    expect(second.built).toEqual([]);
  });

  it('reports a same-key index built with other options, and leaves it alone', async () => {
    const schema = new Schema({ email: String });
    schema.index({ email: 1 }, { unique: true });
    const M = conn.model('EnsureIdxUser', schema);
    await M.createCollection();
    await M.collection.createIndex({ email: 1 }); // built NON-unique, outside the schema
    const report = await ensureDeclaredIndexes(conn, {
      log: false,
      includeModel: (n) => n === 'EnsureIdxUser',
    });
    expect(report.built).toEqual([]);
    expect(report.incompatible.map((i) => i.key)).toEqual(['{"email":1}']);
    const live = (await M.collection.listIndexes().toArray()).find((i) => i.key.email === 1);
    expect(live?.unique).toBeUndefined();
  });
});
