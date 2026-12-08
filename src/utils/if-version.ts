import { UnsupportedOptionError } from '@classytic/repo-core/errors';
import { MUTATING_OPERATIONS } from '../operations.js';

/** Writes that cannot honour `ifVersion`: every write but `update`, which runs the CAS. */
const IF_VERSION_REFUSED_OPS: ReadonlySet<string> = new Set(
  [...MUTATING_OPERATIONS, 'getOrCreate', 'upsert', 'updateSubdocument'].filter(
    (op) => op !== 'update',
  ),
);

/** A write given `ifVersion` it cannot honour throws before the database is touched; ignoring it is a lost update. */
export function refuseIfVersion(operation: string, options: object | undefined): void {
  if ((options as { ifVersion?: unknown } | undefined)?.ifVersion === undefined) return;
  if (!IF_VERSION_REFUSED_OPS.has(operation)) return;
  throw new UnsupportedOptionError({
    option: 'ifVersion',
    operation,
    kit: 'mongokit',
    hint: '`update(id, patch, { ifVersion })` is the versioned write; `claimVersion` is the counter CAS.',
  });
}
