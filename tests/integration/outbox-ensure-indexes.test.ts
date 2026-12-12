/**
 * `createOutboxRepository` builds the outbox indexes even when the connection runs with
 * `autoIndex: false` (every production host). The IMS lab S1 (2026-12-12) found `event_outbox` with
 * only `_id`: the host builds each of ITS models' indexes, the outbox model is built by mongokit, so
 * its claim index never existed and every relay pass scanned the table.
 */

import mongoose, { type Connection } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createOutboxModel,
  createOutboxRepository,
  ensureOutboxIndexes,
} from '../../src/outbox/index.js';
import { connectDB, getMongoUri } from '../setup.js';

describe('outbox indexes without autoIndex', () => {
  let conn: Connection;

  beforeAll(async () => {
    await connectDB();
    conn = await mongoose.createConnection(getMongoUri(), { autoIndex: false }).asPromise();
  });
  afterAll(async () => {
    await conn.db?.dropCollection('outbox_ensure_idx').catch(() => undefined);
    await conn.db?.dropCollection('outbox_ensure_off').catch(() => undefined);
    await conn.close();
  });

  const keysOf = async (collection: string) =>
    ((await conn.db?.collection(collection).listIndexes().toArray()) ?? []).map((i) =>
      JSON.stringify(i.key),
    );

  it('builds the claim, retention and dedupe indexes', async () => {
    const options = { collection: 'outbox_ensure_idx', modelName: 'OutboxEnsureIdx' };
    createOutboxRepository(conn, options);
    await ensureOutboxIndexes(createOutboxModel(conn, options)); // awaits the same (once-only) build
    // The build started by the repository may still be running: wait for it through the model.
    await createOutboxModel(conn, options).createIndexes();
    const keys = await keysOf('outbox_ensure_idx');
    expect(keys).toContain(JSON.stringify({ status: 1, visibleAt: 1, createdAt: 1 }));
    expect(keys).toContain(JSON.stringify({ deliveredAt: 1 }));
    expect(keys).toContain(JSON.stringify({ dedupeKey: 1 }));
  });

  it('leaves the indexes to the host with ensureIndexes: false', async () => {
    const options = {
      collection: 'outbox_ensure_off',
      modelName: 'OutboxEnsureOff',
      ensureIndexes: false,
    };
    const repo = createOutboxRepository(conn, options);
    await repo.create({ _id: 'evt-1', event: { meta: { id: 'evt-1' } }, type: 't' } as never);
    await new Promise((r) => setTimeout(r, 200));
    expect(await keysOf('outbox_ensure_off')).toEqual([JSON.stringify({ _id: 1 })]);
  });
});
