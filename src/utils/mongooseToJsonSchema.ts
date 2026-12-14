/**
 * Mongoose → JSON Schema converter.
 *
 * The **mongoose-specific** half of mongokit's CRUD-schema pipeline. Walks
 * `Model.schema.paths` (accurate type info, including subdocuments, arrays,
 * Maps, enums, length/min/max validators) and emits the four portable
 * `CrudSchemas` fragments defined at `@classytic/repo-core/schema`.
 *
 * Policy — `fieldRules` (immutable / systemManaged / optional) and the
 * `create.omitFields` / `update.omitFields` lists — lives in repo-core and
 * is shared across every kit. Every other kit (sqlitekit's
 * `drizzleToJsonSchema`, prismakit's `prismaToJsonSchema`, ...) reuses the
 * same helpers so a switch of storage backend is a one-line import swap.
 *
 * @example
 * buildCrudSchemasFromModel(Model, {
 *   strictAdditionalProperties: true,
 *   fieldRules: {
 *     organizationId: { immutable: true },
 *     status: { systemManaged: true },
 *   },
 *   create: { omitFields: ['verifiedAt'] },
 *   update: {
 *     omitFields: ['customerId'],
 *     requireAtLeastOne: true,
 *   },
 * });
 */

import {
  applyFieldRules,
  type CrudSchemas,
  collectFieldsToOmit,
  type JsonSchema,
  type SchemaBuilderOptions,
  type SchemaGenerator,
} from '@classytic/repo-core/schema';
import mongoose, { type Schema } from 'mongoose';
import { selectFalsePaths } from './hidden-paths.js';
import { isObjectIdInstance } from './id-resolution.js';

function isMongooseSchema(value: unknown): value is Schema {
  return value instanceof mongoose.Schema;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Object.prototype.toString.call(value) === '[object Object]';
}

function isObjectIdType(t: unknown): boolean {
  return t === mongoose.Schema.Types.ObjectId || t === mongoose.Types.ObjectId;
}

/**
 * Return shape for the schema builders. Structurally a `CrudSchemas` plus
 * an `[key: string]: unknown` index signature so the function reference
 * plugs directly into HTTP-framework adapter callbacks typed as
 * `OpenApiSchemas | Record<string, unknown>` (e.g. arc's
 * `MongooseAdapterOptions.schemaGenerator`).
 *
 * `CrudSchemas` itself is intentionally a closed 4-field shape in
 * `@classytic/repo-core/schema` — widening at the kit boundary keeps that
 * contract intact while removing the `as unknown as Record<string, unknown>`
 * cast every arc + mongokit host previously needed at the wiring site.
 *
 * The intersection has zero runtime cost: every `CrudSchemas` value
 * already satisfies `Record<string, unknown>` structurally; TypeScript
 * just refuses the assignment without an explicit declaration.
 */
export type CrudSchemasFramework = CrudSchemas & Record<string, unknown>;

/**
 * Build CRUD schemas from Mongoose schema
 */
export function buildCrudSchemasFromMongooseSchema(
  mongooseSchema: Schema,
  options: SchemaBuilderOptions = {},
): CrudSchemasFramework {
  // A `select: false` path is never an input and never in a response (arc strips it).
  const hidden = selectFalsePaths(mongooseSchema);
  // Use schema.paths for accurate type information
  const jsonCreate = omitSchemaPaths(buildJsonSchemaFromPaths(mongooseSchema, options), hidden);
  const jsonUpdate = buildJsonSchemaForUpdate(jsonCreate, options);
  const jsonResponse = omitSchemaPaths(buildJsonSchemaForResponse(mongooseSchema, options), hidden);
  // The :id param follows the model's `_id` type: the 24-hex pattern only for an ObjectId `_id`.
  const idPath = mongooseSchema.path('_id') as { instance?: string } | undefined;
  const idParam: JsonSchema =
    idPath === undefined || isObjectIdInstance(idPath.instance ?? '')
      ? { type: 'string', pattern: '^[0-9a-fA-F]{24}$' }
      : { type: 'string', minLength: 1 };
  const jsonParams: JsonSchema = { type: 'object', properties: { id: idParam }, required: ['id'] };

  // For query, still use the old tree-based approach as it's simpler for filters
  const tree = (mongooseSchema as Schema & { obj?: Record<string, unknown> })?.obj || {};
  const jsonQuery = omitSchemaPaths(buildJsonSchemaForQuery(tree, options), hidden);

  return {
    createBody: jsonCreate,
    updateBody: jsonUpdate,
    params: jsonParams,
    listQuery: jsonQuery,
    response: jsonResponse,
  };
}

/**
 * Build CRUD schemas from Mongoose model.
 *
 * Satisfies the canonical `SchemaGenerator<Model<unknown>>` contract from
 * `@classytic/repo-core/schema`, so arc's `MongooseAdapter.schemaGenerator`
 * field accepts this function directly with no glue. Future Mongo-shaped
 * kits implementing the same contract are interchangeable at the adapter
 * boundary.
 *
 * GENERIC over the document type, not fixed to `Model<unknown>`. Only
 * `.schema` is read, so the document type is irrelevant here — but Mongoose's
 * `Model<T>` is INVARIANT through `schema.static`, so a hard `Model<unknown>`
 * parameter rejects every concretely-typed model a host actually has. That is
 * not theoretical: it made `arc init`'s generated `example.schemas.ts` fail
 * `tsc` on a brand-new project. Instantiating `TDoc = unknown` still satisfies
 * `SchemaGenerator<Model<unknown>>`, so the contract claim above is unchanged.
 */
