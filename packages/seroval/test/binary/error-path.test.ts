import { assert, describe, expect, it, vi } from 'vitest';
import {
  SerovalDepthLimitError,
  SerovalError,
  type SerovalNode,
  SerovalParserError,
  SerovalUnsupportedTypeError,
  createLiveStream,
  createPlugin,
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

  it('cancels a live stream with the error that was thrown', async () => {
    const onCancel = vi.fn<(reason: unknown) => void>();
    const { stream, producer } = createLiveStream<unknown>({ onCancel });
    const pending = captureSerializeError({ s: stream });
    const cause = new Error('getter bug');
    await producer
      .write({
        get a(): never {
          throw cause;
        },
      })
      .catch(() => {
        // The write is rejected with the same error.
      });
    expect(await pending).toBe(cause);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCancel.mock.calls[0][0]).toBe(cause);
  });

  it('names the keys of a plugin payload', async () => {
    class Box {
      constructor(public inner: unknown) {}
    }
    const BoxPlugin = createPlugin<Box, { inner: SerovalNode }, { inner: unknown }>({
      tag: 'test-box',
      test: (value) => value instanceof Box,
      parse: {
        sync: (value, ctx) => ({ inner: ctx.parse(value.inner) }),
        async: async (value, ctx) => ({ inner: await ctx.parse(value.inner) }),
        stream: (value, ctx) => ({ inner: ctx.parse(value.inner) }),
      },
      serialize: () => '0',
      deserialize: () => new Box(0),
      binary: {
        serialize: (value) => ({ inner: value.inner }),
        deserialize: (value) => new Box(value.inner),
      },
    });
    const error = await captureSerializeError(
      { list: [new Box({ deep: new WeakMap() })] },
      { plugins: [BoxPlugin] },
    );
    expect(getPath(error)).toEqual(['list', 0, 'inner', 'deep']);
  });

  it('hands onError a plain error from a plugin as it was thrown', async () => {
    class Bad {
      readonly tag = 'bad';
    }
    const cause = new Error('plugin bug');
    const BadPlugin = createPlugin<Bad, { tag: SerovalNode }, null>({
      tag: 'test-bad',
      test: (value) => value instanceof Bad,
      parse: {
        sync: (value, ctx) => ({ tag: ctx.parse(value.tag) }),
        async: async (value, ctx) => ({ tag: await ctx.parse(value.tag) }),
        stream: (value, ctx) => ({ tag: ctx.parse(value.tag) }),
      },
      serialize: () => '0',
      deserialize: () => new Bad(),
      binary: {
        serialize() {
          throw cause;
        },
        deserialize: () => new Bad(),
      },
    });
    const error = await captureSerializeError({ p: new Bad() }, { plugins: [BadPlugin] });
    expect(error).toBe(cause);
  });

  // As in the JSON stream mode, a seroval error that cannot take a path is
  // wrapped in a `SerovalParserError` that has the path.
  describe('seroval errors that cannot take a path', () => {
    function build(thrown: unknown): unknown {
      return {
        a: [
          {
            get b(): never {
              throw thrown;
            },
          },
        ],
      };
    }

    it('wraps a frozen seroval error with its path', async () => {
      const original = Object.freeze(new SerovalUnsupportedTypeError(1));
      const error = await captureSerializeError(build(original));
      expect(error).toBeInstanceOf(SerovalParserError);
      assert(error instanceof SerovalError);
      expect(error.cause).toBe(original);
      expect(original.path).toBeUndefined();
      expect(getPath(error)).toEqual(['a', 0, 'b']);
    });

    it('wraps a seroval error with a string path and keeps it', async () => {
      const original = Object.assign(new SerovalUnsupportedTypeError(1), { path: '/tmp/x' });
      const error = await captureSerializeError(build(original));
      assert(error instanceof SerovalError);
      expect(error.cause).toBe(original);
      expect(original.path).toBe('/tmp/x');
      expect(getPath(error)).toEqual(['a', 0, 'b']);
    });
  });
});
