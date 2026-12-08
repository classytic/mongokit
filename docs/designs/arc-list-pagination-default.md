# Decision note: what an arc list endpoint should count by default

**Status:** recommendation for the owner to decide. No defaults have changed.

## The question

An arc list endpoint (`GET /<resource>`) runs offset page 1 unless the request says
`mode=keyset` or sends a cursor (`arc/src/core/QueryResolver.ts`, `keysetMode`). mongokit
answers offset pages with `countStrategy: 'exact'` unless the deployment sets another
strategy. So by default, every list request runs two queries, and one of them counts every
row that matches the filter. Should arc lists default to keyset, or to
`countStrategy: 'capped'`?

## Evidence (B2 lab, 2026-12-07)

These are p50 latencies with indexes in place, one client at a time. MongoDB had 100k rows;
Firestore had 3k rows (the smoke run).

| Operation | MongoDB | Firestore |
|---|---|---|
| offset page 1, exact count | 3.22 ms | 11.05 ms |
| offset page 1, `countStrategy: 'none'` | 2.52 ms | 11.25 ms |
| keyset page 1 | 2.44 ms | 10.76 ms |
| offset deep page | 6.31 ms | 8.05 ms |

With 50 concurrent clients for 10 s:

| Operation | MongoDB | Firestore | Postgres |
|---|---|---|---|
| offset page 1 | 1,004 ops/s | 834 ops/s | 1,402 ops/s |
| keyset page 1 | 1,242 ops/s | 1,133 ops/s | 2,590 ops/s |

Under load, keyset serves 24% more pages per second than offset with an exact count on
MongoDB, and 36% more on Firestore. With one client the gap is under a millisecond,
because the count runs in parallel with the find. The real cost is that the count is the
part that grows with the matching rows. At 100k rows in one tenant it is still cheap. At
10M rows it dominates. `capped` puts a ceiling on it.

## Options

| | Keyset by default | `capped` by default |
|---|---|---|
| Queries per page | 1 | 2, with the count bounded at `countLimit` (10,000) |
| Cost at depth | flat | grows with `skip`, up to `maxOffset` (100,000) |
| Response shape | changes to `{ method: 'keyset', next, hasMore }`, with no `page`, `total` or `pages` | unchanged: `{ method: 'offset', page, total, pages, totalIsEstimate }` |
| Breaks | every client that reads `total`/`pages`, or jumps to page N; every dashboard table with numbered pages | nothing. Above 10,000 rows, `total` reads 10,000 with `totalIsEstimate: true`, and a UI shows "10,000+" |
| Needs | the `{ tenant, filters, sort, _id }` index (offset pages need it too) | the same index |

## Recommendation

**Make `capped` the default, not keyset.** The response shape is the contract every
dashboard table and SDK reads. A keyset default changes it for every resource at once, and
not every screen can use a cursor: an operator jumps to a page, and a report shows
"page 3 of 12". `capped` keeps the envelope, removes the unbounded part of the cost, and
already reports a floor honestly through `totalIsEstimate`. Commerce be-prod already runs
this way (`configurePaginationDefaults({ defaultCountStrategy: 'capped' })` in
`be-prod/src/config/db.connect.ts`).

Keyset should still be the default where it fits:

- feeds, timelines, "load more" and infinite scroll
- sync and export endpoints
- any resource that declares it. A per-resource `defaultMode: 'keyset'` in arc's resource
  config would be an additive change and opt-in per screen.

Where this lands is the owner's call:

1. In mongokit, change the built-in default (`bindPaginationDefaults`, `'exact'` to
   `'capped'`). This is a major change, because a `total` above 10,000 starts to read as a
   floor.
2. In arc, set the strategy for its list path, or document
   `configurePaginationDefaults({ defaultCountStrategy: 'capped' })` as a required boot step
   for production hosts. This is the smaller change and keeps mongokit's library default
   exact.

Option 2 is preferred. A library default that silently turns a total into a floor is the
"general default defeats the specific" shape. A deployment policy set once at boot is
visible.
