/**
 * `indexCheckPlugin` (opt-in): on a repository's first operation it compares the model's
 * DECLARED indexes with the server's (`verifyIndexes`) and logs the missing ones once. The
 * per-call keyset warning reads declarations only, so a declared-but-never-built index
 * (autoIndex off, no deploy step) is otherwise silent while the server scans and sorts in memory.
 */

import mongoose, { Schema, type Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Repository } from '../../src/index.js';
import { type IndexVerifyReport, indexCheckPlugin } from '../../src/indexes/verify-indexes.js';
import { configureLogger } from '../../src/utils/logger.js';
import { connectDB, disconnectDB } from '../setup.js';

interface IRow {
  _id: Types.ObjectId;
  tenantId: string;
  createdAt: Date;
}

describe('indexCheckPlugin', () => {
  let warnings: string[] = [];
  beforeAll(async () => {
    await connectDB();
  });
  afterAll(async () => {
    await disconnectDB();
  });
  beforeEach(() => {
    warnings = [];
    configureLogger({ warn: (m: string) => warnings.push(m) });
  });
  afterEach(() => configureLogger({ warn: console.warn.bind(console) }));

  it('reports a declared index the database never built, once, on first use', async () => {
    const schema = new Schema<IRow>(
      { tenantId: String, createdAt: Date },
      { autoIndex: false, autoCreate: false },
    );
    schema.index({ tenantId: 1, createdAt: -1, _id: -1 }); // declared, never built
    const Model = mongoose.model<IRow>('IndexCheckUnbuilt', schema);
    await Model.createCollection();
    await Model.create({ tenantId: 't1', createdAt: new Date() });

    const reports: IndexVerifyReport[] = [];
    let reported!: () => void;
    const first = new Promise<void>((r) => {
      reported = r;
    });
    const repo = new Repository<IRow>(Model, [
      indexCheckPlugin({
        onReport: (r) => {
          reports.push(r);
          reported();
        },
      }),
    ]);

    await repo.getAll({ filters: { tenantId: 't1' }, sort: { createdAt: -1 }, limit: 5 });
    await first;
    await repo.getAll({ filters: { tenantId: 't1' }, sort: { createdAt: -1 }, limit: 5 });
    await new Promise((r) => setTimeout(r, 50));

    expect(reports).toHaveLength(1);
    expect(reports[0]?.missingRegular.map((m) => m.key)).toEqual([
      JSON.stringify({ tenantId: 1, createdAt: -1, _id: -1 }),
    ]);
    const logged = warnings.filter((w) => w.includes('indexCheckPlugin'));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('IndexCheckUnbuilt');
    expect(logged[0]).toContain('{"tenantId":1,"createdAt":-1,"_id":-1}');
  });

  it('is silent when every declared index is built', async () => {
    const schema = new Schema<IRow>(
      { tenantId: String, createdAt: Date },
      { autoIndex: false, autoCreate: false },
    );
    schema.index({ tenantId: 1, createdAt: -1, _id: -1 });
    const Model = mongoose.model<IRow>('IndexCheckBuilt', schema);
    await Model.createCollection();
    await Model.createIndexes();

    let reported!: (r: IndexVerifyReport) => void;
    const report = new Promise<IndexVerifyReport>((r) => {
      reported = r;
    });
    const repo = new Repository<IRow>(Model, [indexCheckPlugin({ onReport: (r) => reported(r) })]);
    await repo.getAll({ filters: { tenantId: 't1' }, limit: 5 });

    const r = await report;
    expect(r.modelsChecked).toBe(1);
    expect(r.missingRegular).toHaveLength(0);
    expect(warnings.filter((w) => w.includes('indexCheckPlugin'))).toHaveLength(0);
  });

  it('is not installed by default', () => {
    const Model = mongoose.model<IRow>(
      'IndexCheckDefault',
      new Schema<IRow>({ tenantId: String, createdAt: Date }, { autoCreate: false }),
    );
    expect(() => new Repository<IRow>(Model, [], {}, { requirePlugins: ['index-check'] })).toThrow(
      /index-check/,
    );
  });
});
