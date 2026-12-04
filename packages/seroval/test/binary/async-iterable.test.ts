import { describe, expect, it } from 'vitest';
import * as binary from '../../src/binary';
import { type SerovalNode, type Stream, createPlugin } from '../../src';
import { roundtrip, startDeserialize, startSerialize } from './utils';

const EXAMPLE = {
  title: 'Hello World',
  async *[Symbol.asyncIterator](): AsyncIterator<number> {
    await Promise.resolve();
    yield 1;
    yield 2;
    yield 3;
  },
};

describe('binary AsyncIterable', () => {
  it('supports AsyncIterables', async () => {
    const { value } = await roundtrip<typeof EXAMPLE>(EXAMPLE);
    expect(value.title).toBe('Hello World');
    expect(Symbol.asyncIterator in value).toBe(true);
    const iterator = value[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toBe(1);
    expect((await iterator.next()).value).toBe(2);
    expect((await iterator.next()).value).toBe(3);
  });

  it('reports completion after the last value', async () => {
    const { value } = await roundtrip<typeof EXAMPLE>(EXAMPLE);
    const iterator = value[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.next();
    await iterator.next();
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
  });

  it('supports for-await-of', async () => {
    const { value } = await roundtrip<AsyncIterable<number>>(EXAMPLE);
    const received: number[] = [];
    for await (const item of value) {
      received.push(item);
    }
    expect(received).toEqual([1, 2, 3]);
  });

  it('supports empty AsyncIterables', async () => {
    const { value } = await roundtrip<AsyncIterable<number>>({
      async *[Symbol.asyncIterator](): AsyncIterator<number> {},
    });
    const iterator = value[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
  });

  it('supports AsyncIterables that throw', async () => {
    const { value } = await roundtrip<AsyncIterable<number>>({
      async *[Symbol.asyncIterator](): AsyncIterator<number> {
        yield 1;
        throw new Error('async iteration failed');
      },
    });
    const iterator = value[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toBe(1);
    await expect(iterator.next()).rejects.toThrow('async iteration failed');
  });

  it('streams values as they are produced', async () => {
    let push!: (value: number) => void;
    let stop!: () => void;
    const source = {
      async *[Symbol.asyncIterator](): AsyncIterator<number> {
        while (true) {
          const next = await new Promise<number | undefined>((resolve) => {
            push = resolve;
            stop = () => resolve(undefined);
          });
          if (next === undefined) {
            return;
          }
          yield next;
        }
      },
    };

    const handle = startSerialize(source);
    const result = await startDeserialize<AsyncIterable<number>>(handle.transport);
    const iterator = result.value[Symbol.asyncIterator]();

    const first = iterator.next();
    // The generator only starts once it is awaited, so wait for the pull.
    await new Promise((resolve) => setTimeout(resolve, 0));
    push(10);
    expect((await first).value).toBe(10);

    const second = iterator.next();
    await new Promise((resolve) => setTimeout(resolve, 0));
    push(20);
    expect((await second).value).toBe(20);

    await new Promise((resolve) => setTimeout(resolve, 0));
    stop();
    await handle.done;
  });
});

// The next value is pulled only after `onSerialize` accepts the chunk of the
// previous one, as in the JSON stream mode.
describe('binary AsyncIterable backpressure', () => {
  async function tick(): Promise<void> {
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  }

  function serializeHeld(
    value: unknown,
    plugins?: binary.SerializeOptions['plugins'],
  ): { releases: (() => void)[]; chunks: Uint8Array[] } {
    const releases: (() => void)[] = [];
    const chunks: Uint8Array[] = [];
    binary.serialize(value, {
      refs: new Map(),
      plugins,
      async onSerialize(bytes) {
        chunks.push(bytes);
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
      },
      onDone() {},
      onError() {},
    });
    return { releases, chunks };
  }

  function countingSource(): { pulled: () => number; iterable: AsyncIterable<number> } {
    let pulled = 0;
    return {
      pulled: () => pulled,
      iterable: {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              pulled++;
              return await Promise.resolve({ done: pulled > 3, value: pulled });
            },
          };
        },
      },
    };
  }

  it('pulls the next value of an async iterable after the chunk is accepted', async () => {
    const source = countingSource();
    const { releases } = serializeHeld({ items: source.iterable });
    await tick();
    expect(source.pulled()).toBe(1);
    // Release the root chunk and the first item.
    for (const release of releases.splice(0)) {
      release();
    }
    await tick();
    expect(source.pulled()).toBe(2);
  });

  it('pulls the next value of a plugin stream source after the chunk is accepted', async () => {
    class Feed {
      constructor(public source: AsyncIterable<number>) {}
    }
    const FeedPlugin = createPlugin<Feed, { s: SerovalNode }, { values: Stream<number> }>({
      tag: 'test-feed',
      test: (value) => value instanceof Feed,
      parse: {
        sync: (_value, ctx) => ({ s: ctx.parse(0) }),
        async: async (_value, ctx) => ({ s: await ctx.parse(0) }),
        stream: (_value, ctx) => ({ s: ctx.parse(0) }),
      },
      serialize: () => '0',
      deserialize: () => new Feed(countingSource().iterable),
      binary: {
        serialize: (value, ctx) => ({ values: ctx.streamSource(value.source) }),
        deserialize: () => new Feed(countingSource().iterable),
      },
    });
    const source = countingSource();
    const { releases } = serializeHeld(new Feed(source.iterable), [FeedPlugin]);
    await tick();
    expect(source.pulled()).toBe(1);
    for (const release of releases.splice(0)) {
      release();
    }
    await tick();
    expect(source.pulled()).toBe(2);
  });

  it('returns the iterator when serialization stops', async () => {
    let returned = 0;
    const iterable: AsyncIterable<number> = {
      [Symbol.asyncIterator]() {
        return {
          next: async () => await Promise.resolve({ done: false, value: 1 }),
          async return() {
            returned++;
            return await Promise.resolve({ done: true, value: undefined });
          },
        };
      },
    };
    const abort = binary.serialize(
      { items: iterable },
      {
        refs: new Map(),
        // Chunks are never accepted, so the source is not drained.
        onSerialize: async () => {
          await new Promise<void>(() => {
            // Never accepted.
          });
        },
        onDone() {},
        onError() {},
      },
    );
    await tick();
    abort();
    await tick();
    expect(returned).toBe(1);
  });

  async function run(value: unknown): Promise<{ error?: unknown; done: boolean; chunks: number }> {
    return await new Promise((resolve) => {
      let chunks = 0;
      let error: unknown;
      binary.serialize(value, {
        refs: new Map(),
        onSerialize() {
          chunks++;
        },
        onDone() {
          resolve({ error, done: true, chunks });
        },
        onError(failure) {
          error = failure;
          // A failure at the end leaves onDone uncalled, so settle here too.
          setTimeout(() => {
            resolve({ error, done: false, chunks });
          }, 10);
        },
      });
    });
  }

  it('sends a next that throws synchronously as the end of the stream', async () => {
    const failure = new Error('sync next');
    const iterable = {
      [Symbol.asyncIterator]: () => ({
        next(): never {
          throw failure;
        },
      }),
    };
    const { value } = await roundtrip<{ items: AsyncIterable<number> }>({ items: iterable });
    const iterator = value.items[Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toThrow(failure.message);
  });

  it('accepts a next that returns a result that is not a promise', async () => {
    let i = 0;
    const iterable = {
      [Symbol.asyncIterator]: () => ({
        next: (): IteratorResult<number> =>
          i < 2 ? { done: false, value: ++i } : { done: true, value: undefined },
      }),
    };
    const { value } = await roundtrip<{ items: AsyncIterable<number> }>({ items: iterable });
    const received: number[] = [];
    for await (const item of value.items) {
      received.push(item);
    }
    expect(received).toEqual([1, 2]);
  });

  // As in the JSON stream mode, a value that cannot be sent stops the source.
  it('stops the source after a value that cannot be serialized', async () => {
    let returned = 0;
    const values = [1, Symbol('local'), 3];
    let i = 0;
    const iterable = {
      [Symbol.asyncIterator]: () => ({
        next: async (): Promise<IteratorResult<unknown>> =>
          await Promise.resolve(
            i < values.length
              ? { done: false, value: values[i++] }
              : { done: true, value: undefined },
          ),
        async return(): Promise<IteratorResult<unknown>> {
          returned++;
          return await Promise.resolve({ done: true, value: undefined });
        },
      }),
    };
    const result = await run({ items: iterable });
    expect(result.error).toBeInstanceOf(Error);
    expect(i).toBe(2);
    expect(returned).toBe(1);
  });
});
