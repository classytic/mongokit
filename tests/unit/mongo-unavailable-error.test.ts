/**
 * A lost primary (election, step-down, network drop) is a TRANSIENT outage: the repository answers
 * 503 `service_unavailable` with a `retryAfter` hint, not a generic 500. Load lab I2b (IMS,
 * 2026-12-09): a killed Mongo primary surfaced as 21 generic HTTP 500s.
 *
 * Contract: structural only (class name, server code / codeName, `RetryableWriteError` label);
 * transaction retry signals and `MongoOperationTimeoutError` pass through untouched.
 */
import mongoose from 'mongoose';
import { describe, expect, it } from 'vitest';
import {
  DB_UNAVAILABLE_RETRY_AFTER_SECONDS,
  isMongoUnavailableError,
  parseUnavailableError,
  Repository,
} from '../../src/index.js';

const { MongoNetworkError, MongoNetworkTimeoutError, MongoServerError, MongoServerSelectionError } =
  mongoose.mongo;

const serverError = (code: number, codeName: string, labels: string[] = []) => {
  const err = new MongoServerError({
    message: `${codeName} on rs0/10.0.0.3:27017`,
    code,
    codeName,
  });
  for (const l of labels) err.addErrorLabel(l);
  return err;
};

describe('isMongoUnavailableError', () => {
  it.each([
    [
      'server selection',
      new MongoServerSelectionError('no primary', { type: 'ReplicaSetNoPrimary' } as never),
    ],
    ['network', new MongoNetworkError('connection 4 to 10.0.0.3:27017 closed')],
    ['network timeout', new MongoNetworkTimeoutError('timed out')],
    ['NotWritablePrimary', serverError(10107, 'NotWritablePrimary')],
    ['PrimarySteppedDown', serverError(189, 'PrimarySteppedDown')],
    ['InterruptedDueToReplStateChange', serverError(11602, 'InterruptedDueToReplStateChange')],
    ['NotPrimaryNoSecondaryOk', serverError(13435, 'NotPrimaryNoSecondaryOk')],
    ['ShutdownInProgress', serverError(91, 'ShutdownInProgress')],
    ['RetryableWriteError label', serverError(1, 'InternalError', ['RetryableWriteError'])],
    [
      'mongoose server selection (by name)',
      Object.assign(new Error('x'), { name: 'MongooseServerSelectionError' }),
    ],
  ])('true for %s', (_label, err) => {
    expect(isMongoUnavailableError(err)).toBe(true);
  });

  it.each([
    ['duplicate key', serverError(11000, 'DuplicateKey')],
    ['WriteConflict', serverError(112, 'WriteConflict')],
    ['ExceededTimeLimit (maxTimeMS)', serverError(262, 'ExceededTimeLimit')],
    ['a plain error mentioning "network"', new Error('network unreachable primary stepped down')],
    ['null', null],
    ['a string', 'NotWritablePrimary'],
  ])('false for %s', (_label, err) => {
    expect(isMongoUnavailableError(err)).toBe(false);
  });
});

describe('parseUnavailableError', () => {
  it('is a 503 service_unavailable with a retry hint; the driver message stays off the wire', () => {
    const cause = serverError(10107, 'NotWritablePrimary');
    const http = parseUnavailableError(cause) as Error & {
      status?: number;
      code?: string;
      retryAfter?: number;
      cause?: unknown;
    };
    expect(http.status).toBe(503);
    expect(http.code).toBe('service_unavailable');
    expect(http.retryAfter).toBe(DB_UNAVAILABLE_RETRY_AFTER_SECONDS);
    expect(http.message).not.toContain('10.0.0.3');
    expect(http.cause).toBe(cause);
  });

  it('is null for anything else', () => {
    expect(parseUnavailableError(new Error('boom'))).toBeNull();
  });
});

describe('Repository._handleError', () => {
  const stubModel = {
    modelName: 'Stub',
    schema: { indexes: () => [] },
  } as unknown as mongoose.Model<unknown>;
  const repo = new Repository(stubModel, [], {}, { pluginOrderChecks: 'off' });

  it('maps a lost primary to 503 (was a generic 500)', () => {
    const handled = repo._handleError(
      new MongoServerSelectionError('no primary', {} as never),
    ) as Error & {
      status?: number;
      code?: string;
    };
    expect([handled.status, handled.code]).toEqual([503, 'service_unavailable']);
    const stepDown = repo._handleError(serverError(189, 'PrimarySteppedDown')) as Error & {
      status?: number;
    };
    expect(stepDown.status).toBe(503);
  });

  it('keeps transaction retry signals untouched, even when also retryable-write labelled', () => {
    const tx = serverError(10107, 'NotWritablePrimary', [
      'TransientTransactionError',
      'RetryableWriteError',
    ]);
    expect(repo._handleError(tx)).toBe(tx);
  });

  it('still answers 500 for an unknown driver error and 409 for a duplicate key', () => {
    expect((repo._handleError(new Error('boom')) as Error & { status?: number }).status).toBe(500);
    expect(
      (repo._handleError(serverError(11000, 'DuplicateKey')) as Error & { status?: number }).status,
    ).toBe(409);
  });
});