export function buildCrudSchemasFromModel<TDoc = unknown>(
  mongooseModel: mongoose.Model<TDoc>,
  options: SchemaBuilderOptions = {},
): CrudSchemasFramework {
  if (!mongooseModel?.schema) {
    throw new Error('Invalid mongoose model');
  }
  return buildCrudSchemasFromMongooseSchema(mongooseModel.schema, options);
}

// Compile-time conformance check — surfaces drift the moment mongokit's
// signature diverges from repo-core's `SchemaGenerator<TModel>` contract.
// Lives here so a renamed parameter / dropped argument fails the kit's
// own typecheck before any consumer (arc, downstream service) sees the
// break. Same pattern as mongokit's existing `tests/unit/standard-repo-
// assignment.test-d.ts` for `RepositoryLike`.
const _conformance: SchemaGenerator<mongoose.Model<unknown>> = buildCrudSchemasFromModel;
void _conformance;

// ==== JSON Schema helpers ====

/** Remove each dotted path from an object schema, through `properties` and array `items`. */
function omitSchemaPaths(schema: JsonSchema, paths: readonly string[]): JsonSchema {
  for (const path of paths) omitSchemaPath(schema, path.split('.'));
  return schema;
}

function omitSchemaPath(node: unknown, segments: readonly string[]): void {
  if (node === null || typeof node !== 'object') return;
  const obj = node as { properties?: Record<string, unknown>; required?: unknown; items?: unknown };
  if (obj.items) omitSchemaPath(obj.items, segments);
  const [head, ...rest] = segments;
  if (head === undefined || !obj.properties || !Object.hasOwn(obj.properties, head)) return;
  if (rest.length > 0) {
    omitSchemaPath(obj.properties[head], rest);
    return;
  }
  delete obj.properties[head];
  if (Array.isArray(obj.required)) obj.required = obj.required.filter((k) => k !== head);
}

/**
 * Build JSON schema from Mongoose schema.paths (accurate type information)
 */
function buildJsonSchemaFromPaths(
  mongooseSchema: Schema,
  options: SchemaBuilderOptions,
): JsonSchema {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  const paths = mongooseSchema.paths;
  const softRequiredSet = new Set(options?.softRequiredFields ?? []);

  const isSoftRequired = (name: string, schemaType: any): boolean => {
    if (softRequiredSet.has(name)) return true;
    return schemaType?.options?.softRequired === true;
  };

  // Cross-kit contract: a field with a default value is NOT required in the
  // HTTP create body — the DB (mongoose pre-save / SQLite default clause)
  // will fill it in if the client omits it. Matches sqlitekit's rule
  // (`notNull && !hasDefault` → required).
  //
  // Only user-declared defaults count. Mongoose assigns implicit `[]` to
  // every array path, and `schemaType.defaultValue` reflects that — reading
  // it would demote every required array to optional, which is never what
  // the caller meant. `schemaType.options.default` is only set when the
  // schema file actually writes `default: ...`, so it tracks intent.
  const hasDefault = (schemaType: any): boolean => {
    return schemaType?.options?.default !== undefined;
  };

  // Group paths by their root field to handle nested objects
  const rootFields = new Map<string, { path: string; schemaType: any }[]>();

  for (const [path, schemaType] of Object.entries(paths)) {
    // Always skip __v (Mongoose version key — internal, never user-supplied).
    // Skip _id ONLY when it's the default auto-generated ObjectId. For
    // explicitly declared _id types (String, Number, UUID), include it in the
    // schema as an optional field so users can supply their own id in the
    // create body (e.g. UUIDs, sequential IDs, slugs).
    // Skip Map value-template paths (`something.$*`) — Mongoose exposes them
    // as siblings of the Map path itself; they're internal and would otherwise
    // cause the Map to be rendered as a nested object with synthetic keys.
    if (path === '__v') continue;
    if (path.includes('$*')) continue;
    if (path === '_id') {
      const instance = (schemaType as { instance?: string }).instance;
      if (!instance || isObjectIdInstance(instance)) {
        continue; // auto-generated ObjectId — skip as before
      }
      // Explicit non-ObjectId _id: fall through to include in the schema
    }

    const parts = path.split('.');
    const rootField = parts[0];

    if (!rootFields.has(rootField)) {
      rootFields.set(rootField, []);
    }
    rootFields.get(rootField)?.push({ path, schemaType });
  }

  // Convert each root field to JSON schema
  for (const [rootField, fieldPaths] of rootFields.entries()) {
    if (fieldPaths.length === 1 && fieldPaths[0].path === rootField) {
      // Simple field (not nested)
      const schemaType = fieldPaths[0].schemaType;
      properties[rootField] = schemaTypeToJsonSchema(schemaType, options);
      if (
        schemaType.isRequired &&
        !isSoftRequired(rootField, schemaType) &&
        !hasDefault(schemaType)
      ) {
        required.push(rootField);
      }
    } else {
      // Nested object - reconstruct the structure
      const nestedSchema = buildNestedJsonSchema(fieldPaths, rootField, options);
      properties[rootField] = nestedSchema.schema;
      if (nestedSchema.required) {
        required.push(rootField);
      }
    }
  }

  const schema: JsonSchema = { type: 'object', properties };
  if (required.length) schema.required = required;

  // Apply field rules (omit system-managed, apply optional overrides)
  const fieldsToOmit = collectFieldsToOmit(options, 'create');
  applyFieldRules(schema, fieldsToOmit, options);

  // Apply create-specific overrides (requiredOverrides / optionalOverrides)
  const reqOv = options?.create?.requiredOverrides || {};
  const optOv = options?.create?.optionalOverrides || {};
  schema.required = schema.required || [];

  for (const [k, v] of Object.entries(reqOv)) {
    if (v && !schema.required.includes(k)) schema.required.push(k);
  }

  for (const [k, v] of Object.entries(optOv)) {
    if (v && schema.required) schema.required = schema.required.filter((x) => x !== k);
  }

  // schemaOverrides
  const schemaOverrides = options?.create?.schemaOverrides || {};
  for (const [k, override] of Object.entries(schemaOverrides)) {
    if (schema.properties?.[k]) {
      (schema.properties as Record<string, unknown>)[k] = override;
    }
  }

  // Apply strictAdditionalProperties option
  if (options?.strictAdditionalProperties === true) {
    schema.additionalProperties = false;
  }

  return schema;
}

