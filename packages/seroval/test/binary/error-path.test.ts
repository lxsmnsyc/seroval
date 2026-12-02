import { assert, describe, expect, it } from 'vitest';
import {
  SerovalDepthLimitError,
  SerovalError,
  SerovalUnsupportedTypeError,
  createStream,
} from '../../src';
import { formatErrorPath } from '../../src/core/context/error-path';
import { captureSerializeError } from './utils';

function getPath(error: unknown): unknown {
  return error instanceof SerovalError ? error.path : undefined;
}

// The same segments as the JSON modes, see test/errors/path.test.ts.
describe('binary error paths', () => {
  it('names the properties of objects and the indexes of arrays', async () => {
    const error = await captureSerializeError({
      users: [{ name: 'a' }, { avatar: new WeakMap() }],
    });
    expect(error).toBeInstanceOf(SerovalUnsupportedTypeError);
    expect(getPath(error)).toEqual(['users', 1, 'avatar']);
  });

  it('keeps the path of a key that is not an identifier', async () => {
    const error = await captureSerializeError({ 'a-b': { '0': new WeakMap() } });
    expect(getPath(error)).toEqual(['a-b', '0']);
  });

  it('has no path for a root value', async () => {
    const error = await captureSerializeError(new WeakMap());
    expect(getPath(error)).toBeUndefined();
  });

  it('marks the key or the value of a map entry', async () => {
    const key = await captureSerializeError({
      m: new Map<unknown, number>([
        [1, 2],
        [new WeakMap(), 1],
      ]),
    });
    expect(getPath(key)).toEqual(['m', 1, 'key']);
    const value = await captureSerializeError({ m: new Map([[1, new WeakMap()]]) });
    expect(getPath(value)).toEqual(['m', 0, 'value']);
  });

  it('names the index of a set item', async () => {
    const error = await captureSerializeError({ s: new Set([1, 2, new WeakMap()]) });
    expect(getPath(error)).toEqual(['s', 2]);
  });

  it('names the value of a boxed primitive', async () => {
    const error = await captureSerializeError({
      // oxlint-disable-next-line no-new-wrappers -- the boxed value is the test subject.
      b: Object.assign(new Number(1), {
        valueOf: () => new WeakMap(),
      }),
    });
    expect(getPath(error)).toEqual(['b', 'valueOf']);
  });

  it('names the options of an error', async () => {
    const error = await captureSerializeError({ e: new Error('x', { cause: new WeakMap() }) });
    expect(getPath(error)).toEqual(['e', 'cause']);
  });

  it('names the iterator symbols and the entries behind them', async () => {
    const iterable = {
      a: 1,
      *[Symbol.iterator]() {
        yield 1;
        yield new WeakMap();
      },
    };
    const error = await captureSerializeError({ it: iterable });
    expect(getPath(error)).toEqual(['it', 'Symbol.iterator', 1]);
  });

  it('adds the path to a depth limit error', async () => {
    let value: unknown = {};
    for (let i = 0; i < 4; i++) {
      value = { next: value };
    }
    const error = await captureSerializeError(value, { depthLimit: 3 });
    expect(error).toBeInstanceOf(SerovalDepthLimitError);
    expect(getPath(error)).toEqual(['next', 'next', 'next']);
  });

  it('hands onError a plain error as it was thrown', async () => {
    const cause = new Error('getter bug');
    const error = await captureSerializeError({
      a: [
        {
          get b(): never {
            throw cause;
          },
        },
      ],
    });
    expect(error).toBe(cause);
    expect(Object.hasOwn(cause, 'path')).toBe(false);
  });

  it('starts a new path at a value that arrives later', async () => {
    const error = await captureSerializeError({
      p: Promise.resolve({ late: [new WeakMap()] }),
    });
    expect(getPath(error)).toEqual(['late', 0]);
  });

  it('starts a new path for a stream event', async () => {
    const stream = createStream<unknown>();
    const pending = captureSerializeError({ s: stream });
    stream.next({ event: new WeakMap() });
    const error = await pending;
    expect(getPath(error)).toEqual(['event']);
  });

  it('puts the path in the development message', async () => {
    const error = await captureSerializeError({ users: [{ avatar: new WeakMap() }] });
    assert(error instanceof Error);
    expect(error.message).toContain('At ' + formatErrorPath(['users', 0, 'avatar']));
  });
});
