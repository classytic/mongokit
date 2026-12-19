/**
 * `appendIfVersion(entry, expectedVersion)` on the mongo change feed: the append happens only while the document's
 * latest recorded version is the expected one, and two writers that read the same version and race to record different
 * documents under the next one never both land: one appends, the other answers the version that now stands.
 */
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createChangeLogModels, createChangeLogStore } from '../../src/sync/index.js';
import { connectDB } from '../setup.js';

for (const sequencing of ['in-transaction', 'deferred'] as const) {
  describe(`mongo change-log store appendIfVersion (${sequencing})`, () => {
    let feeds = 0;
    const made: Array<ReturnType<typeof createChangeLogModels>> = [];

    beforeAll(async () => {
      await connectDB();
    });
    afterAll(async () => {
      for (const m of made) {
        await m.entries.deleteMany({});
        await m.counter.deleteMany({});
        await m.horizons?.deleteMany({});
        await m.pending?.deleteMany({});
      }
    });

    const fresh = async () => {
      feeds += 1;
      const tag = `${sequencing === 'deferred' ? 'D' : 'T'}${feeds}`;
      const models = createChangeLogModels(mongoose.connection, {
        collection: `sync_fenced_${tag}`,
        modelName: `SyncFenced${tag}`,
        sequencing,
      });
      await Promise.all([
        models.entries.syncIndexes(),
        models.counter.createCollection(),
        models.pending?.createCollection(),
      ]);
      made.push(models);
      return createChangeLogStore(models);
    };

    const block = (docId: string, version: number, minutes: number) => ({
      scope: 'bookingBlocks',
      docId,
      op: 'upsert' as const,
      version,
      doc: { durationMinutes: minutes, resources: [{ ref: 'chair-1' }] },
      tenantId: 'branch-1',
    });

    it('appends at the expected version and refuses any other, naming the version that stands', async () => {
      const store = await fresh();
      expect(await store.appendIfVersion(block('svc-1', 1, 45), 0)).toMatchObject({
        appended: true,
        entry: { version: 1 },
      });
      expect(await store.appendIfVersion(block('svc-1', 2, 60), 1)).toMatchObject({
        appended: true,
        entry: { version: 2 },
      });
      expect(await store.appendIfVersion(block('svc-1', 2, 90), 1)).toEqual({
        appended: false,
        version: 2,
      });
      expect(await store.appendIfVersion(block('svc-1', 1, 90), 0)).toEqual({
        appended: false,
        version: 2,
      });
      // Another tenant's document of the same id is its own.
      expect(
        await store.appendIfVersion({ ...block('svc-1', 1, 30), tenantId: 'branch-2' }, 0),
      ).toMatchObject({ appended: true });
      const page = await store.since('', { scopes: ['bookingBlocks'], tenantId: 'branch-1' });
      expect(
        page.changes.map((c) => [
          c.version,
          (c.doc as { durationMinutes: number }).durationMinutes,
        ]),
      ).toEqual([
        [1, 45],
        [2, 60],
      ]);
    });

    it('of writers racing from one read, exactly one records the next version', async () => {
      const store = await fresh();
      await store.appendIfVersion(block('svc-2', 1, 45), 0);
      const minutes = [60, 75, 90, 105, 120, 135];
      const results = await Promise.all(
        minutes.map((m) => store.appendIfVersion(block('svc-2', 2, m), 1)),
      );
      const won = results.filter((r) => r.appended);
      expect(won).toHaveLength(1);
      for (const r of results) if (!r.appended) expect(r.version).toBe(2);
      const page = await store.since('', { scopes: ['bookingBlocks'], tenantId: 'branch-1' });
      const at2 = page.changes.filter((c) => c.docId === 'svc-2' && c.version === 2);
      expect(at2).toHaveLength(1);
    });

    it('refuses an expected version that is not a non-negative integer', async () => {
      const store = await fresh();
      await expect(store.appendIfVersion(block('svc-3', 1, 45), -1)).rejects.toThrow(
        /expectedVersion/,
      );
      await expect(store.appendIfVersion(block('svc-3', 1, 45), 0.5)).rejects.toThrow(
        /expectedVersion/,
      );
    });
  });
}