/**
 * Build nested JSON schema from dot-notation paths
 */
function buildNestedJsonSchema(
  fieldPaths: { path: string; schemaType: any }[],
  rootField: string,
  options: SchemaBuilderOptions = {},
): { schema: JsonSchema; required: boolean } {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  let hasRequiredFields = false;

  for (const { path, schemaType } of fieldPaths) {
    const relativePath = path.substring(rootField.length + 1); // Remove 'rootField.'
    const parts = relativePath.split('.');

    if (parts.length === 1) {
      // Direct child
      properties[parts[0]] = schemaTypeToJsonSchema(schemaType, options);
      if (schemaType.isRequired) {
        required.push(parts[0]);
        hasRequiredFields = true;
      }
    } else {
      // Deeper nesting - for now, simplify by creating nested objects
      // This is a simplified approach; full nesting would require recursive structure
      const fieldName = parts[0];
      if (!properties[fieldName]) {
        properties[fieldName] = { type: 'object', properties: {} };
      }
      // For deeper paths, we'd need more complex logic
      // For now, treat as nested object with additionalProperties
      const nestedObj = properties[fieldName] as any;
      if (!nestedObj.properties) nestedObj.properties = {};

      const deepPath = parts.slice(1).join('.');
      nestedObj.properties[deepPath] = schemaTypeToJsonSchema(schemaType, options);
    }
  }

  const schema: JsonSchema = { type: 'object', properties };
  if (required.length) schema.required = required;

  return { schema, required: hasRequiredFields };
}

/**
 * Introspect the element type of a Mongoose array SchemaType and produce a
 * JSON Schema `items` clause that matches what clients will actually POST.
 *
 * Falls through four tiers so we cover every Mongoose array shape:
 *
 *   1. DocumentArray / explicit subschema — `schemaType.schema.paths` exists.
 *      Recurse into the inner paths so `[{ name, url }]` yields
 *      `items: { type: 'object', properties: { name, url }, required: [...] }`.
 *   2. Legacy Mongoose (v6/v7) — `schemaType.caster` exposes the casted
 *      element's `instance` ('String', 'Number', 'ObjectId', …).
 *   3. Modern Mongoose (v8+/v9) — `caster` is undefined for
 *      `[{ type: String }]`; the declaration lives on
 *      `schemaType.options.type[0]`. Hand it to `jsonTypeFor` which already
 *      handles bare constructors, `{ type: Fn }` shorthand, and Mixed.
 *   4. Everything else (Mixed arrays, unknown casters) — a permissive
 *      `{ type: 'object', additionalProperties: true }` so we never block a
 *      valid payload with the old `{ type: 'string' }` default.
 */
function introspectArrayItems(
  schemaType: any,
  options: SchemaBuilderOptions = {},
): Record<string, unknown> {
  if (hasInnerSchema(schemaType)) {
    return subSchemaToJsonSchema(schemaType.schema, options);
  }

  const caster = schemaType?.caster;
  if (caster && typeof caster === 'object' && 'instance' in caster && caster.instance) {
    return schemaTypeToJsonSchema(caster, options);
  }

  const declaredType = schemaType?.options?.type;
  if (Array.isArray(declaredType) && declaredType.length > 0) {
    const inner = declaredType[0];
    if (inner === mongoose.Schema.Types.Mixed) {
      // See "Mixed type" rationale below — omit `type` so the schema
      // matches any value, not just objects.
      return { additionalProperties: true };
    }
    // Pass `options` (not `{}`) so vendor-extension flags like
    // `openApiExtensions` propagate into jsonTypeFor's ObjectId-with-ref
    // branch — otherwise `[{type:ObjectId,ref:'X'}]` shorthand silently
    // drops `x-ref` even when the caller opted in.
    return jsonTypeFor(inner, options, new WeakSet());
  }

  return { type: 'object', additionalProperties: true };
}

