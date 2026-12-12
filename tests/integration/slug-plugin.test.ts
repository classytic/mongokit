/**
 * slugPlugin against a real mongod: generation on create / createMany / update,
 * the caller's slug winning verbatim, scope per tenant, reserved slugs, the
 * collision strategies, refused multi-document writes, and race safety (parallel
 * inserts of one name, a forced collision on every attempt, a transaction).
 */

import mongoose, { Schema } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  batchOperationsPlugin,
  methodRegistryPlugin,
  multiTenantPlugin,
  slugPlugin,
} from '../../src/index.js';
import type { SlugPluginOptions } from '../../src/plugins/slug.plugin.js';
import Repository from '../../src/Repository.js';
import { connectDB, createTestModel, disconnectDB } from '../setup.js';

interface IGuide {
  _id: mongoose.Types.ObjectId;
  name: string;
  slug?: string;
  organizationId?: string;
}

/** A plain slugify for the kit's own tests; hosts pass @classytic/primitives/slug. */
const slugify = (text: string): string => {
  const s = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!s) throw new Error(`no slug in "${text}"`);
  return s;
};

let Guide: mongoose.Model<IGuide>;
let TenantGuide: mongoose.Model<IGuide>;

const statusOf = async (p: Promise<unknown>): Promise<number | undefined> => {
  try {
    await p;
  } catch (e) {
    return (e as { status?: number }).status;
  }
  return undefined;
};

const repoOf = (options: Partial<SlugPluginOptions> = {}, model = Guide) =>
  new Repository<IGuide>(model, [
    methodRegistryPlugin(),
    batchOperationsPlugin(),
    slugPlugin({ sourceField: 'name', slugify, ...options }),
  ]) as Repository<IGuide> & Record<string, any>;

beforeAll(async () => {
  await connectDB();
  const schema = new Schema<IGuide>({ name: { type: String, required: true }, slug: String });
  schema.index({ slug: 1 }, { unique: true });
  Guide = await createTestModel('SlugPluginGuide', schema);
  const tenantSchema = new Schema<IGuide>({
    name: { type: String, required: true },
    slug: String,
    organizationId: { type: String, required: true },
  });
  tenantSchema.index({ organizationId: 1, slug: 1 }, { unique: true });
  TenantGuide = await createTestModel('SlugPluginTenantGuide', tenantSchema);
}, 60_000);

afterAll(async () => {
  await disconnectDB();
});

beforeEach(async () => {
  await Guide.deleteMany({});
  await TenantGuide.deleteMany({});
});

describe('slugPlugin: options', () => {
  it('requires slugify and sourceField', () => {
    expect(() => slugPlugin({ sourceField: 'name' } as never)).toThrow(/slugify/);
    expect(() => slugPlugin({ slugify } as never)).toThrow(/sourceField/);
  });

  it('refuses a model without the unique index on scope + slug', async () => {
    const schema = new Schema<IGuide>({ name: String, slug: String, organizationId: String });
    schema.index({ slug: 1 });
    const Plain = await createTestModel('SlugPluginNoUnique', schema);
    expect(() => new Repository(Plain, [slugPlugin({ sourceField: 'name', slugify })])).toThrow(
      /unique index on \{ slug: 1 \}/,
    );
    // The index exists but not for this scope.
    expect(
      () =>
        new Repository(Guide, [
          slugPlugin({ sourceField: 'name', slugify, scope: ['organizationId'] }),
        ]),
    ).toThrow();
  });

  it('refuses a field the schema does not have', () => {
    expect(() => new Repository(Guide, [slugPlugin({ sourceField: 'title', slugify })])).toThrow(
      /title/,
    );
  });
});

