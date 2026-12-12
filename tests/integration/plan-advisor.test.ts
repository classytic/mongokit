/**
 * The plan advisor (docs/pagination.md, "The advisor"): each list shape a process serves is explained once,
 * and a winning plan with COLLSCAN or an in-memory SORT is reported with the ESR + `_id` index that serves
 * it. Off under NODE_ENV=test unless enabled; never inside a transaction.
 */

import { type Model, Schema } from 'mongoose';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  configurePaginationDefaults,
  type PlanAdvice,
  Repository,
  resetPaginationDefaults,
  resetPlanAdvisor,
} from '../../src/index.js';
import { connectDB, createTestModel } from '../setup.js';

interface Row {
  status: string;
  reportedAt: Date;
}

let Bare: Model<Row>;
let Esr: Model<Row>;

beforeAll(async () => {
  await connectDB();
  Bare = await createTestModel<Row>(
    'PlanAdvisorBare',
    new Schema<Row>({ status: String, reportedAt: Date }),
  );
  const esr = new Schema<Row>({ status: String, reportedAt: Date });
  esr.index({ status: 1, reportedAt: -1, _id: -1 });
  esr.index({ reportedAt: -1, _id: -1 });
  Esr = await createTestModel<Row>('PlanAdvisorEsr', esr);
  const rows = Array.from({ length: 60 }, (_, i) => ({
    status: ['a', 'b', 'c'][i % 3] as string,
    reportedAt: new Date(Date.UTC(2026, 0, 1, 0, Math.floor(i / 4))),
  }));
  await Bare.insertMany(rows);
  await Esr.insertMany(rows);
});

afterEach(() => {
  resetPaginationDefaults();
  resetPlanAdvisor();
});
afterAll(async () => {
  await Bare.deleteMany({});
  await Esr.deleteMany({});
});

/** The advice arrives after the page (fire and forget): wait for it. */
async function collect(run: () => Promise<unknown>, wait = 400): Promise<PlanAdvice[]> {
  const found: PlanAdvice[] = [];
  configurePaginationDefaults({
    planAdvisor: { enabled: true, log: false, onAdvice: (a) => found.push(a) },
  });
  await run();
  await new Promise((r) => setTimeout(r, wait));
  return found;
}

describe('plan advisor', () => {
  it('reports an in-memory SORT / COLLSCAN on an offset list and names the ESR + _id index', async () => {
    const repo = new Repository<Row>(Bare);
    const advice = await collect(() =>
      repo.getAll({
        filters: { status: 'a' },
        sort: { reportedAt: -1 },
        page: 1,
        limit: 5,
        countStrategy: 'none',
      }),
    );
    expect(advice).toHaveLength(1);
    const a = advice[0] as PlanAdvice;
    expect(a.mode).toBe('offset');
    expect(a.stages).toEqual(expect.arrayContaining(['COLLSCAN', 'SORT']));
    expect(a.recommendedIndex).toEqual({ status: 1, reportedAt: -1, _id: -1 });
    expect(a.message).toContain('{ status: 1, reportedAt: -1, _id: -1 }');
    // Shapes only: the filter value never appears.
    expect(a.shape).not.toContain('"a"');
  });

  it('explains each shape once per process', async () => {
    const repo = new Repository<Row>(Bare);
    const advice = await collect(async () => {
      for (let p = 1; p <= 3; p++)
        await repo.getAll({
          filters: { status: 'b' },
          sort: { reportedAt: -1 },
          page: p,
          limit: 5,
          countStrategy: 'none',
        });
    });
    expect(advice).toHaveLength(1);
  });

  it('is silent when the ESR + _id index serves the page (offset and keyset, first page and continuation)', async () => {
    const repo = new Repository<Row>(Esr);
    const advice = await collect(async () => {
      await repo.getAll({
        filters: { status: 'a' },
        sort: { reportedAt: -1 },
        page: 2,
        limit: 5,
        countStrategy: 'none',
      });
      const first = (await repo.getAll({
        filters: { status: 'a' },
        sort: { reportedAt: -1 },
        limit: 5,
        mode: 'keyset',
      })) as {
        next: string;
      };
      await repo.getAll({
        filters: { status: 'a' },
        sort: { reportedAt: -1 },
        limit: 5,
        after: first.next,
      });
      await repo.getAll({ sort: { reportedAt: -1 }, limit: 5, mode: 'keyset' });
    });
    expect(advice).toEqual([]);
  });

  it('flags a keyset continuation separately from its first page', async () => {
    const repo = new Repository<Row>(Bare);
    const advice = await collect(async () => {
      const first = (await repo.getAll({ sort: { reportedAt: -1 }, limit: 5, mode: 'keyset' })) as {
        next: string;
      };
      await repo.getAll({ sort: { reportedAt: -1 }, limit: 5, after: first.next });
    });
    expect(advice.map((a) => a.mode)).toEqual(['keyset', 'keyset']);
    expect(advice[0]?.recommendedIndex).toEqual({ reportedAt: -1, _id: -1 });
  });

  it('is off under NODE_ENV=test unless enabled', async () => {
    const found: PlanAdvice[] = [];
    configurePaginationDefaults({ planAdvisor: { log: false, onAdvice: (a) => found.push(a) } });
    await new Repository<Row>(Bare).getAll({
      filters: { status: 'c' },
      sort: { reportedAt: 1 },
      page: 1,
      limit: 5,
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(found).toEqual([]);
  });
});