/**
 * Convert a Mongoose sub-Schema (as found on a DocumentArray's `.schema`)
 * into a JSON Schema object clause. Unlike `buildJsonSchemaFromPaths`, this
 * does NOT apply create/update field rules — subdocument shape should faithfully
 * reflect the declared schema, not the top-level CRUD-mode omissions.
 */
function subSchemaToJsonSchema(
  subSchema: Schema,
  options: SchemaBuilderOptions = {},
): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  const paths = subSchema.paths ?? {};

  for (const [path, st] of Object.entries(paths)) {
    if (path === '__v') continue;
    if (path === '_id') {
      const instance = (st as { instance?: string }).instance;
      if (!instance || isObjectIdInstance(instance)) continue;
    }
    properties[path] = schemaTypeToJsonSchema(st, options);
    if ((st as { isRequired?: boolean }).isRequired) {
      required.push(path);
    }
  }

  const result: Record<string, unknown> = { type: 'object', properties };
  if (required.length) result.required = required;
  return result;
}

/**
 * Convert Mongoose SchemaType to JSON Schema
 */
function schemaTypeToJsonSchema(
  schemaType: any,
  builderOptions: SchemaBuilderOptions = {},
): Record<string, unknown> {
  // Extension point for custom Schema Types.
  //
  // Convention: if a SchemaType (or its prototype) defines its own
  // `jsonSchema()` method, we defer to it. This matches the pattern used by
  // `mongoose-schema-jsonschema` — users who already declare
  // `MyType.prototype.jsonSchema = function() { ... }` for custom types get
  // correct output here for free, with no extra wiring.
  //
  // We guard with a try/catch so a buggy third-party implementation can't
  // crash mongokit's whole schema build — the built-in introspection below
  // is always a safe fallback.
  if (typeof schemaType?.jsonSchema === 'function') {
    try {
      const custom = schemaType.jsonSchema();
      if (custom && typeof custom === 'object') {
        return custom as Record<string, unknown>;
      }
    } catch {
      // fall through to built-in introspection
    }
  }

  const result: Record<string, unknown> = {};
  const instance = schemaType.instance;
  const options = schemaType.options || {};

  // Set type
  if (instance === 'String') {
    result.type = 'string';
    // Mongoose accepts both `minlength`/`maxlength` (legacy) and `minLength`/
    // `maxLength` (modern). Take whichever is present.
    const minLen =
      typeof options.minlength === 'number'
        ? options.minlength
        : typeof options.minLength === 'number'
          ? options.minLength
          : undefined;
    const maxLen =
      typeof options.maxlength === 'number'
        ? options.maxlength
        : typeof options.maxLength === 'number'
          ? options.maxLength
          : undefined;
    if (minLen !== undefined) result.minLength = minLen;
    if (maxLen !== undefined) result.maxLength = maxLen;
    if (options.match instanceof RegExp) result.pattern = options.match.source;
    else if (typeof options.match === 'string') result.pattern = options.match;
    // Mongoose enum is either `[...values]` OR `{ values: [...], message }`.
    const enumValues = Array.isArray(options.enum)
      ? options.enum
      : options.enum && Array.isArray(options.enum.values)
        ? options.enum.values
        : undefined;
    if (enumValues) result.enum = enumValues;
  } else if (instance === 'Number') {
    result.type = 'number';
    if (typeof options.min === 'number') result.minimum = options.min;
    if (typeof options.max === 'number') result.maximum = options.max;
  } else if (instance === 'Boolean') {
    result.type = 'boolean';
  } else if (instance === 'Date') {
    result.type = 'string';
    result.format = 'date-time';
  } else if (isObjectIdInstance(instance)) {
    result.type = 'string';
    result.pattern = '^[0-9a-fA-F]{24}$';
    // Populated-ref hint — `{ type: ObjectId, ref: 'User' }` carries the
    // referenced collection. Surface it as `x-ref` (OpenAPI vendor extension)
    // ONLY when the caller opts in, because Ajv strict mode throws on any
    // unknown `x-*` keyword. Default OFF = Ajv-strict-safe for validation
    // schemas; turn ON for docgen / OpenAPI / Swagger pipelines.
    if (
      builderOptions.openApiExtensions === true &&
      typeof options.ref === 'string' &&
      options.ref.length > 0
    ) {
      result['x-ref'] = options.ref;
    }
  } else if (instance === 'Array') {
    result.type = 'array';
    result.items = introspectArrayItems(schemaType, builderOptions);
  } else if (instance === 'Map') {
    result.type = 'object';
    // `of:` defines the value type; without it, accept anything.
    const ofDef = options.of;
    if (ofDef !== undefined && ofDef !== null) {
      result.additionalProperties = jsonTypeFor(ofDef, {}, new WeakSet());
    } else {
      result.additionalProperties = true;
    }
  } else if (hasInnerSchema(schemaType)) {
    // Single-embedded subdocument — Mongoose v9 reports `instance === 'Embedded'`
    // (and occasionally 'SingleNestedPath' in older majors). Key off the
    // structural `schema.paths` signal so alternate names still route here.
    return subSchemaToJsonSchema(schemaType.schema, builderOptions);
  } else if (instance === 'Mixed') {
    // Schema.Types.Mixed — accepts any JS value (string, number, boolean,
    // object, array, null). Omit `type` so the JSON Schema matches anything;
    // the alternative `type: 'object'` rejects valid Mixed primitives at
    // AJV validation. Same rationale as the `jsonTypeFor` Mixed branches
    // earlier in this file — keep the two paths in sync.
    result.additionalProperties = true;
  } else {
    result.type = 'object';
    result.additionalProperties = true;
  }

  // Universal passthroughs — apply to every type that flowed through the
  // built-in branches above. Custom-type returns (early-return at top of
  // function) skip this on purpose: the custom impl owns its own shape.

  // Nullable: `{ default: null }` widens the JSON Schema type to allow null.
  // Mirrors mongoose-schema-jsonschema's convention.
  //
  // AJV's `enum` keyword rejects null INDEPENDENTLY of `type` — so when a
  // nullable enum is present, append null to the enum too. Without this
  // step, `priceMode: { type: String, enum: [...], default: null }` would
  // accept `priceMode: null` against the type but fail enum validation.
  if (options.default === null && typeof result.type === 'string') {
    result.type = [result.type, 'null'];
    result.default = null;
    if (Array.isArray(result.enum) && !result.enum.includes(null)) {
      result.enum = [...result.enum, null];
    }
  }

  // OpenAPI / docgen passthroughs — only emit when the user set them, so we
  // don't pollute schemas that don't care about docs.
  if (typeof options.description === 'string' && options.description.length > 0) {
    result.description = options.description;
  }
  if (typeof options.title === 'string' && options.title.length > 0) {
    result.title = options.title;
  }

  return result;
}

