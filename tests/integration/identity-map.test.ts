/**
 * mongokit honours repo-core's identity map: getById, getByQuery by an alias and getByIds share one read per record
 * per unit of work, after the tenant policy, inside one transaction attempt, evicted by the repository's writes.
 */

import {
  createIdentityMapStore,
  type IdentityMapStore,
  identityMapPlugin,
} from '@classytic/repo-core/identity-map';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  methodRegistryPlugin,
  mongoOperationsPlugin,
  multiTenantPlugin,
  Repository,
} from '../../src/index.js';
import { connectDB, createTestModel, disconnectDB } from '../setup.js';

interface IOrder {
  _id?: mongoose.Types.ObjectId;
  organizationId: string;
  orderNumber: string;
  total: number;
  secret?: string;
}

let Model: mongoose.Model<IOrder>;
let store: IdentityMapStore | undefined;
const finds: string[] = [];

function makeRepo(): Repository<IOrder> {
  return new Repository<IOrder>(Model, [
    multiTenantPlugin({ tenantField: 'organizationId', required: false }),
    methodRegistryPlugin(),
    mongoOperationsPlugin(),
    identityMapPlugin({ resolve: () => store, aliases: ['orderNumber'] }),
  ]);
}

describe('identity map on mongokit', () => {
  let repo: Repository<IOrder>;
  let a1: string;
  let a2: string;

  beforeAll(async () => {
    await connectDB();
    Model = await createTestModel<IOrder>(
      'IdentityMapOrder',
      new mongoose.Schema<IOrder>({
        organizationId: { type: String, required: true },
        orderNumber: { type: String, required: true },
        total: { type: Number, required: true },
        secret: { type: String, select: false },
      }),
    );
    mongoose.set('debug', (collection: string, method: string) => {
      if (collection === Model.collection.name && (method === 'findOne' || method === 'find'))
        finds.push(method);
    });
  });

  afterAll(async () => {
    mongoose.set('debug', false);
    await disconnectDB();
  });

  beforeEach(async () => {
    await Model.deleteMany({});
    const [x, y] = await Model.create([
      { organizationId: 'A', orderNumber: 'N-1', total: 10, secret: 's' },
      { organizationId: 'A', orderNumber: 'N-2', total: 20 },
      { organizationId: 'B', orderNumber: 'N-1', total: 30 },
    ]);
    a1 = String(x?._id);
    a2 = String(y?._id);
    store = createIdentityMapStore();
    repo = makeRepo();
    finds.length = 0;
  });

  it('reads a record once per unit: getById, the ObjectId form, getByQuery by alias, getByIds', async () => {
    const first = await repo.getById(a1, { organizationId: 'A', lean: true });
    expect(
      await repo.getById(new mongoose.Types.ObjectId(a1), { organizationId: 'A', lean: true }),
    ).toBe(first);
    expect(await repo.getByQuery({ orderNumber: 'N-1' }, { organizationId: 'A', lean: true })).toBe(
      first,
    );
    const batch = await repo.getByIds([a1, a2], { organizationId: 'A' });
    expect(batch.get(a1)).toBe(first);
    expect(finds).toEqual(['findOne', 'find']);
    expect(store?.stats(repo.identityMapKit.namespace())).toEqual({
      fetched: 2,
      served: 3,
    });
  });

  it('keys on the branch the tenant policy applied', async () => {
    expect(await repo.getById(a1, { organizationId: 'A', lean: true })).not.toBeNull();
    expect(await repo.getById(a1, { organizationId: 'B', lean: true })).toBeNull();
    expect(
      (await repo.getByQuery({ orderNumber: 'N-1' }, { organizationId: 'B', lean: true }))?.total,
    ).toBe(30);
    expect(finds).toHaveLength(3);
  });

  it('is off outside a unit and for a hydrated read', async () => {
    store = undefined;
    await repo.getById(a1, { organizationId: 'A', lean: true });
    await repo.getById(a1, { organizationId: 'A', lean: true });
    store = createIdentityMapStore();
    await repo.getById(a1, { organizationId: 'A', lean: false });
    await repo.getById(a1, { organizationId: 'A', lean: false });
    expect(finds).toHaveLength(4);
  });

  it('throwOnNotFound still throws on a cached miss', async () => {
    const missing = new mongoose.Types.ObjectId().toHexString();
    expect(await repo.getById(missing, { organizationId: 'A', lean: true })).toBeNull();
    await expect(
      repo.getById(missing, { organizationId: 'A', lean: true, throwOnNotFound: true }),
    ).rejects.toThrow();
    expect(finds).toHaveLength(1);
  });

  it('a full row never answers a projection naming a select:false path', async () => {
    await repo.getById(a1, { organizationId: 'A', lean: true });
    const withSecret = await repo.getById(a1, {
      organizationId: 'A',
      lean: true,
      select: 'secret orderNumber',
    });
    expect(withSecret?.secret).toBe('s');
    expect(finds).toHaveLength(2);
  });

  it('an update seeds the map with its post-image; a hook-less upsert clears the collection', async () => {
    await repo.getById(a1, { organizationId: 'A', lean: true });
    await repo.update(a1, { total: 11 }, { organizationId: 'A' });
    // repo-core write-through: the update's whole returned row answers the next read, no find.
    expect((await repo.getById(a1, { organizationId: 'A', lean: true }))?.total).toBe(11);
    expect(finds).toHaveLength(1);
    expect(
      await repo.getByQuery({ orderNumber: 'N-3' }, { organizationId: 'A', lean: true }),
    ).toBeNull();
    expect(finds).toHaveLength(2); // the miss is now cached
    await (repo as unknown as { upsert: (q: object, d: object) => Promise<unknown> }).upsert(
      { orderNumber: 'N-3', organizationId: 'A' },
      { total: 40 },
    );
    // The upsert names no id the map can see: it clears the collection, cached miss included.
    expect(
      (await repo.getByQuery({ orderNumber: 'N-3' }, { organizationId: 'A', lean: true }))?.total,
    ).toBe(40);
    expect(finds).toHaveLength(3);
  });

  it('a transaction attempt keeps private entries and holds the unit layer off until it ends', async () => {
    await repo.getById(a1, { organizationId: 'A', lean: true });
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        await repo.getById(a1, { organizationId: 'A', lean: true, session });
        await repo.getById(a1, { organizationId: 'A', lean: true, session });
        await repo.update(a1, { total: 12 }, { organizationId: 'A', session });
        // Outside the attempt, the committed row is still the old one and must not be cached.
        expect((await repo.getById(a1, { organizationId: 'A', lean: true }))?.total).toBe(10);
      });
    } finally {
      await session.endSession();
    }
    expect((await repo.getById(a1, { organizationId: 'A', lean: true }))?.total).toBe(12);
    expect((await repo.getById(a1, { organizationId: 'A', lean: true }))?.total).toBe(12);
    expect(finds).toHaveLength(4);
  });
  it('two connections to one cluster share a namespace; another cluster with the same names does not', async () => {
    const same = mongoose.createConnection(
      mongoose.connection
        .getClient()
        .options.hosts.map(String)
        .map((h) => `mongodb://${h}`)[0] ?? '',
    );
    const other = mongoose.createConnection('mongodb://127.0.0.1:1/x', {
      serverSelectionTimeoutMS: 50,
    });
    other.asPromise().catch(() => undefined);
    try {
      const schema = Model.schema;
      const onSame = new Repository<IOrder>(
        same.useDb(Model.db.name).model(Model.modelName, schema, Model.collection.name),
      );
      const onOther = new Repository<IOrder>(
        other.useDb(Model.db.name).model(Model.modelName, schema, Model.collection.name),
      );
      expect(onSame.identityMapKit.namespace()).toBe(repo.identityMapKit.namespace());
      expect(onOther.identityMapKit.namespace()).not.toBe(repo.identityMapKit.namespace());
    } finally {
      await same.close().catch(() => undefined);
      await other.close().catch(() => undefined);
    }
  });
});
