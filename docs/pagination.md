# Pagination: the standard every app follows

Status: standard, 2026-12-12. Applies to every app on mongokit (arc, spine, IMS, the console, dine, Brihot, ERP).
Code: `src/pagination/`, `src/indexes/list-indexes.ts`, `src/indexes/ensure-indexes.ts`. Tests named in each
section.

## The standard in one paragraph

Every paginated sort, cursor and offset alike, is a **total order**: it ends with a unique tiebreaker, `_id` in the
direction of the last sort key (or, for offset pages only, a declared unique index the sort already covers). The
index that serves a list follows **ESR** (equality filters, then the sort keys, then range filters) and **ends with
`_id`**, for example `{ status: 1, reportedAt: -1, _id: -1 }`; lists declare their indexes with
`declareListIndexes(schema, spec)` and hosts build missing declared indexes at boot with
`ensureDeclaredIndexes(connection)`. Cursors are opaque base64url tokens carrying the last row's sort values with
their types, its `_id`, the exact sort and a fingerprint of the collection, filter and collation, optionally HMAC
signed; a cursor replayed under another sort, filter, tenant or collection is a 400. Cursor lists never count
unless the call asks (`hasMore` comes from fetching `limit + 1`). Offset pages stay supported, deterministic, and
capped (`maxOffset`, `maxPage`); cursors are the recommendation for anything deep or infinite. In development, the
plan advisor explains each list shape once and names the index to add when the plan scans or sorts in memory.

## 1. Total order

MongoDB's sort is not stable: "The `$sort` operation is not a 'stable sort' ... If consistent sort order is
desired, include at least one field in your sort that contains unique values. The easiest way to guarantee this is
to include the `_id` field in your sort query" ([cursor.sort, Sort Consistency][m-sort]; same text on
[`$sort`][m-agg-sort]). Missing values tie too: "If the field specified in the sort criteria does not exist in two
documents, then the value on which they are sorted is the same. The two documents may be returned in any order."
The `skip()` page says the same for offset paging, "especially when the collection is actively receiving writes"
([cursor.skip][m-skip]).

