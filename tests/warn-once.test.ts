/**
 * A per-call performance warning is logged once per (model, query shape) key per process,
 * from a bounded set (`warnOnce`, `src/utils/logger.ts`).
 */

import { Schema, type Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Repository } from '../src/index.js';
import { configureLogger, resetWarnOnce, WARN_ONCE_CAP, warnOnce } from '../src/utils/logger.js';
import { connectDB, createTestModel, disconnectDB } from './setup.js';

interface IWarnDoc {
  _id: Types.ObjectId;
  tenantId: string;
  status: string;
  amount: number;
  createdAt: Date;
}

const INDEX_HINT = 'no matching schema-declared';
const CAPPED_HINT = "countStrategy 'capped' is not supported";

describe('warnOnce', () => {
  let warnings: string[] = [];
  beforeEach(() => {
    warnings = [];
    resetWarnOnce();
    configureLogger({ warn: (m: string) => warnings.push(m) });
  });
  afterEach(() => configureLogger({ warn: console.warn.bind(console) }));

  it('logs a key once and a new key again', () => {
    for (let i = 0; i < 50; i++) warnOnce('a', 'message a');
    warnOnce('b', 'message b');
    expect(warnings).toEqual(['message a', 'message b']);
  });

  it('is bounded: past the cap the oldest key is evicted and may warn again', () => {
    for (let i = 0; i <= WARN_ONCE_CAP; i++) warnOnce(`k${i}`, `m${i}`);
    expect(warnings).toHaveLength(WARN_ONCE_CAP + 1);
    // k0 was evicted when k{CAP} arrived; the newest keys are still remembered.
    warnOnce(`k${WARN_ONCE_CAP}`, 'again');
    expect(warnings).toHaveLength(WARN_ONCE_CAP + 1);
    warnOnce('k0', 'k0 again');
    expect(warnings.at(-1)).toBe('k0 again');
  });
});

describe('per-call performance warnings fire once per key', () => {
  const originalEnv = process.env.NODE_ENV;
  let warnings: string[] = [];

  beforeAll(async () => {
    await connectDB();
  });
  afterAll(async () => {
    await disconnectDB();
    process.env.NODE_ENV = originalEnv;
  });
  beforeEach(() => {
    warnings = [];
    resetWarnOnce();
    process.env.NODE_ENV = 'production';
    configureLogger({ warn: (m: string) => warnings.push(m) });
  });
  afterEach(() => {
    process.env.NODE_ENV = 'test';
    configureLogger({ warn: console.warn.bind(console) });
  });

  const fields = {
    tenantId: { type: String, required: true },
    status: { type: String, default: 'open' },
    amount: { type: Number, default: 1 },
  };

  it('keyset getAll on an unindexed filter+sort, 100 calls: one warning per (model, filter shape, sort)', async () => {
    const Model = await createTestModel<IWarnDoc>(
      'WarnOnceKeyset',
      new Schema<IWarnDoc>(fields, { timestamps: true }),
    );
    const repo = new Repository<IWarnDoc>(Model);
    await Model.create([{ tenantId: 't1' }, { tenantId: 't2' }]);

    for (let i = 0; i < 100; i++) {
      await repo.getAll({
        mode: 'keyset',
        filters: { tenantId: i % 2 ? 't1' : 't2' }, // values differ, the shape does not
        sort: { createdAt: -1 },
        limit: 5,
      });
    }
    expect(warnings.filter((w) => w.includes(INDEX_HINT))).toHaveLength(1);

    // A different filter shape or sort is a different key: it warns, once.
    for (let i = 0; i < 10; i++) {
      await repo.getAll({
        mode: 'keyset',
        filters: { tenantId: 't1', status: 'open' },
        sort: { createdAt: -1 },
        limit: 5,
      });
      await repo.getAll({
        mode: 'keyset',
        filters: { tenantId: 't1' },
        sort: { amount: 1 },
        limit: 5,
      });
    }
    expect(warnings.filter((w) => w.includes(INDEX_HINT))).toHaveLength(3);
  });

  it("aggregatePaginate offset under a 'capped' policy: the downgrade notice fires once per model", async () => {
    const Model = await createTestModel<IWarnDoc>(
      'WarnOnceCapped',
      new Schema<IWarnDoc>(fields, { timestamps: true }),
    );
    const repo = new Repository<IWarnDoc>(Model, [], { defaultCountStrategy: 'capped' });
    await Model.create([{ tenantId: 't1' }, { tenantId: 't1' }]);

    for (let i = 0; i < 20; i++) {
      await repo.aggregatePaginate({
        groupBy: 'tenantId',
        measures: { n: { op: 'count' } },
        page: 1,
        limit: 10,
      });
    }
    expect(warnings.filter((w) => w.includes(CAPPED_HINT))).toHaveLength(1);
  });
});
