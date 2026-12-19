/**
 * Better Auth indexes: Better Auth names and creates every index its schema declares
 * (`betterAuthIndexPlugin` adds the lookups that schema lacks); `ensureBetterAuthIndexes`
 * keeps only the `expiresAt` TTL reapers, accepts an equivalent index under any name, and
 * reports an index that would block Better Auth's own.
 */

import {
  getAuthTablesWithResolvedIndexes,
  getDatabaseIndexName,
} from '@better-auth/core/db/internal';
import { mongodbAdapter } from '@better-auth/mongo-adapter';
import { betterAuth } from 'better-auth';
import { organization } from 'better-auth/plugins';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  BA_TTL_COLLECTIONS_BY_PLUGIN,
  betterAuthIndexName,
  betterAuthIndexPlugin,
  ensureBetterAuthIndexes,
  ensureBetterAuthSessionTtl,
} from '../../src/better-auth/index.js';
import { connectDB, disconnectDB } from '../setup.js';

const DB_NAME = `ba_indexes_${process.pid}`;
const db = () => mongoose.connection.getClient().db(DB_NAME);

type Ix = {
  name: string;
  key: Record<string, number>;
  unique?: boolean;
  expireAfterSeconds?: number;
};
async function indexes(collection: string): Promise<Ix[]> {
  try {
    return ((await db().collection(collection).indexes()) as Ix[]).filter((i) => i.name !== '_id_');
  } catch {
    return [];
  }
}

beforeAll(async () => {
  await connectDB();
});
afterAll(async () => {
  await db()
    .dropDatabase()
    .catch(() => undefined);
  await disconnectDB();
});
beforeEach(async () => {
  await db()
    .dropDatabase()
    .catch(() => undefined);
});

describe('betterAuthIndexName', () => {
  it("matches Better Auth's own rule, including the hashed form past 63 bytes", () => {
    const cases: Array<[string, string[], boolean]> = [
      ['user', ['email'], true],
      ['session', ['userId'], false],
      ['member', ['organizationId', 'userId'], true],
      ['a_very_long_table_name_for_testing', ['firstLongFieldName', 'secondLongFieldName'], false],
    ];
    for (const [table, fields, unique] of cases) {
      expect(betterAuthIndexName(table, fields, unique)).toBe(
        getDatabaseIndexName(table, { fields, unique }),
      );
    }
  });
});

