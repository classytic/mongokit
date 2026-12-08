/**
 * Firestore (MongoDB compatibility) closes the connection after ANY server error, and
 * requires `retryWrites=false`, so the next command on that pooled connection fails.
 * mongokit therefore checks before it acts: no command whose failure is expected and
 * ignored. Each mock below REJECTS the command that must not be sent. See
 * `docs/compat/firestore.md`.
 */

import mongoose, { Schema } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ensureBetterAuthIndexes } from '../../src/better-auth/index.js';
import { ensureAuditTrailReady, Repository, softDeletePlugin } from '../../src/index.js';
import { verifyIndexes } from '../../src/indexes/verify-indexes.js';
import { withTransaction } from '../../src/transaction.js';
import { connectDB, disconnectDB } from '../setup.js';

/** What Firestore answers, and then closes the connection over. */
const serverError = (codeName: string, code: number) =>
  Object.assign(new Error(`${codeName} (simulated)`), { code, codeName });

const neverSend = (codeName: string, code: number) =>
  vi.fn(async () => {
    throw serverError(codeName, code);
  });

/** A driver-`Db`-shaped `listCollections` over a fixed set of names. */
const lister = (names: string[]) =>
  vi.fn((filter?: { name?: string }) => ({
    toArray: async () =>
      names.filter((n) => !filter?.name || n === filter.name).map((name) => ({ name })),
  }));

describe('verifyIndexes: a missing collection is read as absent, not by a failing listIndexes', () => {
  it('reports the model unreadable without sending listIndexes', async () => {
    const listIndexes = vi.fn(() => ({ toArray: neverSend('NamespaceNotFound', 26) }));
    const connection = {
      db: { listCollections: lister([]) },
      modelNames: () => ['Absent'],
      model: () => ({
        schema: { indexes: () => [[{ a: 1 }, {}]] as Array<[Record<string, unknown>, {}]> },
        collection: { name: 'absents', listIndexes },
      }),
    };

    const report = await verifyIndexes(connection);

    expect(listIndexes).not.toHaveBeenCalled();
    expect(report.unreadable).toEqual(['Absent']);
    expect(report.modelsChecked).toBe(0);
  });
});

describe('ensureBetterAuthIndexes: a collection Better Auth has not created yet', () => {
  it('creates the TTL without listing the indexes of a collection that does not exist', async () => {
    const listIndexes = vi.fn(() => ({ toArray: neverSend('NamespaceNotFound', 26) }));
    const createIndex = vi.fn(async () => 'ok');
    const connection = {
      listCollections: lister([]),
      collection: () => ({ listIndexes, createIndex }),
    };

    const results = await ensureBetterAuthIndexes(connection);

    expect(listIndexes).not.toHaveBeenCalled();
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => r.status === 'created')).toBe(true);
  });
});

describe('withTransaction on a deployment that runs transactions but rejects retryable writes', () => {
  /** The driver's rewrite of the server's refusal of a retryable write (code 20). */
  const retryableRefused = () =>
    Object.assign(
      new Error(
        'This MongoDB deployment does not support retryable writes. Please add retryWrites=false to your connection string.',
      ),
      { code: 20 },
    );

  const fakeConnection = (topologyType: string, serverType: string) => {
    let inTx = false;
    const session = {
      startTransaction: vi.fn(() => {
        inTx = true;
      }),
      commitTransaction: vi.fn(async () => {
        inTx = false;
      }),
      abortTransaction: vi.fn(async () => {
        inTx = false;
      }),
      inTransaction: () => inTx,
      endSession: vi.fn(async () => {}),
    };
    return {
      session,
      startSession: async () => session as unknown as mongoose.ClientSession,
      getClient: () => ({
        topology: {
          description: { type: topologyType, servers: new Map([['h', { type: serverType }]]) },
        },
      }),
    };
  };

  it('a load-balanced (Firestore) deployment does NOT fall back to non-transactional writes', async () => {
    const connection = fakeConnection('LoadBalanced', 'LoadBalancer');
    const callback = vi.fn(async () => {
      throw retryableRefused();
    });
    const onFallback = vi.fn();

    await expect(
      withTransaction(connection, callback, { allowFallback: true, onFallback }),
    ).rejects.toThrow(/retryWrites=false/);
    expect(onFallback).not.toHaveBeenCalled();
    expect(callback).toHaveBeenCalledTimes(1); // never re-run outside the transaction
  });

  it('a standalone deployment still falls back (the case allowFallback exists for)', async () => {
    const connection = fakeConnection('Single', 'Standalone');
    let calls = 0;
    const callback = vi.fn(async (s: mongoose.ClientSession) => {
      calls += 1;
      if (s.inTransaction()) throw retryableRefused();
      return 'ran without a transaction';
    });
    const onFallback = vi.fn();

    await expect(
      withTransaction(connection, callback, { allowFallback: true, onFallback }),
    ).resolves.toBe('ran without a transaction');
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(calls).toBe(2);
  });
});