describe('slugPlugin: create', () => {
  it('derives the slug and numbers collisions from 2', async () => {
    const repo = repoOf();
    const a = await repo.create({ name: 'T-Shirts & Tops' });
    const b = await repo.create({ name: 'T-Shirts & Tops' });
    const c = await repo.create({ name: 't-shirts tops' });
    expect([a.slug, b.slug, c.slug]).toEqual([
      't-shirts-tops',
      't-shirts-tops-2',
      't-shirts-tops-3',
    ]);
  });

  it('counterStart: 1 numbers from 1', async () => {
    const repo = repoOf({ counterStart: 1 });
    await repo.create({ name: 'Main' });
    expect((await repo.create({ name: 'Main' })).slug).toBe('main-1');
  });

  it('takes the first free number, not a number embedded in another name', async () => {
    const repo = repoOf();
    await repo.create({ name: 'Summer Sale' });
    await repo.create({ name: 'Summer Sale 2024' });
    expect((await repo.create({ name: 'Summer Sale' })).slug).toBe('summer-sale-2');
  });

  it('keeps a slug the caller sets, verbatim', async () => {
    const repo = repoOf();
    expect((await repo.create({ name: 'Anything', slug: 'Custom Slug' })).slug).toBe('Custom Slug');
  });

  it('a caller slug that collides is a 409, never silently suffixed', async () => {
    const repo = repoOf();
    await repo.create({ name: 'One', slug: 'taken' });
    expect(await statusOf(repo.create({ name: 'Two', slug: 'taken' }))).toBe(409);
    expect(await Guide.countDocuments({ slug: /^taken/ })).toBe(1);
  });

  it('fails loudly when there is nothing to derive from', async () => {
    const repo = repoOf();
    expect(await statusOf(repo.create({ name: '' }))).toBe(400);
    await expect(repo.create({ name: '!!!' })).rejects.toThrow(/no slug/);
  });

  it('a SlugError from slugify is a 400 carrying its code', async () => {
    const refuse = () => {
      throw Object.assign(new Error('leaves no slug character'), {
        name: 'SlugError',
        code: 'EMPTY_SLUG',
      });
    };
    const repo = repoOf({ slugify: refuse });
    await expect(repo.create({ name: 'ঢাকা' })).rejects.toMatchObject({
      status: 400,
      code: 'EMPTY_SLUG',
    });
    expect(await Guide.countDocuments()).toBe(0);
  });

  it('skips reserved slugs and refuses one set by hand', async () => {
    const repo = repoOf({ reserved: ['new', 'new-2'] });
    expect((await repo.create({ name: 'New' })).slug).toBe('new-3');
    expect(await statusOf(repo.create({ name: 'x', slug: 'new' }))).toBe(400);
  });

  it('short-id: a collision takes a 6-character suffix derived from the id', async () => {
    const repo = repoOf({ collision: 'short-id' });
    await repo.create({ name: 'Main' });
    const b = await repo.create({ name: 'Main' });
    expect(b.slug).toMatch(/^main-[0-9a-z]{6}$/);
  });

  it('maxLength cuts the base so the suffix fits', async () => {
    const repo = repoOf({ maxLength: 12 });
    expect((await repo.create({ name: 'summer sale collection' })).slug).toBe('summer-sale');
    expect((await repo.create({ name: 'summer sale collection' })).slug).toBe('summer-2');
  });
});

describe('slugPlugin: scope', () => {
  it('is unique per tenant, with the tenant injected by multiTenantPlugin', async () => {
    const repo = new Repository<IGuide>(TenantGuide, [
      multiTenantPlugin({ tenantField: 'organizationId' }),
      slugPlugin({ sourceField: 'name', slugify, scope: ['organizationId'] }),
    ]);
    const a = await repo.create({ name: 'Main' }, { organizationId: 'org-a' } as never);
    const b = await repo.create({ name: 'Main' }, { organizationId: 'org-b' } as never);
    const c = await repo.create({ name: 'Main' }, { organizationId: 'org-a' } as never);
    expect([a.slug, b.slug, c.slug]).toEqual(['main', 'main', 'main-2']);
  });
});

describe('slugPlugin: createMany', () => {
  it('numbers duplicates within the batch and against the collection', async () => {
    const repo = repoOf();
    await repo.create({ name: 'Kids' });
    const docs = await repo.createMany([
      { name: 'Kids' },
      { name: 'Kids' },
      { name: 'Men' },
      { name: 'x', slug: 'kept' },
    ]);
    expect(docs.map((d: IGuide) => d.slug)).toEqual(['kids-2', 'kids-3', 'men', 'kept']);
  });
});