function hasInnerSchema(schemaType: unknown): schemaType is { schema: Schema } {
  const inner = (schemaType as { schema?: unknown })?.schema;
  return (
    !!inner &&
    typeof inner === 'object' &&
    'paths' in (inner as Record<string, unknown>) &&
    typeof (inner as { paths?: unknown }).paths === 'object'
  );
}

function jsonTypeFor(
  def: unknown,
  options: SchemaBuilderOptions,
  seen: WeakSet<object>,
): Record<string, unknown> {
  if (Array.isArray(def)) {
    // Array of Mixed — items accept any value, so the items schema omits
    // `type` (matches anything). See "Mixed type" rationale below.
    if (def[0] === mongoose.Schema.Types.Mixed) {
      return { type: 'array', items: { additionalProperties: true } };
    }
    return { type: 'array', items: jsonTypeFor(def[0] ?? String, options, seen) };
  }

  if (isPlainObject(def) && 'type' in def) {
    const typedDef = def as Record<string, unknown>;

    if (typedDef.enum && Array.isArray(typedDef.enum) && typedDef.enum.length) {
      return { type: 'string', enum: (typedDef.enum as unknown[]).map(String) };
    }

    // Array typed via { type: [X] }
    if (Array.isArray(typedDef.type)) {
      const inner = typedDef.type[0] !== undefined ? typedDef.type[0] : String;
      // Array of Mixed — items omit `type` so any value matches.
      if (inner === mongoose.Schema.Types.Mixed) {
        return { type: 'array', items: { additionalProperties: true } };
      }
      return { type: 'array', items: jsonTypeFor(inner, options, seen) };
    }

    // Extract validators from Mongoose schema definition
    const validators: Record<string, unknown> = {};

    if (typedDef.type === String) {
      validators.type = 'string';
      // String validators
      if (typeof typedDef.minlength === 'number') validators.minLength = typedDef.minlength;
      if (typeof typedDef.maxlength === 'number') validators.maxLength = typedDef.maxlength;
      if (typedDef.match instanceof RegExp) validators.pattern = typedDef.match.source;
      if (typeof typedDef.lowercase === 'boolean' && typedDef.lowercase) {
        // Lowercase enforced - add pattern for lowercase only
        validators.pattern = validators.pattern ? `(?=.*[a-z])${validators.pattern}` : '^[a-z]*$';
      }
      if (typeof typedDef.uppercase === 'boolean' && typedDef.uppercase) {
        // Uppercase enforced - add pattern for uppercase only
        validators.pattern = validators.pattern ? `(?=.*[A-Z])${validators.pattern}` : '^[A-Z]*$';
      }
      if (typeof typedDef.trim === 'boolean') {
        // Note: trim is preprocessing, not a validation constraint
        // Cannot be enforced via JSON schema
      }
      return validators;
    }

    if (typedDef.type === Number) {
      validators.type = 'number';
      // Number validators
      if (typeof typedDef.min === 'number') validators.minimum = typedDef.min;
      if (typeof typedDef.max === 'number') validators.maximum = typedDef.max;
      return validators;
    }

    if (typedDef.type === Boolean) return { type: 'boolean' };
    if (typedDef.type === Date) {
      const mode = options?.dateAs || 'datetime';
      return mode === 'date'
        ? { type: 'string', format: 'date' }
        : { type: 'string', format: 'date-time' };
    }
    if (typedDef.type === Map || typedDef.type === mongoose.Schema.Types.Map) {
      const ofSchema = jsonTypeFor(typedDef.of || String, options, seen);
      return { type: 'object', additionalProperties: ofSchema };
    }
    if (typedDef.type === mongoose.Schema.Types.Mixed) {
      // Mixed type — accepts any valid JSON value (string, number, boolean,
      // object, array, null). Omit the `type` keyword entirely: a JSON
      // Schema with no `type` matches anything, which is the correct
      // representation for Mongoose's Mixed.
      //
      // Why not `type: 'object'`: Schema.Types.Mixed is JS-level "any
      // value", not "object". Restricting to `'object'` rejects valid
      // Mixed values (strings, numbers, booleans, arrays) and breaks
      // round-trip for hosts that store mixed primitives.
      //
      // Why not `type: ['string','number','boolean','object','array']`
      // (union): AJV strict mode flags union types as `strictTypes`
      // violations and the union excludes `null`, breaking nullable
      // Mixed fields. Omitting `type` is strict-clean and semantically
      // accurate.
      return { additionalProperties: true };
    }
    if (typedDef.type === Object) {
      // Handle plain Object type - if it has nested schema properties, convert them
      if (isPlainObject(typedDef) && Object.keys(typedDef).some((k) => k !== 'type')) {
        // Has additional properties beyond 'type' - might be a structured subdocument
        const nested: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(typedDef)) {
          if (k !== 'type') nested[k] = v;
        }
        if (Object.keys(nested).length > 0) {
          if (seen.has(nested)) return { type: 'object', additionalProperties: true };
          seen.add(nested);
          return convertTreeToJsonSchema(nested, options, seen) as unknown as Record<
            string,
            unknown
          >;
        }
      }
      return { type: 'object', additionalProperties: true };
    }
    if (isObjectIdType(typedDef.type)) {
      const objIdResult: Record<string, unknown> = {
        type: 'string',
        pattern: '^[0-9a-fA-F]{24}$',
      };
      // Honor x-ref opt-in for the `[{type:ObjectId,ref:'X'}]` shorthand path
      // (this branch is reached from introspectArrayItems → jsonTypeFor).
      if (
        options?.openApiExtensions === true &&
        typeof typedDef.ref === 'string' &&
        (typedDef.ref as string).length > 0
      ) {
        objIdResult['x-ref'] = typedDef.ref;
      }
      return objIdResult;
    }
    if (isMongooseSchema(typedDef.type)) {
      const obj = (typedDef.type as Schema & { obj?: Record<string, unknown> }).obj;
      if (obj && typeof obj === 'object') {
        if (seen.has(obj)) return { type: 'object', additionalProperties: true };
        seen.add(obj);
        return convertTreeToJsonSchema(obj, options, seen) as unknown as Record<string, unknown>;
      }
    }
  }

  if (def === String) return { type: 'string' };
  if (def === Number) return { type: 'number' };
  if (def === Boolean) return { type: 'boolean' };
  if (def === Date) {
    const mode = options?.dateAs || 'datetime';
    return mode === 'date'
      ? { type: 'string', format: 'date' }
      : { type: 'string', format: 'date-time' };
  }
  if (isObjectIdType(def)) return { type: 'string', pattern: '^[0-9a-fA-F]{24}$' };
  // Bare Mongoose Schema instance — happens for `[[SubSchema]]` (array-of-
  // array of subdocs). Recurse via the same helper used by DocumentArray.
  // Pass `options` so vendor-extension flags (e.g. openApiExtensions) reach
  // the leaf path's introspection inside the sub-schema.
  if (isMongooseSchema(def)) {
    if (seen.has(def as object)) return { type: 'object', additionalProperties: true };
    seen.add(def as object);
    return subSchemaToJsonSchema(def, options);
  }
  if (isPlainObject(def)) {
    if (seen.has(def)) return { type: 'object', additionalProperties: true };
    seen.add(def);
    return convertTreeToJsonSchema(def, options, seen) as unknown as Record<string, unknown>;
  }
  return {};
}

