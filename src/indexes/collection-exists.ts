/**
 * Ask whether a collection exists before sending a command that fails on a missing one.
 *
 * `listIndexes` on a missing collection, or `createCollection` on an existing one, is a
 * server error. MongoDB shrugs it off; Firestore (MongoDB compatibility) closes the
 * connection, and the next write on it fails with nothing to retry it
 * (`docs/compat/firestore.md`). `listCollections` with a name filter never errors.
 */

export type Cursorish = { toArray(): Promise<Array<{ name?: unknown }>> };

/** A driver `Db`, a mongoose `Connection` (its `db`, or its own `listCollections()`), or a stub. */
export interface CollectionLister {
  db?: { listCollections(filter?: object, options?: object): Cursorish } | undefined;
  listCollections?(
    filter?: object,
    options?: object,
  ): Cursorish | Promise<Array<{ name?: unknown }>>;
}

/**
 * `true` / `false` from `listCollections({ name })`; `undefined` when `source` cannot list
 * (the caller then keeps its previous behaviour). A mongoose connection that is not open
 * yet is waited for by its own `listCollections()`.
 */
export async function collectionExists(
  source: unknown,
  name: string,
): Promise<boolean | undefined> {
  const s = source as CollectionLister | null | undefined;
  if (!s || typeof s !== 'object') return undefined;
  const filter = { name };
  const options = { nameOnly: true };
  let listed: Array<{ name?: unknown }>;
  if (s.db && typeof s.db.listCollections === 'function') {
    listed = await s.db.listCollections(filter, options).toArray();
  } else if (typeof s.listCollections === 'function') {
    const result = s.listCollections(filter, options);
    listed =
      typeof (result as Cursorish).toArray === 'function'
        ? await (result as Cursorish).toArray()
        : await (result as Promise<Array<{ name?: unknown }>>);
  } else {
    return undefined;
  }
  // A mongoose connection's listCollections() takes no filter: match by name here.
  return listed.some((c) => c?.name === name);
}
