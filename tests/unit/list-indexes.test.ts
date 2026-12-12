/**
 * The list index standard (docs/pagination.md, "Indexes"): every recommended index is ESR and ends with
 * `_id`; shapes an index already declared serves are not re-declared; a spec that would bloat the
 * collection is refused.
 */

import { Schema } from 'mongoose';
import { describe, expect, it } from 'vitest';
import {
  declareListIndexes,
  listIndexSpecFrom,
  recommendListIndexes,
} from '../../src/indexes/list-indexes.js';

describe('recommendListIndexes', () => {
  it('one ESR + _id index per (filter, sort) shape, the unfiltered list included', () => {
    const { recommended } = recommendListIndexes({
      filters: ['status', 'stationId'],
      sorts: ['-reportedAt'],
    });
    expect(recommended.map((r) => r.key)).toEqual([
      { reportedAt: -1, _id: -1 },
      { status: 1, reportedAt: -1, _id: -1 },
      { stationId: 1, reportedAt: -1, _id: -1 },
    ]);
  });

  it('scope fields lead every index, in order', () => {
    const { recommended } = recommendListIndexes({
      scope: ['organizationId', 'deletedAt'],
      filters: ['status'],
      sorts: ['-createdAt'],
    });
    expect(recommended.map((r) => Object.keys(r.key))).toEqual([
      ['organizationId', 'deletedAt', 'createdAt', '_id'],
      ['organizationId', 'deletedAt', 'status', 'createdAt', '_id'],
    ]);
  });

  it('an inverse sort reuses the same index; mixed directions keep their own', () => {
    const { recommended } = recommendListIndexes({
      sorts: ['-reportedAt', 'reportedAt', { priority: 1, reportedAt: -1 }],
    });
    expect(recommended.map((r) => r.key)).toEqual([
      { reportedAt: -1, _id: -1 },
      { priority: 1, reportedAt: -1, _id: -1 },
    ]);
    expect(recommended[0]?.serves).toEqual([
      '(no filter) sort -reportedAt,-_id',
      '(no filter) sort reportedAt,_id',
    ]);
  });

  it('a field filtered AND sorted takes its sort position (an index names a key once)', () => {
    const { recommended } = recommendListIndexes({
      filters: ['priority'],
      sorts: ['priority'],
      unfiltered: false,
    });
    expect(recommended.map((r) => r.key)).toEqual([{ priority: 1, _id: 1 }]);
  });

  it('skips shapes a declared index already serves; an index without _id does not serve', () => {
    const report = recommendListIndexes(
      { filters: ['status', 'lineId'], sorts: ['-reportedAt'], unfiltered: false },
      [[{ status: 1, reportedAt: -1, _id: -1 }], [{ lineId: 1, reportedAt: -1 }]],
    );
    expect(report.served.map((s) => s.shape)).toEqual(['status= sort -reportedAt,-_id']);
    expect(report.recommended.map((r) => r.key)).toEqual([{ lineId: 1, reportedAt: -1, _id: -1 }]);
  });

  it('a sparse or partial index never serves; a collation must match', () => {
    const r1 = recommendListIndexes({ sorts: ['name'] }, [[{ name: 1, _id: 1 }, { sparse: true }]]);
    expect(r1.recommended).toHaveLength(1);
    const coll = { collation: { locale: 'en', strength: 2 } };
    const r2 = recommendListIndexes({ sorts: ['name'], options: coll }, [[{ name: 1, _id: 1 }]]);
    expect(r2.recommended[0]?.options).toEqual(coll);
    const r3 = recommendListIndexes({ sorts: ['name'], options: coll }, [
      [{ name: 1, _id: 1 }, coll],
    ]);
    expect(r3.recommended).toHaveLength(0);
  });

  it('combinations get their own index; too many indexes are refused', () => {
    const { recommended } = recommendListIndexes({
      combinations: [['status', 'priority']],
      sorts: ['-reportedAt'],
      unfiltered: false,
    });
    expect(recommended.map((r) => r.key)).toEqual([
      { status: 1, priority: 1, reportedAt: -1, _id: -1 },
    ]);
    expect(() =>
      recommendListIndexes({ filters: ['a', 'b', 'c', 'd', 'e'], sorts: ['x', 'y', 'z'] }),
    ).toThrow(/would add 18 indexes \(max 12\)/);
  });
});

describe('declareListIndexes', () => {
  it('declares on the schema, idempotently', () => {
    const schema = new Schema({ status: String, reportedAt: Date });
    const first = declareListIndexes(schema, { filters: ['status'], sorts: ['-reportedAt'] });
    expect(first).toHaveLength(2);
    expect(
      declareListIndexes(schema, { filters: ['status'], sorts: ['-reportedAt'] }),
    ).toHaveLength(0);
    expect(schema.indexes().map(([k]) => k)).toEqual([
      { reportedAt: -1, _id: -1 },
      { status: 1, reportedAt: -1, _id: -1 },
    ]);
  });
});

describe('naming', () => {
  it('names each generated index through the callback', () => {
    const { recommended } = recommendListIndexes({
      filters: ['status'],
      sorts: ['-reportedAt'],
      name: (key) =>
        `list_${Object.keys(key)
          .filter((k) => k !== '_id')
          .join('_')}`,
    });
    expect(recommended.map((r) => r.options.name)).toEqual([
      'list_reportedAt',
      'list_status_reportedAt',
    ]);
  });
});

describe('listIndexSpecFrom', () => {
  it('maps a query parser allowlist and default sort, dropping _id and excluded fields', () => {
    const spec = listIndexSpecFrom({
      allowedFilterFields: ['_id', 'status', 'number', 'reportedAt'],
      allowedSortFields: ['reportedAt', 'priority'],
      defaultSort: '-reportedAt',
      exclude: ['number', 'reportedAt'],
    });
    expect(spec.filters).toEqual(['status']);
    expect(spec.sorts).toEqual([{ reportedAt: -1 }, { priority: 1 }]);
  });
});
