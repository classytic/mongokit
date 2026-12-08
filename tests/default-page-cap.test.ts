/**
 * The parser's and the repository's default page caps are one number: when they differed (1000
 * against 100) the repository silently won and a page asked for at 500 came back at 100.
 */
import mongoose, { Schema } from 'mongoose';
import { describe, expect, it } from 'vitest';
import { QueryParser, Repository } from '../src/index.js';

describe('default page cap', () => {
  it('QueryParser and Repository default to the same maxLimit', () => {
    const Model = mongoose.models.DefaultCapProbe ?? mongoose.model('DefaultCapProbe', new Schema({ name: String }));
    const repo = new Repository(Model) as unknown as { _pagination: { config: { maxLimit: number } } };
    expect(new QueryParser().maxLimit).toBe(repo._pagination.config.maxLimit);
    expect(new QueryParser().maxLimit).toBe(100);
  });

  it('a limit above the cap is clamped, and the clamped limit is what the page request carries', () => {
    expect(new QueryParser().parse({ limit: '500' }).limit).toBe(100);
  });
});