Without a tiebreaker, rows that tie on the sort value can appear on two pages and others on none, for offset pages
(the server may order ties differently per query) and for cursors (the predicate cannot say "after this row" among
equals). mongoose-paginate-v2 is the cautionary case: skip/limit plus a count, no default sort, no tiebreaker, and
its issue #88 ("doc repeats if createdAt is the same and sort by createdAt") was closed without a fix
([source][mpv2-src], [#88][mpv2-88]).

Rules (mongokit applies them; apps do not hand-write them):

- `getAll` keyset and offset, `lookupPopulate`, `aggregatePaginate` (warns when the pipeline's last `$sort` is not
  provably total): the sort gets `_id` appended in the LAST key's direction unless it already names `_id`.
- Offset only: no `_id` when a declared unique index (not partial, not sparse, no collation) has every key in the
  sort or pinned by a scalar equality filter (`sortIsTotalByUniqueIndex`). Example: the IMS timeline, unique
  `{ incidentId: 1, seq: 1 }`, listed with `filter { incidentId }`, `sort { seq: 1 }`: the unique key is the
  tiebreaker, and `_id` would only stop the unique index serving the sort. `$in` pins nothing.
- Keyset always carries `_id` (the cursor needs one unique key it can compare).

This replaces the unreleased "tiebreaker only when an index makes it free" change of the lab S1 root-cause audit
(2026-12-12). That change was fast and wrong: with an index stopping at the sort field, ties came back in index
order, which is stable only while the plan does not change and is not stable at all for a cursor predicate.

Tests: `tests/integration/pagination-total-order.test.ts` (property test, below), `offset-tiebreak-index.test.ts`.

## 2. Indexes

The tiebreaker is free only when an index serves it. MongoDB's rules ([sort with indexes][m-sort-idx],
[ESR][m-esr]):

- An index serves a sort when the sort keys are the index keys (or a prefix) **in the same order**, and **every
  direction matches the index or every direction is inverted**. `{ a: 1, b: -1 }` serves `{ a: -1, b: 1 }`, never
  `{ a: -1, b: -1 }`.
- Sort keys that are not a prefix are served only when "the query must include **equality** conditions on all the
  prefix keys that precede the sort keys".
- ESR: "all equality keys must precede any sort or range fields" and "to avoid in-memory sorts, put sort fields
  before range in the index".
- A sort no index serves is an in-memory (blocking) sort; since MongoDB 6.0 it spills past 100 MB
  (`allowDiskUseByDefault` true) instead of failing ([sort with indexes][m-sort-idx], [parameters][m-params]),
  which hides the cost rather than removing it.
- String keys: "To use an index for string comparisons, an operation must also specify the same collation"
  ([collation][m-collation]). A list queried with a collation needs its index declared with that collation.

So the index of a paginated list is **equality filters, then the sort keys, then `_id`** (range filters trail, or are
left to the filter stage). `{ status: 1, reportedAt: -1 }` cannot serve `{ reportedAt: -1, _id: -1 }`: the IMS lab
S1 audit measured 128 documents examined for 21 returned on that exact shape, and the benchmark below measures
5,000 for 21.

### Declaring them: `declareListIndexes`

```ts
import { declareListIndexes } from '@classytic/mongokit';

declareListIndexes(schema, {
  scope: ['organizationId'],          // equality on EVERY query (tenant, soft-delete flag): leads every index
  filters: ['status', 'stationId'],   // equality filters clients send one at a time: an index each, per sort
  combinations: [['status', 'priority']], // filters sent together
  sorts: ['-reportedAt'],             // the default sort first; one direction serves its inverse too
  // unfiltered: true (default), options: { collation }, maxIndexes: 12 (refuses more)
});
// declares { organizationId: 1, reportedAt: -1, _id: -1 }
//          { organizationId: 1, status: 1, reportedAt: -1, _id: -1 }
//          { organizationId: 1, stationId: 1, reportedAt: -1, _id: -1 }
//          { organizationId: 1, status: 1, priority: 1, reportedAt: -1, _id: -1 }
```

- Pure and idempotent: a shape an index already declared serves is skipped (a sparse or partial index never serves;
  a collation must match). `recommendListIndexes(spec, schema.indexes())` returns the same plan without declaring
  (for audits and CI).
- `listIndexSpecFrom({ allowedFilterFields, allowedSortFields, defaultSort, scope, exclude })` derives a spec from a
  query parser's allowlists (arc resources). Allowlists are usually wider than what clients send; it refuses past
  `maxIndexes` rather than declaring dozens. Every index costs every write and MongoDB allows 64 per collection: name
  the filters clients really send.
- Range filters (`reportedAt[gte]`), unique lookups (`_id`, `number`) and text search do not belong in `filters`.
- `$in` on a leading equality key (`status=a,b`) is served by the same index, as a merge of one scan per value.

### Building them: `ensureDeclaredIndexes`

```ts
import { ensureDeclaredIndexes } from '@classytic/mongokit';
const report = await ensureDeclaredIndexes(mongoose.connection, { includeModel });
// { built, failed, incompatible, verified }
```

The one standard boot step for hosts that run with `autoIndex: false` (production). It builds every declared index
the database lacks, including indexes declared by packages (outbox, Better Auth overlay, locks) and the indexes of
collections that do not exist yet (a unique index built after the first writes can already have admitted
duplicates). One `createIndex` per missing index (non-blocking builds since MongoDB 4.2; concurrent boots are a
no-op). It never drops and never rebuilds: a same-key index with different options is reported in `incompatible`
(a rebuild is a migration). Lab S1 found 15 declared indexes never built in production, one of them alone 70% of all
documents examined. Read-only check: `verifyIndexes` (unchanged). Test: `ensure-declared-indexes.test.ts`.

Superseded indexes are not dropped by anything. After moving `{ status: 1, reportedAt: -1 }` to
`{ status: 1, reportedAt: -1, _id: -1 }`, drop the old one in a deploy step once the new one is built (it is a
prefix of the new one: redundant, and every write maintains it).

## 3. Cursor format

A cursor is opaque to clients (the Relay spec: cursors "should be considered opaque by the client"
[relay][relay]; Stripe, Shopify, Slack and GitHub all hand out tokens to pass back unmodified, below). The token is
`base64url(JSON payload)` (URL-safe: a `+` in standard base64 reads as a space in a query string), plus `.signature`
when signing is on.

| Field | Meaning |
|---|---|
| `v`, `t` | primary sort value and its type |
| `vals`, `types` | every sort key's value and type (compound sorts) |
| `id`, `idType` | the last row's `_id` and its type |
| `sort` | the exact sort the cursor was minted under, `_id` included; a different sort is a 400 |
| `fp` | scope fingerprint: SHA-256 (16 hex) of collection, canonical post-policy filter (tenant included) and collation; another filter, tenant, collection or collation is a 400 (`CURSOR_SCOPE_MISMATCH`) |
| `ver` | `cursorVersion`; `minCursorVersion` refuses older cursors after a format change |

- Types preserved: `date`, `objectid`, `decimal`, `number` (including `NaN` and `Infinity`, kept as text since JSON
  has neither), `string`, `boolean`, `null` (null and missing are one sort position, so one type). A sort value of
  any other kind (an array: the sort uses its smallest or largest element while `$gt` matches any element; a
  subdocument; Binary) is refused with 400 `mongokit.pagination.cursor_unsupported_sort_value` naming the field,
  instead of minting a cursor that skips rows.
- Integrity: `cursorSecret` (one key or a rotation list, at least 16 characters) adds an HMAC; an edited cursor is
  a 400. Without a secret the payload is readable and editable, which only moves the caller's own position inside
  their own filter (the fingerprint and the policy filter still apply). Signing is cheap (one HMAC per token) and
  recommended for public APIs. It is integrity, not confidentiality.
- The filter fingerprint uses filter VALUES, stricter than a filter shape: a filter that embeds "now" changes on
  every request and invalidates its cursors. Compute such bounds once per walk (or round them).

Comparable designs: Stripe pages with `starting_after` / `ending_before` an object id, `has_more`, `limit` 1 to 100
([stripe][stripe]), its search with an opaque `next_page` and a `total_count` "only accurate up to 10,000"
([stripe search][stripe-search]); Shopify GraphQL connections with `pageInfo` and at most 250 per page, REST with an
opaque `page_info` that "can't include any other parameters except for `limit` and `fields`" ([shopify gql][shopify],
[shopify rest][shopify-rest]), which is the same rule as mongokit's fingerprint; Slack's `next_cursor` (empty means
done; "Cursors expire", 100 to 200 recommended) ([slack][slack]); GitHub REST `link` headers and `per_page` up to 100,
GraphQL `first`/`last` 1 to 100 ([github rest][gh-rest], [github gql][gh-gql]); Prisma's cursor "has to be a
unique, sequential column" ([prisma v6][prisma]).

## 4. Predicates

"After the cursor row" is a tuple comparison, expanded per position because directions may differ (row-value
syntax only works when every direction is the same, [Winand, ASC/DESC][winand-dir]; GitLab's keyset library uses
the same OR expansion with explicit null branches [gitlab][gitlab]):

```
sort { a: 1, b: -1, _id: -1 }, cursor (a0, b0, id0):
  a > a0
  OR (a = a0 AND b < b0)
  OR (a = a0 AND b = b0 AND _id < id0)
```

Null and missing: MongoDB "treats a non-existent field as if it were null" and sorts it lowest ([BSON order][m-bson]),
and range operators bracket by type (`{ a: { $gt: 0 } }` means "a is a number and greater than 0",
[type bracketing][m-bracket]), so `$gt` / `$lt` never cross the null boundary. Each position therefore takes one of
four forms (`afterValue` in `src/pagination/utils/filter.ts`):

| Direction | Cursor value | "Strictly after" |
|---|---|---|
| ascending | typed `v` | `{ $gt: v }` (nulls already passed) |
| ascending | null | `{ $ne: null }` (every typed value) |
| descending | typed `v` | `{ $lt: v }` OR `null` (nulls sort last) |
| descending | null | nothing |

Equality on a null prefix is `{ field: null }`, which matches null and missing, the exact sort position. Mixmax's
mongo-cursor-pagination got this wrong (open issue #377, 2026-11-14: "skips or repeats documents when paginatedField
mixes null and missing values" [mixmax #377][mixmax-377]).

**A server defect, and the cure.** The planner answers the `$or` with one index scan per branch merged by
`SORT_MERGE`. Each scan orders null and missing as equal; the merge compares documents and puts **missing before
null**. When the cursor holds null at a sort key followed by another, several branches share the null prefix and the
merge interleaves them wrongly: pages repeat and skip rows. Reported upstream as
[SERVER-141586](https://jira.mongodb.org/browse/SERVER-141586) (2026-12-13; reproduced on 7.0.50, 8.0.40 and 9.0.8).
Reproduced on MongoDB 9.0.4 with 8 rows
(`tests/integration/keyset-null-merge.test.ts` pins the server behaviour; an in-memory sort of the same query is
correct). mongokit therefore splits such a continuation into ordered segments (`buildKeysetSegments`): first the rest
of the cursor's null group with the null prefix pinned by equality and dropped from the sort (the merge never compares
it; the equality prefix keeps the index serving the sort), then the rows after the group. One extra query, only on
pages that start inside a null group of a non-last sort key.

The same merge applies to a plain query whose equality filter uses `$in` on a key before the sort (one scan per
value): there mongokit cannot help. **Keep a sort field consistently null or consistently missing** (Mongoose
`default: null`, or a backfill), which also keeps the cursor predicate on its single-query path.

Backward pages (`before`) run the same machinery on the inverted sort and reverse the rows.

Limits: one BSON type per sort field besides null (mixed numbers and strings are bracketed apart, as Mixmax's README
also requires [mixmax][mixmax]); no arrays; `$near` lists have no keyset (the server's distance order).

## 5. Counts

- Cursor lists: **no count by default.** `hasMore` comes from fetching `limit + 1`. The repository's
  `defaultCountStrategy` does not apply to them. A call that needs a total asks: `countStrategy: 'exact' | 'capped'
  | 'estimated' | 'cached'`, counted over the filter without the cursor position, returned as `total`,
  `totalIsEstimate`, `countedAt`. Test: `keyset-count-and-values.test.ts`.
- Offset lists: the strategy as configured (`exact` library default; arc lists send `capped`). `capped` and
  `estimated` with no filter answer from collection metadata (`estimatedDocumentCount`, which "does not take a query
  filter and instead uses metadata" [estimatedDocumentCount][m-edc]), never `countDocuments({})`, which runs an
  aggregation over every document ([countDocuments][m-cd]).
- A capped total equal to the cap is a lower bound (`totalIsEstimate: true`), the same idea as Stripe's
  10,000-accurate `total_count`.

## 6. Offset pages

Still supported (random page access, admin tables), deterministic through the tiebreaker, and bounded:
`skip(n)` "requires the server to scan from the beginning of the input results set ... As the offset increases,
`skip()` will become slower" ([cursor.skip][m-skip]; Winand: "the database must count all rows from the beginning
until it reaches the requested page", and pages drift when rows are inserted [no-offset][winand-nooffset]).

| Guard | Default | Recommended |
|---|---|---|
| `maxOffset` (skip ceiling, 400 `mongokit.pagination.offset_too_deep`) | 100,000 | 10,000 or less |
| `maxPage` | 10,000 | 200 to 500 (IMS: 200) |
| `maxLimit` | 100 | 100 (Stripe, GitHub: 100; Shopify: 250) |

Set them per deployment with `configurePaginationDefaults`. Use cursors for infinite lists, exports, sync and
anything a user can page deep into.

## 7. The advisor

Three layers, cheapest first:

1. **Static (every environment except `NODE_ENV=test`, once per shape):** when no schema-declared index serves a
   list's equality filters plus its full sort (`_id` included), offset and keyset pages log the index to declare.
   It cannot see indexes created outside the schema, an index declared but never built, or the planner's choice.
2. **Plan advisor (dev by default):** each list shape (model, mode, filter shape without values, sort, first page or
   continuation) is explained once per process after the page returned; a winning plan with `COLLSCAN` or an
   in-memory `SORT` logs the exact ESR + `_id` index and reports a `PlanAdvice` (`onAdvice`). On by default under
   `NODE_ENV=development`; opt-in elsewhere (`configurePaginationDefaults({ planAdvisor: true })`,
   `MONGOKIT_PLAN_ADVISOR=1`, `=0` turns it off) because in test suites the extra `explain` would be counted by
   command budgets (`countCommands`, arc `assertRouteBudget`). Never inside a transaction. Test:
   `plan-advisor.test.ts`.
3. **Guardrail in CI:** `watchQueryPlans` (`@classytic/mongokit/testkit`) watches every command a suite sends and
   fails on `COLLSCAN`, `SORT` or a docs-examined ratio above 10 (IMS: `tests/integration/perf.hot-paths.test.ts`).

## 8. Benchmark

`tests/integration/pagination-esr-benchmark.test.ts`, MongoDB 9.0.4 (mongodb-memory-server), 20,000 rows, 200 rows
per timestamp (heavy ties), 20 per page; what the repository sends, explained (`executionStats`), on the old index
shape and on the indexes `declareListIndexes` declares:

| Scenario | Index | Docs examined | Keys examined | Returned | In-memory SORT | ms |
|---|---|---|---|---|---|---|
| offset page 1, `status=` | `{status, reportedAt}` | 5,000 | 5,000 | 21 | yes | 6.7 |
| | `{status, reportedAt, _id}` | 21 | 21 | 21 | no | 1.0 |
| offset page 10, `status=` | `{status, reportedAt}` | 5,000 | 5,000 | 21 | yes | 6.8 |
| | `{status, reportedAt, _id}` | 21 | 201 | 21 | no | 1.1 |
| offset page 1, no filter | `{reportedAt}` | 20,000 | 0 | 21 | yes | 14.9 |
| | `{reportedAt, _id}` | 21 | 21 | 21 | no | 0.9 |
| keyset first page, `status=` | `{status, reportedAt}` | 5,000 | 5,000 | 21 | yes | 6.3 |
| | `{status, reportedAt, _id}` | 21 | 21 | 21 | no | 1.0 |
| keyset at row 4,000, `status=` | `{status, reportedAt}` | 1,049 | 1,000 | 21 | yes | 13.6 |
| | `{status, reportedAt, _id}` | 22 | 22 | 21 | no | 2.2 |
| keyset at row 4,000, `priority=` | `{priority, reportedAt}` | 1,339 | 1,152 | 21 | yes | 16.0 |
| | `{priority, reportedAt, _id}` | 22 | 22 | 21 | no | 2.3 |

The ESR + `_id` index examines what it returns (the `+1` row answers `hasMore`; a continuation's merge reads one
look-ahead row per branch; offset page 10 walks 200 index keys for the skip but fetches 21 documents). The old shape
sorts every matching row in memory on every page.

## 9. Property tests

`tests/integration/pagination-total-order.test.ts`: seeded random datasets (3 to 5 values per key plus null and
missing, so ties everywhere), 7 sorts (single key both directions, mixed directions, three keys, an explicit `_id`
direction against the others), with and without an equality filter, on a model with the declared list indexes and on
one with none, random page sizes 1 to 9. Asserted against one full sorted read (whose order is first checked against
a JS model of MongoDB's comparison): forward keyset walks, backward walks (`before`) and offset pages each return
every row exactly once in order; with three rows inserted between every page, a walk never repeats a row, never
steps backwards, and still reaches every row present at the start. Plus a page-size-1 walk across the null / missing
boundary in both directions. `PAGINATION_PROPERTY_RUNS` raises the seed count (default 4). The first version of this
test found the `SORT_MERGE` defect above.

## 10. API changes and migration

| Change | Breaking? | Action |
|---|---|---|
| Offset pages always send the `_id` tiebreaker (except a sort a declared unique index already makes total) | Not against the published 3.50.x (it always did); reverts the unreleased "only when free" change | Declare ESR + `_id` indexes for list shapes (`declareListIndexes`); drop superseded ones |
| Keyset continuation may run 2+ queries when the cursor holds null before another sort key | No (results were wrong before; now correct) | None |
| Keyset sort value of an unsupported kind (array, subdocument, Binary) | **Yes**: a 400 `mongokit.pagination.cursor_unsupported_sort_value` where a cursor that skipped rows used to be minted | Sort on a scalar field, or page with offset |
| `countStrategy` on a keyset call is honoured (was ignored) | Behaviour: a call that passed it now gets `total` and one more command | Drop it where unwanted |
| New: `declareListIndexes`, `recommendListIndexes`, `listIndexSpecFrom`, `ensureDeclaredIndexes` (root and `./indexes`), plan advisor (`planAdvisor`, `MONGOKIT_PLAN_ADVISOR`, `PlanAdvice`, `resetPlanAdvisor`), `PAGINATION_ERROR_CODES.CURSOR_UNSUPPORTED_SORT_VALUE`, `KeysetCountExtras` | No | Adopt |
| Cursor format | No change: cursors already issued keep working | None |

Upgrade steps for an app:

1. Bump mongokit. In development, watch the plan advisor's lines (or enable it in one integration test with
   `configurePaginationDefaults({ planAdvisor: { enabled: true, onAdvice } })`).
2. For each list resource: `declareListIndexes(schema, { scope, filters, sorts })` with the filters clients send and
   the sorts it offers, default first. Remove the `schema.index` lines it supersedes (`{ f: 1, sort: -1 }` without
   `_id`).
3. Production with `autoIndex: false`: call `ensureDeclaredIndexes(connection)` after the models are registered
   (replaces hand-written boot builders such as IMS's `buildMissingIndexes`).
4. A deploy step drops the superseded indexes once the new ones exist.
5. CI: `watchQueryPlans(...).assertClean()` over the hot list queries.

Audit script (no codemod is needed: the change is declarations, and the right filter set is a product decision):

```ts
import { recommendListIndexes, listIndexSpecFrom } from '@classytic/mongokit';
for (const r of resources) {
  const spec = listIndexSpecFrom({ ...r.queryParser, defaultSort: r.defaultSort, exclude: ['_id'], maxIndexes: 64 });
  const { recommended } = recommendListIndexes(spec, r.model.schema.indexes());
  console.log(r.name, recommended.map((x) => x.key));
}
```

## 11. arc

arc's list endpoints already expose both modes (`src/core/QueryResolver.ts`): `?page=` (offset, `countStrategy`
default `capped`), `?after=` / `?before=` / `?mode=keyset` (keyset, no count sent). Nothing in arc must change for
correctness: the tiebreaker, predicates, cursor checks and segments are all in mongokit. Recommended arc changes,
**documented, not made** (another agent is editing arc's events and session code; this work made no arc change):

- `defineResource`: an optional `indexes: 'declare' | 'warn' | false` that runs `listIndexSpecFrom` over the
  resource's `queryParser` allowlists and `defaultSort` (with the tenant field as `scope`) and either declares or
  only reports, so resources stop hand-writing list indexes.
- Pass `countStrategy` through on keyset calls only when the client asks (`?count=true`), never by default.
- `createApp` boot: call `ensureDeclaredIndexes` when the app runs with `autoIndex: false`.

## Sources

[m-sort]: https://www.mongodb.com/docs/manual/reference/method/cursor.sort/
[m-agg-sort]: https://www.mongodb.com/docs/manual/reference/operator/aggregation/sort/
[m-skip]: https://www.mongodb.com/docs/manual/reference/method/cursor.skip/
[m-esr]: https://www.mongodb.com/docs/manual/tutorial/equality-sort-range-guideline/
[m-sort-idx]: https://www.mongodb.com/docs/manual/tutorial/sort-results-with-indexes/
[m-params]: https://www.mongodb.com/docs/manual/reference/parameters/
[m-collation]: https://www.mongodb.com/docs/manual/reference/collation/
[m-bson]: https://www.mongodb.com/docs/manual/reference/bson-type-comparison-order/
[m-bracket]: https://www.mongodb.com/docs/manual/reference/mql/query-predicates/type-bracketing/
[m-cd]: https://www.mongodb.com/docs/manual/reference/method/db.collection.countDocuments/
[m-edc]: https://www.mongodb.com/docs/manual/reference/method/db.collection.estimatedDocumentCount/
[winand-nooffset]: https://use-the-index-luke.com/no-offset
[winand-seek]: https://use-the-index-luke.com/sql/partial-results/fetch-next-page
[winand-dir]: https://use-the-index-luke.com/sql/sorting-grouping/order-by-asc-desc-nulls-last
[gitlab]: https://docs.gitlab.com/development/database/keyset_pagination/
[relay]: https://relay.dev/graphql/connections.htm
[prisma]: https://www.prisma.io/docs/orm/v6/prisma-client/queries/pagination
[stripe]: https://docs.stripe.com/api/pagination
[stripe-search]: https://docs.stripe.com/api/pagination/search
[shopify]: https://shopify.dev/docs/api/usage/pagination-graphql
[shopify-rest]: https://shopify.dev/docs/api/usage/pagination-rest
[slack]: https://docs.slack.dev/apis/web-api/pagination
[gh-rest]: https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api
[gh-gql]: https://docs.github.com/en/graphql/guides/using-pagination-in-the-graphql-api
[mpv2-src]: https://raw.githubusercontent.com/aravindnc/mongoose-paginate-v2/master/src/index.js
[mpv2-88]: https://github.com/aravindnc/mongoose-paginate-v2/issues/88
[mixmax]: https://github.com/mixmaxhq/mongo-cursor-pagination
[mixmax-377]: https://github.com/mixmaxhq/mongo-cursor-pagination/issues/377

All pages above were fetched on 2026-12-12. Not found in MongoDB's docs: how `$gt` / `$gte` behave with a `null`
operand (only Jira tickets, SERVER-44376 and SERVER-67853), which is why the predicates never use a null operand
with a range operator. The `SORT_MERGE` missing-before-null ordering was observed here, not found documented.
