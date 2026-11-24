/**
 * `facetCounts` counts rows per distinct value under the scope a list read applies: the tenant
 * plugin, soft-delete, each facet's own filter and the repository's `search`; buckets are
 * ordered by count and capped at `limit` with `truncated` reported.
 */

import { type Model, Schema } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Repository, softDeletePlugin } from '../src/index.js';
import { multiTenantPlugin } from '../src/plugins/multi-tenant.plugin.js';
import { connectDB, createTestModel, disconnectDB } from './setup.js';

interface IInvoice {
  number: string;
  status: string;
  type: string;
  organizationId: string;
  deletedAt?: Date | null;
}

let Invoice: Model<IInvoice>;
let repo: Repository<IInvoice>;
const A = { organizationId: 'org-a' };

beforeAll(async () => {
  await connectDB();
  Invoice = await createTestModel(
    'FacetCountsInvoice',
    new Schema<IInvoice>({
      number: String,
      status: String,
      type: String,
      organizationId: String,
      deletedAt: { type: Date, default: null },
    }),
  );
  repo = new Repository<IInvoice>(
    Invoice,
    [multiTenantPlugin({ required: true }), softDeletePlugin({ deletedField: 'deletedAt' })],
    {},
    { searchMode: 'regex', searchFields: ['number'] },
  );
});

afterAll(async () => {
  await disconnectDB();
});

beforeEach(async () => {
  await Invoice.deleteMany({});
  const row = (number: string, status: string, type: string, organizationId = 'org-a') => ({
    number,
    status,
    type,
    organizationId,
  });
  await Invoice.insertMany([
    row('INV-1', 'posted', 'sale'),
    row('INV-2', 'posted', 'sale'),
    row('INV-3', 'posted', 'credit'),
    row('INV-4', 'draft', 'sale'),
    row('INV-5', 'paid', 'sale'),
    row('BIL-6', 'paid', 'credit'),
    row('INV-7', 'posted', 'sale', 'org-b'),
    row('INV-8', 'posted', 'sale', 'org-b'),
    { ...row('INV-9', 'void', 'sale'), deletedAt: new Date() },
  ]);
});

describe('facetCounts', () => {
  it('counts the caller tenant only, without soft-deleted rows, most rows first', async () => {
    const result = await repo.facetCounts({ facets: [{ field: 'status' }], limit: 10 }, A);
    expect(result.status).toEqual({
      buckets: [
        { value: 'posted', count: 3 },
        { value: 'paid', count: 2 },
        { value: 'draft', count: 1 },
      ],
      truncated: false,
    });
  });

  it('applies each facet its own filter', async () => {
    const result = await repo.facetCounts(
      {
        facets: [
          { field: 'status', filter: { type: 'sale' } },
          { field: 'type', filter: { status: 'posted' } },
        ],
        limit: 10,
      },
      A,
    );
    expect(result.status?.buckets).toEqual([
      { value: 'posted', count: 2 },
      { value: 'draft', count: 1 },
      { value: 'paid', count: 1 },
    ]);
    expect(result.type?.buckets).toEqual([
      { value: 'sale', count: 2 },
      { value: 'credit', count: 1 },
    ]);
  });

  it('applies the search exactly as getAll does', async () => {
    const result = await repo.facetCounts(
      { facets: [{ field: 'status' }], search: 'BIL', limit: 10 },
      A,
    );
    expect(result.status?.buckets).toEqual([{ value: 'paid', count: 1 }]);
    const listed = await repo.getAll({ search: 'BIL' }, A);
    expect('total' in listed ? listed.total : -1).toBe(1);
  });

  it('caps the buckets at limit and reports the truncation', async () => {
    const result = await repo.facetCounts({ facets: [{ field: 'status' }], limit: 2 }, A);
    expect(result.status).toEqual({
      buckets: [
        { value: 'posted', count: 3 },
        { value: 'paid', count: 2 },
      ],
      truncated: true,
    });
  });

  it('refuses a call that names no tenant, like every other read', async () => {
    await expect(repo.facetCounts({ facets: [{ field: 'status' }], limit: 5 })).rejects.toThrow(
      /organizationId/,
    );
  });

  it('refuses a limit that is not a positive integer', async () => {
    await expect(repo.facetCounts({ facets: [{ field: 'status' }], limit: 0 }, A)).rejects.toThrow(
      /positive integer/,
    );
  });
});
