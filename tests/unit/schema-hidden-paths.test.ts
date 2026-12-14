/**
 * A `select: false` path is not an input: the generated create, update and list-query schemas
 * never advertise it, nor does the response schema. Same source as `hiddenFieldPaths()`.
 */
import mongoose, { Schema } from 'mongoose';
import { describe, expect, it } from 'vitest';
import { buildCrudSchemasFromModel } from '../../src/utils/mongooseToJsonSchema.js';

const line = new Schema({ sku: String, cost: { type: Number, select: false } }, { _id: false });
const schema = new Schema({
  name: { type: String, required: true },
  secret: { type: String, required: true, select: false },
  trail: { type: [new Schema({ event: String }, { _id: false })], select: false, default: [] },
  profile: { bio: String, internalScore: { type: Number, select: false } },
  lines: [line],
});
const Model = mongoose.models.SchemaHiddenPaths ?? mongoose.model('SchemaHiddenPaths', schema);

type Node = { properties?: Record<string, Node>; items?: Node; required?: string[] };

describe('generated CRUD schemas omit select:false paths', () => {
  const schemas = buildCrudSchemasFromModel(Model, {
    query: { filterableFields: { secret: { type: 'string' }, name: { type: 'string' } } },
  });

  it.each(['createBody', 'updateBody', 'response'] as const)('%s', (key) => {
    const body = schemas[key] as Node;
    expect(body.properties).toHaveProperty('name');
    expect(body.properties).not.toHaveProperty('secret');
    expect(body.properties).not.toHaveProperty('trail');
    expect(body.properties?.profile?.properties).toHaveProperty('bio');
    expect(body.properties?.profile?.properties).not.toHaveProperty('internalScore');
    expect(body.properties?.lines?.items?.properties).toHaveProperty('sku');
    expect(body.properties?.lines?.items?.properties).not.toHaveProperty('cost');
    expect(body.required ?? []).not.toContain('secret');
  });

  it('listQuery: a declared filter on a hidden path is dropped', () => {
    const query = schemas.listQuery as Node;
    expect(query.properties).toHaveProperty('name');
    expect(query.properties).not.toHaveProperty('secret');
  });
});
