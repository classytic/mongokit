/**
 * Why `buildKeysetSegments` exists, pinned against the server.
 *
 * The cascade `$or` after a cursor is answered with one index scan per branch merged by `SORT_MERGE`. The
 * scans order null and missing as equal (the documented sort order), the merge puts MISSING before null.
 * With a cursor holding null at a sort key followed by another, several branches share the null prefix and
 * the merge interleaves them wrongly: rows repeat and others are skipped.
 *
 * Reported upstream: https://jira.mongodb.org/browse/SERVER-141586 (2026-12-13; 7.0.50, 8.0.40, 9.0.8).
 *
 * The first test documents the server behaviour on the single-`$or` form (if it ever fails, the server
 * fixed the merge and the split is no longer needed, but stays correct). The second asserts the engine's
 * segmented continuation returns exactly the next rows of a full sorted read.
 */

import { type Model, Schema, Types } from 'mongoose';
import { beforeAll, describe, expect, it } from 'vitest';
import { Repository } from '../../src/index.js';
import { buildKeysetFilter, buildKeysetSegments } from '../../src/pagination/utils/filter.js';
import { connectDB, createTestModel } from '../setup.js';

interface Row {
  _id: Types.ObjectId;
  a?: number | null;
  b?: string | null;
}

let M: Model<Row>;
const SORT = { a: 1 as const, b: -1 as const, _id: -1 as const };

beforeAll(async () => {
  await connectDB();
  const schema = new Schema<Row>({ a: Number, b: String });
  schema.index({ a: 1, b: -1, _id: -1 });
  M = await createTestModel<Row>('KeysetNullMerge', schema);
  await M.deleteMany({});
  // The null group of `a`: x-rows where `a` is null, and one Y-row (sorts after every x-row, `b`
  // descending) where `a` is MISSING. The merge pulls that Y-row ahead of the x-rows.
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < 8; i++) {
    const row: Record<string, unknown> = { _id: new Types.ObjectId(), b: i === 6 ? 'Y' : 'x' };
    if (i !== 6) row.a = null;
    rows.push(row);
  }
  await M.collection.insertMany(rows);
});

async function scenario() {
  const all = (await M.find({}).sort(SORT).lean()) as Row[];
  // The cursor: the first null-group row with b = 'x' whose `a` is null and which has x-rows after it.
  const at = all.findIndex((r, i) => r.b === 'x' && r.a === null && all[i + 1]?.b === 'x');
  const cursor = all[at] as Row;
  return { all, at, cursor, values: { a: null, b: cursor.b } };
}

describe('keyset continuation with a null cursor value before another key', () => {
  it('server behaviour: the single $or form, merged, misorders missing against null', async () => {
    const { all, at, cursor, values } = await scenario();
    const filter = buildKeysetFilter({}, SORT, null, cursor._id, values);
    const merged = (await M.find(filter).sort(SORT).lean()) as Row[];
    const inMemory = (await M.find(filter).sort(SORT).hint({ $natural: 1 }).lean()) as Row[];
    const expected = all.slice(at + 1).map((r) => String(r._id));
    // The in-memory sort agrees with the full read; the index-merged plan does not.
    expect(inMemory.map((r) => String(r._id))).toEqual(expected);
    expect(merged.map((r) => String(r._id))).not.toEqual(expected);
  });

  it('the segmented continuation returns exactly the rows after the cursor, in order', async () => {
    const { all, at, cursor, values } = await scenario();
    const segments = buildKeysetSegments({}, SORT, cursor._id, values);
    expect(segments.length).toBe(1 + 0 + 1); // the rest of the null group, then the typed rows (none here)
    const out: Row[] = [];
    for (const s of segments) out.push(...((await M.find(s.filter).sort(s.sort).lean()) as Row[]));
    expect(out.map((r) => String(r._id))).toEqual(all.slice(at + 1).map((r) => String(r._id)));
  });

  it('through the repository: a walk of page size 1 sees every row once', async () => {
    const repo = new Repository<Row>(M);
    const all = (await M.find({}).sort(SORT).lean()) as Row[];
    const seen: string[] = [];
    let after: string | undefined;
    for (let i = 0; i < 100; i++) {
      const page = (await repo.getAll({
        sort: { a: 1, b: -1 },
        limit: 1,
        mode: 'keyset',
        ...(after ? { after } : {}),
      })) as { data: Row[]; next: string | null; hasMore: boolean };
      seen.push(...page.data.map((r) => String(r._id)));
      if (!page.hasMore) break;
      after = page.next ?? undefined;
    }
    expect(seen).toEqual(all.map((r) => String(r._id)));
  });
});
