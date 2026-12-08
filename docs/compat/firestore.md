# Firestore with MongoDB compatibility

mongokit runs against Firestore's MongoDB-compatible API, but the connection string needs
specific options and the connection behaves differently after an error. This page covers
what was verified on Firestore, what fails there, and what has not been tested.

## Connection string

All of these are required:

```
mongodb://<UID>.<LOCATION>.firestore.goog:443/<DATABASE>
  ?loadBalanced=true
  &tls=true
  &retryWrites=false
  &authMechanism=MONGODB-OIDC
  &authMechanismProperties=ENVIRONMENT:gcp,TOKEN_RESOURCE:FIRESTORE
```

| Option | Why |
|---|---|
| `loadBalanced=true` | Firestore is reached through a load balancer. With it, mongokit's topology reader (`resolveTransactionSupport`) reports that transactions are supported. |
| `tls=true` | Required by Firestore. |
| `retryWrites=false` | Firestore rejects retryable writes. The driver enables them by default, so leaving this out makes every write outside a transaction fail. |
| `authMechanism=MONGODB-OIDC` with `ENVIRONMENT:gcp,TOKEN_RESOURCE:FIRESTORE` | Authenticates with the workload's Google service account. |

Also turn off mongoose's automatic DDL on the connection, for the reason in the next section:

```ts
await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
```

## IAM roles

| Work | Role |
|---|---|
| Reads and writes | `roles/datastore.user` |
| Creating indexes (deploy step) | `roles/datastore.owner` or `roles/datastore.indexAdmin` |

Give the serving process `datastore.user` only. Build indexes from a deploy job that has the
index role. `createIndex` works on Firestore, but it is slow.

## Connection poisoning

Firestore closes the connection after **any** server error, and the driver only finds out
on the next command that uses that pooled connection. That command fails with
`connection closed` or `EPIPE`. Because `retryWrites=false`, nothing retries the write, so
one harmless failed command breaks the next unrelated write. The lab saw this after
`NamespaceNotFound` from dropping a collection that did not exist, and after permission
errors from `createIndex` and `collStats`.

Reads still retry: the driver's `retryReads` defaults to true. Inside `withTransaction`, the
driver labels a network error `TransientTransactionError`, and mongokit retries the whole
transaction on a new connection.

The rule that follows is **check, then act**. Never send a command you expect might fail and
plan to ignore the error. mongokit follows it in these places:

| Site | What it does now |
|---|---|
| `softDeletePlugin({ ttlDays })` (`src/plugins/soft-delete.plugin.ts`, `ensureSoftDeleteTtl`) | `listCollections`, then `listIndexes` only if the collection exists, then `createIndex` only if no index on the field exists. It used to call `createIndex` on every construction and ignore codes 85 and 86. |
| `ensureAuditTrailReady` (`src/plugins/audit-trail.plugin.ts`) | Calls `createCollection` only when `listCollections` does not find the collection. It used to call it on every boot and ignore `NamespaceExists`. |
| `ensureBetterAuthIndexes` (`src/better-auth/index.ts`, `listIndexesOf`) | Calls `listIndexes` only on a collection that exists. It used to call it on missing collections and ignore `NamespaceNotFound`. |
| `verifyIndexes` and `indexCheckPlugin` (`src/indexes/verify-indexes.ts`) | Reports a missing collection as `unreadable` without calling `listIndexes`. |

Things outside mongokit's control:

- **Mongoose `autoCreate` and `autoIndex`.** When a model compiles, mongoose calls
  `createCollection` and ignores `NamespaceExists`, then calls `createIndex` for every
  declared index. That includes the TTL indexes mongokit declares for the outbox
  (`src/outbox/index.ts`), lock (`src/lock/index.ts`), idempotency
  (`src/idempotency/index.ts`), audit trail and usage stores. Under `datastore.user`, those
  calls fail with a permission error and poison the pool. Set `autoIndex: false` and
  `autoCreate: false`, then build the indexes in a deploy step. `verifyIndexes(connection)`
  lists what is missing.
- **Duplicate-key races.** The idempotency store, the lock, the daily ledger, the sync
  sequencer and `getOrCreate` catch `E11000` on purpose, as the "someone else won" answer.
  The lab did not test whether a duplicate-key error also closes the connection on
  Firestore. If it does, each lost race poisons one connection. Check this before relying
  on those stores under contention.
- **Hints and collations** are only sent when the caller provides them, either per call or
  through `configureQueryDefaults({ hint })`. mongokit never adds one itself. Firestore may
  reject them, and a rejected command poisons the connection like any other error.

## Transactions and `retryWrites=false`

Transactions work on Firestore. Inside a transaction a write carries the transaction's
number, so `retryWrites=false` does not affect it. The retry loop (`runTransaction`) retries
on `TransientTransactionError` and `UnknownTransactionCommitResult`. Those labels come from
the server or the driver, not from retryable writes.

`withTransaction({ allowFallback: true })` re-runs the callback without a transaction when
the error says transactions are unsupported. `isTransactionUnsupported` also matches the
driver's "does not support retryable writes" message (code 20), which is the error
Firestore returns when `retryWrites=false` is missing. Firestore supports transactions, so
the fallback now runs only when the topology does not report them as supported
(`resolveTransactionSupport(connection) !== 'yes'`). On Firestore the original error is
raised, and its message names the fix. A standalone `mongod` still falls back. Pinned in
`tests/integration/firestore-compat.test.ts`.

## Verified on Firestore

- `insertMany` in batches of up to 4,096 documents
- `find` with `sort` and `limit`, and `countDocuments`
- `aggregate` with `$match` and `$group`, and `explain`
- multi-document transactions, `findOneAndUpdate` and `updateMany`
- `createIndex`, which is slow and needs `datastore.owner`

## Not tested on Firestore

Treat these as unsupported until someone tests them:

- change streams (`repo.watch`, the change-log feed)
- `$text` search (`searchMode: 'text'`). Use `searchMode: 'prefix'` or `'regex'`.
- `$lookup` (`lookupPopulate`, joins)
- `$setWindowFields` (the aggregate IR's `topN`)
- `$percentile` (the aggregate IR's `percentile` measure)
- `$geoNear` and the other geo operators
- TTL expiry: whether Firestore honours `expireAfterSeconds` on the outbox, lock,
  idempotency, audit and soft-delete indexes
- `estimatedDocumentCount` (`countStrategy: 'estimated'`)
- `collStats` (needs a permission the serving role lacks, so it poisons the connection)