describe('slugPlugin: update', () => {
  it('leaves the slug alone on rename unless updateOnChange', async () => {
    const repo = repoOf();
    const a = await repo.create({ name: 'Old' });
    expect((await repo.update(a._id, { name: 'New Name' }))?.slug).toBe('old');
  });

  it('updateOnChange regenerates from the new name (flat and $set patches)', async () => {
    const repo = repoOf({ updateOnChange: true });
    const a = await repo.create({ name: 'Old' });
    expect((await repo.update(a._id, { name: 'New Name' }))?.slug).toBe('new-name');
    expect((await repo.update(a._id, { $set: { name: 'Newer' } }))?.slug).toBe('newer');
  });

  it('a rename onto a held name takes the next number; its own slug is not a collision', async () => {
    const repo = repoOf({ updateOnChange: true });
    await repo.create({ name: 'Tops' });
    const b = await repo.create({ name: 'Shirts' });
    expect((await repo.update(b._id, { name: 'Tops' }))?.slug).toBe('tops-2');
    expect((await repo.update(b._id, { name: 'Tops', note: 1 }))?.slug).toBe('tops-2');
    const c = await repo.create({ name: 'Solo' });
    expect((await repo.update(c._id, { name: 'SOLO' }))?.slug).toBe('solo');
  });

  it('a slug set by hand wins over regeneration', async () => {
    const repo = repoOf({ updateOnChange: true });
    const a = await repo.create({ name: 'Old' });
    expect((await repo.update(a._id, { name: 'New', slug: 'hand-made' }))?.slug).toBe('hand-made');
  });

  it("slug '' or null regenerates from the current name", async () => {
    const repo = repoOf();
    const a = await repo.create({ name: 'Main', slug: 'custom' });
    expect((await repo.update(a._id, { slug: '' }))?.slug).toBe('main');
    await repo.update(a._id, { slug: 'custom' });
    expect((await repo.update(a._id, { $set: { slug: null } }))?.slug).toBe('main');
  });

  it('refuses multi-document writes it cannot give per-document slugs', async () => {
    const repo = repoOf({ updateOnChange: true });
    const a = await repo.create({ name: 'A' });
    expect(await statusOf(repo.updateMany({}, { $set: { name: 'Same' } }))).toBe(400);
    expect(await statusOf(repo.findOneAndUpdate({ _id: a._id }, { $set: { name: 'B' } }))).toBe(
      400,
    );
    expect(await statusOf(repo.bulkWrite([{ insertOne: { document: { name: 'C' } } }]))).toBe(400);
    expect(await statusOf(repo.updateMany({}, { $set: { slug: '' } }))).toBe(400);
    // A write that does not touch the source is fine.
    expect(
      await statusOf(repoOf().updateMany({ name: 'A' }, { $set: { name: 'Same' } })),
    ).toBeUndefined();
  });
});

describe('slugPlugin: race safety', () => {
  it('parallel creates of one name all succeed with distinct slugs', async () => {
    const repo = repoOf();
    const settled = await Promise.allSettled(
      Array.from({ length: 8 }, () => repo.create({ name: 'Flash Sale' })),
    );
    expect(settled.filter((r) => r.status === 'rejected')).toEqual([]);
    const slugs = settled.map((r) => (r as PromiseFulfilledResult<IGuide>).value.slug).sort();
    expect(new Set(slugs).size).toBe(8);
    expect(slugs).toEqual(
      ['flash-sale', ...Array.from({ length: 7 }, (_, i) => `flash-sale-${i + 2}`)].sort(),
    );
  });

  /** A competitor that takes the chosen slug just before each insert. */
  const stealing = (times: number, inSession = false) => {
    const repo = repoOf({ maxAttempts: 3 });
    let left = times;
    repo.useMiddleware(async ({ operation, context, next }) => {
      if (operation === 'create' && left > 0) {
        left--;
        const slug = (context.data as IGuide).slug;
        await Guide.collection.insertOne(
          { name: 'competitor', slug },
          inSession ? { session: context.session as mongoose.mongo.ClientSession } : {},
        );
      }
      return next();
    });
    return repo;
  };

  it('re-picks a generated slug that lost the race', async () => {
    const doc = await stealing(2).create({ name: 'Drop' });
    expect(doc.slug).toBe('drop-3');
    expect(await Guide.countDocuments()).toBe(3);
  });

  it('gives up loudly after maxAttempts', async () => {
    const repo = stealing(10);
    await expect(repo.create({ name: 'Drop' })).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/after 3 attempts/),
    });
  });

  it('does not retry inside a transaction: the server aborted it', async () => {
    const repo = stealing(1, true);
    const session = await mongoose.startSession();
    try {
      const outcome = session.withTransaction(() => repo.create({ name: 'Txn' }, { session }));
      await expect(outcome).rejects.toMatchObject({
        status: 409,
        message: expect.stringMatching(/retry it/),
      });
    } finally {
      await session.endSession();
    }
    expect(await Guide.countDocuments({ name: 'Txn' })).toBe(0);
  });
});