function convertTreeToJsonSchema(
  tree: Record<string, unknown>,
  options: SchemaBuilderOptions,
  seen: WeakSet<object> = new WeakSet(),
): JsonSchema {
  if (!tree || typeof tree !== 'object') {
    return { type: 'object', properties: {} };
  }
  if (seen.has(tree)) {
    return { type: 'object', additionalProperties: true };
  }
  seen.add(tree);

  const properties: Record<string, unknown> = {};
  const required: string[] = [];

  for (const [key, val] of Object.entries(tree || {})) {
    if (key === '__v' || key === '_id' || key === 'id') continue;
    const cfg = isPlainObject(val) && 'type' in val ? val : { type: val };
    properties[key] = jsonTypeFor(val, options, seen);
    if ((cfg as Record<string, unknown>).required === true) required.push(key);
  }

  const schema: JsonSchema = { type: 'object', properties };
  if (required.length) schema.required = required;
  return schema;
}

function _buildJsonSchemaForCreate(
  tree: Record<string, unknown>,
  options: SchemaBuilderOptions,
): JsonSchema {
  const base = convertTreeToJsonSchema(tree, options, new WeakSet());

  // Collect fields to omit
  const fieldsToOmit = new Set(['createdAt', 'updatedAt', '__v']);

  // Add explicit omitFields
  (options?.create?.omitFields || []).forEach((f) => {
    fieldsToOmit.add(f);
  });

  // Auto-detect systemManaged fields from fieldRules
  const fieldRules = options?.fieldRules || {};
  Object.entries(fieldRules).forEach(([field, rules]) => {
    if (rules.systemManaged) {
      fieldsToOmit.add(field);
    }
  });

  // Apply omissions
  fieldsToOmit.forEach((field) => {
    if (base.properties?.[field]) {
      delete (base.properties as Record<string, unknown>)[field];
    }
    if (base.required) {
      base.required = base.required.filter((k) => k !== field);
    }
  });

  // Apply overrides
  const reqOv = options?.create?.requiredOverrides || {};
  const optOv = options?.create?.optionalOverrides || {};
  base.required = base.required || [];

  for (const [k, v] of Object.entries(reqOv)) {
    if (v && !base.required.includes(k)) base.required.push(k);
  }

  for (const [k, v] of Object.entries(optOv)) {
    if (v && base.required) base.required = base.required.filter((x) => x !== k);
  }

  // Auto-apply optional from fieldRules
  Object.entries(fieldRules).forEach(([field, rules]) => {
    if (rules.optional && base.required) {
      base.required = base.required.filter((x) => x !== field);
    }
  });

  // schemaOverrides
  const schemaOverrides = options?.create?.schemaOverrides || {};
  for (const [k, override] of Object.entries(schemaOverrides)) {
    if (base.properties?.[k]) {
      (base.properties as Record<string, unknown>)[k] = override;
    }
  }

  // Strict additional properties (opt-in for better security)
  if (options?.strictAdditionalProperties === true) {
    base.additionalProperties = false;
  }

  return base;
}