describe('against a real server', () => {
  beforeAll(async () => {
    await connectDB();
  });
  afterAll(async () => {
    await disconnectDB();
  });

  it('ensureAuditTrailReady on an existing collection sends no createCollection', async () => {
    const collectionName = `audit_fs_${process.pid}`;
    await ensureAuditTrailReady({ collectionName });

    const db = mongoose.connection.db as NonNullable<typeof mongoose.connection.db>;
    const createCollection = vi
      .spyOn(db, 'createCollection')
      .mockImplementation(neverSend('NamespaceExists', 48) as never);
    try {
      await ensureAuditTrailReady({ collectionName });
      expect(createCollection).not.toHaveBeenCalled();
    } finally {
      createCollection.mockRestore();
    }
  });

  interface ISoft {
    name: string;
    deletedAt?: Date | null;
  }
  const softSchema = () =>
    new Schema<ISoft>(
      { name: String, deletedAt: { type: Date, default: null } },
      { autoIndex: false, autoCreate: false },
    );
  /** Let the construction-time index check settle. */
  const settle = async (spy: { mock: { calls: unknown[] } }, calls = 1) =>
    vi.waitFor(() => expect(spy.mock.calls.length).toBeGreaterThanOrEqual(calls), {
      timeout: 5_000,
    });

  it('softDeletePlugin ttlDays: an existing TTL index is not created again', async () => {
    const Model = mongoose.model<ISoft>('FsSoftTtlExists', softSchema());
    await Model.createCollection();
    await Model.collection.createIndex(
      { deletedAt: 1 },
      { expireAfterSeconds: 30 * 86400, partialFilterExpression: { deletedAt: { $type: 'date' } } },
    );
    const listIndexes = vi.spyOn(Model.collection, 'listIndexes');
    const createIndex = vi
      .spyOn(Model.collection, 'createIndex')
      .mockImplementation(neverSend('Unauthorized', 13) as never);

    void new Repository<ISoft>(Model, [softDeletePlugin({ ttlDays: 30 })]);
    await settle(listIndexes);
    await new Promise((r) => setTimeout(r, 50));

    expect(createIndex).not.toHaveBeenCalled();
  });

  it('softDeletePlugin ttlDays: a missing collection is not asked for its indexes', async () => {
    const Model = mongoose.model<ISoft>('FsSoftTtlNoColl', softSchema());
    const listIndexes = vi
      .spyOn(Model.collection, 'listIndexes')
      .mockImplementation((() => ({ toArray: neverSend('NamespaceNotFound', 26) })) as never);
    const createIndex = vi.spyOn(Model.collection, 'createIndex');

    void new Repository<ISoft>(Model, [softDeletePlugin({ ttlDays: 30 })]);
    await settle(createIndex);

    expect(listIndexes).not.toHaveBeenCalled();
  });
});