describe('betterAuthIndexPlugin', () => {
  it("lands in Better Auth's resolved schema under Better Auth's names", () => {
    const { indexesByTable } = getAuthTablesWithResolvedIndexes({
      plugins: [betterAuthIndexPlugin({ plugins: ['organization'] }) as never, organization()],
    });
    expect(indexesByTable.get('account')).toContainEqual(
      expect.objectContaining({ name: 'account_providerId_accountId_uidx', unique: true }),
    );
    expect(indexesByTable.get('member')).toContainEqual(
      expect.objectContaining({ name: 'member_organizationId_userId_uidx', unique: true }),
    );
  });

  it('allows one owner per provider identity alongside a lookup index', async () => {
    const accounts = db().collection('account');
    await accounts.createIndex(
      { providerId: 1, accountId: 1 },
      { name: 'account_providerId_accountId_idx' },
    );
    const auth = betterAuth({
      secret: 'mongokit-better-auth-test-secret-32+chars',
      baseURL: 'http://test',
      database: mongodbAdapter(db()),
      plugins: [betterAuthIndexPlugin()],
    });
    const { adapter } = await auth.$context;
    const create = (providerId: string) =>
      adapter.create({
        model: 'account',
        data: {
          providerId,
          accountId: 'subject',
          userId: new mongoose.Types.ObjectId().toHexString(),
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      });
    const results = await Promise.allSettled([create('one'), create('one')]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(await accounts.countDocuments({ providerId: 'one', accountId: 'subject' })).toBe(1);
    await create('two');
    expect(await accounts.countDocuments({ accountId: 'subject' })).toBe(2);
    expect(await indexes('account')).toContainEqual(
      expect.objectContaining({ name: 'account_providerId_accountId_uidx', unique: true }),
    );
  });

  it('declares no table the host did not enable', () => {
    expect(Object.keys(betterAuthIndexPlugin().schema)).toEqual(['account']);
  });

  it('Better Auth creates the declared index itself on the first write', async () => {
    const auth = betterAuth({
      secret: 'mongokit-better-auth-test-secret-32+chars',
      baseURL: 'http://test',
      database: mongodbAdapter(db()),
      plugins: [betterAuthIndexPlugin({ plugins: ['organization'] }), organization()],
    });
    const ctx = await auth.$context;
    await ctx.adapter.create({
      model: 'member',
      data: { organizationId: 'o1', userId: 'u1', role: 'owner', createdAt: new Date() },
    });
    const member = await indexes('member');
    expect(member.find((i) => i.name === 'member_organizationId_userId_uidx')?.unique).toBe(true);
  });
});

describe('ensureBetterAuthIndexes', () => {
  it("creates only the TTL reapers, under Better Auth's naming rule", async () => {
    const report = await ensureBetterAuthIndexes(db(), { plugins: ['organization'] });
    expect(report.map((r) => [r.collection, r.name, r.status])).toEqual([
      ['session', 'session_expiresAt_idx', 'created'],
      ['verification', 'verification_expiresAt_idx', 'created'],
      ['invitation', 'invitation_expiresAt_idx', 'created'],
    ]);
    expect((await indexes('session')).map((i) => [i.name, i.expireAfterSeconds])).toEqual([
      ['session_expiresAt_idx', 0],
    ]);
    expect(await indexes('user')).toEqual([]);
    expect(await indexes('member')).toEqual([]);
  });

  it('a Better-Auth-created index beside it is no failure', async () => {
    await db()
      .collection('user')
      .createIndex({ email: 1 }, { name: 'user_email_uidx', unique: true });
    await db()
      .collection('session')
      .createIndex({ token: 1 }, { name: 'session_token_uidx', unique: true });
    await db()
      .collection('session')
      .createIndex({ userId: 1 }, { name: 'session_userId_idx', unique: false });
    await db()
      .collection('member')
      .createIndex(
        { organizationId: 1, userId: 1 },
        { name: 'member_organizationId_userId_uidx', unique: true },
      );
    const report = await ensureBetterAuthIndexes(db(), { plugins: ['organization'] });
    expect(report.filter((r) => r.status !== 'created')).toEqual([]);
  });

  it('an equivalent TTL index under an old name is satisfied, not failed, and left alone', async () => {
    await db()
      .collection('session')
      .createIndex({ expiresAt: 1 }, { name: 'ttl_session_expiresAt', expireAfterSeconds: 0 });
    const report = await ensureBetterAuthIndexes(db());
    expect(report.find((r) => r.collection === 'session')).toEqual({
      collection: 'session',
      name: 'ttl_session_expiresAt',
      status: 'exists',
    });
    expect((await indexes('session')).map((i) => i.name)).toEqual(['ttl_session_expiresAt']);
    expect(await ensureBetterAuthSessionTtl(db())).toBe(true);
  });

  it('the same key with incompatible options is degraded and never dropped', async () => {
    await db()
      .collection('session')
      .createIndex({ expiresAt: 1 }, { name: 'session_expiry_lookup' });
    const report = await ensureBetterAuthIndexes(db());
    const session = report.find((r) => r.collection === 'session');
    expect(session?.status).toBe('degraded');
    expect(session?.reason).toContain('session_expiry_lookup');
    expect((await indexes('session')).map((i) => i.name)).toEqual(['session_expiry_lookup']);
  });

  it("reports an old-named index that blocks Better Auth's own, and leaves it", async () => {
    await db()
      .collection('member')
      .createIndex({ organizationId: 1, userId: 1 }, { name: 'ba_member_org_user', unique: true });
    const report = await ensureBetterAuthIndexes(db(), { plugins: ['organization'] });
    const blocked = report.find((r) => r.collection === 'member');
    expect(blocked?.status).toBe('blocked');
    expect(blocked?.name).toBe('member_organizationId_userId_uidx');
    expect(blocked?.reason).toContain('ba_member_org_user');
    expect((await indexes('member')).map((i) => i.name)).toEqual(['ba_member_org_user']);
  });

  it('blocked is real: Better Auth then fails the write that creates its index', async () => {
    await db()
      .collection('member')
      .createIndex({ organizationId: 1, userId: 1 }, { name: 'ba_member_org_user', unique: true });
    const auth = betterAuth({
      secret: 'mongokit-better-auth-test-secret-32+chars',
      baseURL: 'http://test',
      database: mongodbAdapter(db()),
      plugins: [betterAuthIndexPlugin({ plugins: ['organization'] }), organization()],
    });
    const ctx = await auth.$context;
    await expect(
      ctx.adapter.create({
        model: 'member',
        data: { organizationId: 'o1', userId: 'u1', role: 'owner', createdAt: new Date() },
      }),
    ).rejects.toThrow(/different name/);
  });

  it('a non-unique index on a unique slot does not block Better Auth (both may exist)', async () => {
    await db()
      .collection('member')
      .createIndex({ organizationId: 1, userId: 1 }, { name: 'member_lookup' });
    const report = await ensureBetterAuthIndexes(db(), { plugins: ['organization'] });
    expect(report.find((r) => r.collection === 'member')).toBeUndefined();
  });

  it('honours usePlural, modelOverrides and exclude', async () => {
    await ensureBetterAuthIndexes(db(), { usePlural: true, exclude: ['verification'] });
    expect((await indexes('sessions')).map((i) => i.name)).toEqual(['sessions_expiresAt_idx']);
    expect(await indexes('verifications')).toEqual([]);
    await ensureBetterAuthIndexes(db(), { modelOverrides: { session: 'auth_sessions' } });
    expect((await indexes('auth_sessions')).map((i) => i.name)).toEqual([
      'auth_sessions_expiresAt_idx',
    ]);
  });

  it('covers every self-expiring collection', () => {
    expect(Object.values(BA_TTL_COLLECTIONS_BY_PLUGIN).flat().sort()).toEqual([
      'deviceCode',
      'invitation',
      'session',
      'verification',
    ]);
  });
});

describe('ensureBetterAuthIndexes — rateLimitStorage: database', () => {
  it('ensures { lastRequest: 1 } on rateLimit, named by Better Auth’s rule, only when asked', async () => {
    expect((await ensureBetterAuthIndexes(db())).some((r) => r.collection === 'rateLimit')).toBe(
      false,
    );
    const report = await ensureBetterAuthIndexes(db(), { rateLimitStorage: 'database' });
    const name = betterAuthIndexName('rateLimit', ['lastRequest']);
    expect(report.find((r) => r.collection === 'rateLimit')).toEqual({
      collection: 'rateLimit',
      name,
      status: 'created',
    });
    expect((await indexes('rateLimit')).map((i) => [i.name, i.key])).toEqual([
      [name, { lastRequest: 1 }],
    ]);
    const again = await ensureBetterAuthIndexes(db(), { rateLimitStorage: 'database' });
    expect(again.find((r) => r.collection === 'rateLimit')?.status).toBe('exists');
  });

  it('an equivalent index under another name is accepted and left alone', async () => {
    await db().collection('rateLimit').createIndex({ lastRequest: 1 }, { name: 'rl_last' });
    const report = await ensureBetterAuthIndexes(db(), { rateLimitStorage: 'database' });
    expect(report.find((r) => r.collection === 'rateLimit')).toEqual({
      collection: 'rateLimit',
      name: 'rl_last',
      status: 'exists',
    });
    expect((await indexes('rateLimit')).map((i) => i.name)).toEqual(['rl_last']);
  });

  it('honours usePlural and exclude', async () => {
    const plural = await ensureBetterAuthIndexes(db(), {
      rateLimitStorage: 'database',
      usePlural: true,
    });
    expect(plural.find((r) => r.collection.startsWith('rateLimit'))?.collection).toBe('rateLimits');
    const excluded = await ensureBetterAuthIndexes(db(), {
      rateLimitStorage: 'database',
      exclude: ['rateLimit'],
    });
    expect(excluded.some((r) => r.collection.startsWith('rateLimit'))).toBe(false);
  });
});