/**
 * Recursively delete every `default` keyword from a JSON-schema subtree
 * (properties, array items, nested subdocuments).
 *
 * A `default` has no place in an UPDATE (PATCH) validator. Hosts that run
 * Fastify/AJV with `useDefaults: true` (arc's `createApp` does) would
 * otherwise have the default INJECTED into any PATCH body that omits the
 * field — and the repository then `$set`s it, silently overwriting stored
 * data on a partial update. The canonical bite: a nullable field carrying
 * `default: null` (e.g. `publishedAt`) gets nulled out on every
 * content-only save, unpublishing the doc. Partial updates must touch only
 * the fields the client actually sent; DB-layer defaults still apply on
 * create via Mongoose. The nullable type widening (`type: [..., 'null']`)
 * stays, so a client may still explicitly send `null` — it just won't be
 * auto-injected.
 */
function stripDefaultsDeep(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) stripDefaultsDeep(item);
    return;
  }
  if (!node || typeof node !== 'object') return;
  const obj = node as Record<string, unknown>;
  delete obj.default;
  for (const value of Object.values(obj)) stripDefaultsDeep(value);
}

/**
 * Recursively delete every `required` keyword from a JSON-schema subtree
 * (properties, array items, nested subdocuments).
 *
 * PATCH semantics mean every field is optional at EVERY nesting depth, not
 * just the root — a caller may send a partial subdocument-array item (e.g.
 * `variants: [{ sku, isActive }]` to toggle a flag) without re-supplying
 * every field the CREATE schema requires for that item. The one-line
 * `delete clone.required` below only stripped the top-level key; a
 * DocumentArray's `items` schema carries its OWN `required` (built by
 * `subSchemaToJsonSchema`), which survived untouched — so a partial nested
 * item still failed AJV's `required` check before the request ever reached
 * the repository (real defect: PATCHing a product to add ONE variant with
 * no `variationAttributes` 400'd on `variants/0` missing `attributes`, even
 * though `attributes: {}` is a valid, already-persisted value). Same fix
 * shape as `stripDefaultsDeep` above, for the identical reason: an UPDATE
 * schema's partial-field semantics belong to the whole tree, not its root.
 */
function stripRequiredDeep(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) stripRequiredDeep(item);
    return;
  }
  if (!node || typeof node !== 'object') return;
  const obj = node as Record<string, unknown>;
  delete obj.required;
  for (const value of Object.values(obj)) stripRequiredDeep(value);
}

function buildJsonSchemaForUpdate(
  createJson: JsonSchema,
  options: SchemaBuilderOptions,
): JsonSchema {
  const clone = JSON.parse(JSON.stringify(createJson)) as JsonSchema;
  stripRequiredDeep(clone);

  // Omit immutable + system-managed + explicit omitFields via shared helper
  const fieldsToOmit = collectFieldsToOmit(options, 'update');
  applyFieldRules(clone, fieldsToOmit, options);

  // Partial-update semantics: strip every `default` so AJV `useDefaults`
  // can't inject one into a PATCH body and silently overwrite stored data.
  stripDefaultsDeep(clone);

  // Strict additional properties (opt-in for better security)
  if (options?.strictAdditionalProperties === true) {
    clone.additionalProperties = false;
  }

  // Require at least one field to be provided (prevents empty update payloads)
  if (options?.update?.requireAtLeastOne === true) {
    clone.minProperties = 1;
  }

  return clone;
}

/**
 * Build the response-shape JSON Schema.
 *
 * Walks every schema path INCLUDING server-set fields (`createdAt`,
 * `updatedAt`, `_id`, immutable / readonly fields) because those ARE
 * returned to clients. Only `fieldRules[field].hidden: true` fields are
 * stripped — passwords, secrets, internal scoring.
 *
 * `additionalProperties: true` so virtuals, computed fields, and any
 * non-schema-declared keys flow through. Strict response validation is
 * opt-in via `options.strictAdditionalProperties` (rare; most hosts want
 * lean responses but don't want to break virtuals).
 *
 * No `required` array — response schemas are *documentation* of what
 * MAY be returned. Marking fields required would force every endpoint
 * that occasionally returns sparse data (lookup-by-id with selected
 * fields, partial projections) to fail validation.
 */
