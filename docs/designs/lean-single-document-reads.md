# Design note: lean single-document reads and writes

**Rule:** `getById`, `getByQuery`, `getOne` and `update` return hydrated documents unless a call
passes `lean: true` or the repository is built with `RepositoryOptions.lean: true`; a per-call
`lean` wins. `create` always returns the saved document. Test: `tests/lean-default.test.ts`.

## Defaults by method

| Method | Default | Where |
|---|---|---|
| `getAll`, `findAll`, cursor and stream | lean | `src/pagination/PaginationEngine.ts` (`lean = true`) |
| `findOneAndUpdate` | lean | `src/actions/update.ts:288` (`options.lean ?? true`) |
| `getById`, `getByQuery`, `getOne` | **hydrated** unless `lean: true` (per call or per repository) | `src/actions/read.ts:48` (`if (options.lean) query.lean()`) |
| `update` (by id) | **hydrated** unless `lean: true` (per call or per repository) | `src/actions/update.ts:79,112,249` (`options.lean ?? false`) |
| `create` | **always hydrated**: it returns the saved `new Model(data)`, and a `lean` option is ignored | `src/actions/create.ts:22-38` |

Memory per row in the B2 lab, measured on 150 to 5,000 rows:

| Store | lean | hydrated | lean + `select` (3 fields) |
|---|---|---|---|
| Firestore | ~14 KB | ~24 KB | ~5 KB |
| MongoDB | ~3.7 KB | ~7.2 KB | ~3.4 KB |

So a hydrated document costs about 1.7 to 2 times the lean one, plus the time to build it
(`findAll_tenant_hydrated` took about twice as long as the lean read). On a single-document
read the latency difference is small: `getById` at a p50 of 1.98 ms lean against 1.95 ms
hydrated on MongoDB. The cost is per-object memory and GC under concurrency.

## Why single-document reads stay hydrated

A hydrated document carries the schema's virtuals, getters and `toJSON` transforms, and arc
serializes a single-document response through `.toJSON()` when the object has one
(`arc/src/core/fastifyAdapter.ts`). Those define the wire shape every host sends: a virtual
`id`, computed fields such as a customer's `defaultAddress`, and fields a transform removes or
adds. A plain object skips all of them, and code that calls a document method on the result
(`$isDefault`, `save`) throws. Neither dependency is visible to a grep for `.save()` or
`toObject`, so a lean default cannot be made safe by sweeping consumers.

## When to opt in

`RepositoryOptions.lean: true` suits a repository whose schema has no virtuals, getters or
`toJSON` transforms its callers depend on, and whose callers never call document methods on a
result; per call, `lean: true` suits a read whose result is used as data only. Either one
halves the per-row memory above.
