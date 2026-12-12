/**
 * `MongooseAdapter.hiddenFieldPaths()` names every path a default read omits (`select: false`),
 * so a host can strip them from a response built from a WRITE: `save()` and `insertMany` return
 * the whole document, hidden paths included.
 */
import { Repository } from '@classytic/mongokit';
import mongoose, { Schema } from 'mongoose';
import { describe, expect, it } from 'vitest';
import { MongooseAdapter } from '../../src/adapter/index.js';

function adapterFor(name: string, schema: Schema): MongooseAdapter {
  const model = mongoose.models[name] ?? mongoose.model(name, schema);
  return new MongooseAdapter({ model, repository: new Repository(model) });
}

describe('MongooseAdapter.hiddenFieldPaths', () => {
  it('lists top-level, nested, single-nested and array-subdocument select:false paths', () => {
    const line = new Schema({ sku: String, cost: { type: Number, select: false } }, { _id: false });
    const meta = new Schema(
      { note: String, token: { type: String, select: false } },
      { _id: false },
    );
    const schema = new Schema({
      name: String,
      secret: { type: String, select: false },
      profile: { bio: String, internalScore: { type: Number, select: false } },
      lines: [line],
      meta,
    });

    expect(adapterFor('HiddenPathsAll', schema).hiddenFieldPaths().sort()).toEqual(
      ['lines.cost', 'meta.token', 'profile.internalScore', 'secret'].sort(),
    );
  });

  it('a path added by a plugin with select:false is listed (mongoose-timeline-audit hideByDefault)', () => {
    const schema = new Schema({ name: String });
    schema.add({ history: { type: [new Schema({ event: String })], select: false } });
    expect(adapterFor('HiddenPathsPlugin', schema).hiddenFieldPaths()).toEqual(['history']);
  });

  it("a hidden subdocument's own paths are not listed again", () => {
    const inner = new Schema({ a: String, b: { type: String, select: false } }, { _id: false });
    const schema = new Schema({ name: String, trail: { type: [inner], select: false } });
    expect(adapterFor('HiddenPathsParent', schema).hiddenFieldPaths()).toEqual(['trail']);
  });

  it('a schema with nothing hidden lists nothing', () => {
    const schema = new Schema({ name: String, profile: { bio: String } });
    expect(adapterFor('HiddenPathsNone', schema).hiddenFieldPaths()).toEqual([]);
  });
});