function buildJsonSchemaForResponse(
  mongooseSchema: Schema,
  options: SchemaBuilderOptions,
): JsonSchema {
  // Reuse the same path walker as the create body — the property shapes
  // are identical, only the filter policy differs.
  const fullSchema = buildJsonSchemaFromPaths(mongooseSchema, options);
  // Strip the create-body filtering by rebuilding `properties` from a
  // fresh walk minus only the `hidden` fields. `buildJsonSchemaFromPaths`
  // already applied create-body field rules; we need to re-add fields it
  // dropped (systemManaged, immutable) and remove `required` since it
  // doesn't belong on a response shape.
  //
  // Pragmatic approach: walk the same paths again with the response
  // policy. Cheap (paths walk is the bulk of the work; doing it twice is
  // O(2n) on a one-time at-boot operation). Avoids deep-cloning + un-
  // applying create rules.
  const responseSchema = buildJsonSchemaFromPaths(mongooseSchema, {
    ...options,
    // Disable create-side filtering by stripping the rules that would
    // omit server-set fields. fieldRules with `hidden: true` survive
    // because the response policy in `collectFieldsToOmit` checks them.
    fieldRules: stripCreateOnlyFieldRulesForResponse(options.fieldRules),
    create: undefined,
  });

  // Apply the response-only filter (drops `hidden` fields + explicit
  // omitFields from `options.response.omitFields`).
  const fieldsToOmit = collectFieldsToOmit(options, 'response');
  applyFieldRules(responseSchema, fieldsToOmit, options);
  // Response shapes don't carry a `required` array — see JSDoc above.
  responseSchema.required = undefined;
  // Allow virtuals / computed fields through unless the host explicitly
  // wants strict shape.
  if (options?.strictAdditionalProperties !== true) {
    responseSchema.additionalProperties = true;
  }

  // Use the create-side schema's metadata (description, $id, etc.) if
  // they were applied — keeps the response and request schemas
  // documenting the same model identity in OpenAPI tooling.
  // (Most builders don't set these; copy-through is best-effort.)
  if (fullSchema.title && !responseSchema.title) responseSchema.title = fullSchema.title;
  return responseSchema;
}

/**
 * Strip request-side-only field-rule flags (`systemManaged`, `immutable`,
 * `immutableAfterCreate`, `optional`) from a fieldRules map so the
 * response builder doesn't accidentally hide server-set fields.
 *
 * Keeps `hidden` (response-relevant), `nullable`, `description`,
 * constraint flags (`minLength`/`maxLength`/`min`/`max`/`pattern`/`enum`)
 * — they all describe response shape, not request acceptance.
 */
function stripCreateOnlyFieldRulesForResponse(
  rules: SchemaBuilderOptions['fieldRules'] | undefined,
): SchemaBuilderOptions['fieldRules'] {
  if (!rules) return rules;
  const result: NonNullable<SchemaBuilderOptions['fieldRules']> = {};
  for (const [field, rule] of Object.entries(rules)) {
    const {
      systemManaged: _sm,
      immutable: _i,
      immutableAfterCreate: _iac,
      optional: _o,
      ...rest
    } = rule as {
      systemManaged?: boolean;
      immutable?: boolean;
      immutableAfterCreate?: boolean;
      optional?: boolean;
      [key: string]: unknown;
    };
    result[field] = rest;
  }
  return result;
}

function buildJsonSchemaForQuery(
  _tree: Record<string, unknown>,
  options: SchemaBuilderOptions,
): JsonSchema {
  // Query-string params arrive as strings over HTTP, but Fastify's default
  // validator coerces them per the declared type (`coerceTypes: 'array'`).
  // Declaring the semantic type — not `string` — lets Ajv reject bad values
  // (`?page=0`, `?lean=maybe`) AND gives handlers typed values. Mixing
  // `{type:'string', minimum:N}` with downstream validators produces an Ajv
  // strict-mode warning ("keyword minimum is not allowed for type string")
  // which is the tell that the old declarations were wrong.
  //
  // Runtime limit/page enforcement still happens on the Repository
  // (`defaultLimit`, `maxLimit`, `maxPage`); the schema just needs to be
  // permissive-but-well-typed so downstream merges don't flag warnings.
  const basePagination: JsonSchema = {
    type: 'object',
    properties: {
      page: { type: 'integer', minimum: 1, default: 1 },
      limit: { type: 'integer', minimum: 1, default: 20 },
      sort: { type: 'string' },
      populate: { type: 'string' },
      search: { type: 'string' },
      select: { type: 'string' },
      after: { type: 'string' }, // keyset-pagination cursor (opaque base64)
      lean: { type: 'boolean', default: false },
      includeDeleted: { type: 'boolean', default: false },
    },
    additionalProperties: true,
  };

  const filterable = options?.query?.filterableFields || {};
  for (const [k, v] of Object.entries(filterable)) {
    if (basePagination.properties) {
      (basePagination.properties as Record<string, unknown>)[k] =
        v && typeof v === 'object' && 'type' in v ? v : { type: 'string' };
    }
  }

  return basePagination;
}
