/**
 * The paths a default read omits (`select: false`), dotted through nested and subdocument paths.
 * One source for `MongooseAdapter.hiddenFieldPaths()` and the generated CRUD schemas, so the
 * response stripper and the advertised inputs cannot disagree.
 * Tests: `tests/unit/adapter-hidden-field-paths.test.ts`, `tests/unit/schema-hidden-paths.test.ts`.
 */

/** The schema surface walked here; duck-typed so a second mongoose copy still matches. */
interface WalkableSchema {
  eachPath(fn: (path: string, type: unknown) => void): unknown;
}

function isWalkableSchema(value: unknown): value is WalkableSchema {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { eachPath?: unknown }).eachPath === 'function'
  );
}

/** Every `select: false` path under `schema`; a hidden path's children are not listed again. */
export function selectFalsePaths(schema: unknown, prefix = ''): string[] {
  if (!isWalkableSchema(schema)) return [];
  const out: string[] = [];
  schema.eachPath((path, type) => {
    const t = type as { options?: { select?: unknown }; selected?: unknown; schema?: unknown };
    if (t.options?.select === false || t.selected === false) {
      out.push(prefix + path);
      return;
    }
    // Single-nested and array subdocuments carry their own schema.
    out.push(...selectFalsePaths(t.schema, `${prefix}${path}.`));
  });
  return out;
}
