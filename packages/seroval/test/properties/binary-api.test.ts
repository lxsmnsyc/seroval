import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as binary from '../../src/binary';
import {
  SerovalAbortedError,
  type SerovalNode,
  SerovalUnsupportedTypeError,
  type Stream,
  createPlugin,
  createStream,
} from '../../src';
import { FUZZ_PARAMETERS, binaryArb, valueArb } from './arbitraries';
import { type AsyncRoot, asyncRootArb, buildAsyncValue, findAsyncDifference } from './async-values';
import { cutsArb, decode, encode, settleWithin, split } from './binary';
import findDifference from './compare';

// The binary entry point's own API: sessions that take pushed bytes, abort
// signals, the pending count, plugin stream sources and size limits.

let unhandled: unknown[] = [];

function recordUnhandled(reason: unknown): void {
  unhandled.push(reason);
}

beforeAll(() => {
  process.on('unhandledRejection', recordUnhandled);
});

afterAll(() => {
  process.off('unhandledRejection', recordUnhandled);
});

async function expectNoUnhandled(): Promise<void> {
  // Let rejections that nothing handles reach `unhandledRejection`.
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  if (unhandled.length > 0) {
    throw new Error(`left an unhandled rejection: ${String(unhandled[0])}`, {
      cause: unhandled[0],
    });
  }
}

function expectSame(actual: unknown, expected: unknown): void {
  const difference = findDifference(actual, expected);
  if (difference) {
    throw new Error(`the decoded value differs at ${difference}`);
  }
}

function getPending(result: object): unknown {
  return 'pending' in result ? result.pending : undefined;
}

function rethrow(error: unknown): never {
  throw error;
}

describe('binary session', () => {
  it('decodes the pushed chunks', async () => {
    await fc.assert(
      fc.asyncProperty(valueArb, cutsArb, async (value, cuts) => {
        const bytes = await encode(value);
        const session = binary.createDeserializer({ onError: rethrow });
        const payload = session.open<unknown>();
        for (const chunk of split(bytes, cuts)) {
          payload.push(chunk);
        }
        payload.end();
        const result = await settleWithin(payload.result, 'the payload');
        expectSame(result.value, value);
        expect(payload.pending).toBe(0);
        expect(session.pending).toBe(0);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('shares references between payloads', async () => {
    await fc.assert(
      fc.asyncProperty(valueArb, valueArb, cutsArb, async (first, second, cuts) => {
        // One `refs` map for both payloads, as a session expects.
        const refs = new Map<unknown, number>();
        const chunks: Uint8Array[][] = [];
        for (const value of [first, second]) {
          const parts: Uint8Array[] = [];
          await settleWithin(
            new Promise<void>((resolve, reject) => {
              binary.serialize(value, {
                refs,
                onSerialize(bytes) {
                  parts.push(bytes.slice());
                },
                onDone: resolve,
                onError: reject,
              });
            }),
            'serialize',
          );
          chunks.push(parts);
        }
        const session = binary.createDeserializer({ onError: rethrow });
        const decoded: unknown[] = [];
        for (const parts of chunks) {
          const payload = session.open<unknown>();
          for (const part of parts) {
            for (const piece of split(part, cuts)) {
              payload.push(piece);
            }
          }
          payload.end();
          decoded.push((await settleWithin(payload.result, 'the payload')).value);
        }
        expectSame(decoded[0], first);
        expectSame(decoded[1], second);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('rejects an aborted payload and every open promise', async () => {
    unhandled = [];
    await fc.assert(
      fc.asyncProperty(asyncRootArb, fc.nat(), async (root, at) => {
        const bytes = await encode(buildAsyncValue(root));
        const session = binary.createDeserializer({ onError() {} });
        const payload = session.open<unknown>();
        const chunks = split(bytes, [(at % 100) / 100]);
        for (const chunk of chunks.slice(0, 1)) {
          payload.push(chunk);
        }
        const reason = new Error('stopped');
        session.abort(reason);
        expect(session.pending).toBe(0);
        // Either the root was decoded before the abort, or it rejects with the reason.
        await payload.result.then(
          () => undefined,
          (error: unknown) => {
            expect(error).toBe(reason);
          },
        );
        expect(() => session.open()).toThrow(SerovalAbortedError);
        await expectNoUnhandled();
      }),
      FUZZ_PARAMETERS,
    );
  });
});

class Late {
  readonly late = true;
}

// A value whose plugin fails after the payload was aborted.
const LatePlugin = createPlugin<Late, { s: SerovalNode }, Record<string, never>>({
  tag: 'properties-late',
  test: (value) => value instanceof Late,
  parse: {
    sync: (_value, ctx) => ({ s: ctx.parse(0) }),
    async: async (_value, ctx) => ({ s: await ctx.parse(0) }),
    stream: (_value, ctx) => ({ s: ctx.parse(0) }),
  },
  serialize: () => '0',
  deserialize: () => new Late(),
  binary: {
    serialize: () => ({}),
    deserialize: async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      throw new Error('late failure');
    },
  },
});

describe('binary session with a late failure', () => {
  it('does not report an error after the payload was aborted', async () => {
    unhandled = [];
    const reported: unknown[] = [];
    const bytes = await encode({ promise: Promise.resolve(new Late()) }, { plugins: [LatePlugin] });
    const session = binary.createDeserializer({
      plugins: [LatePlugin],
      onError(error) {
        reported.push(error);
      },
    });
    const payload = session.open<unknown>();
    payload.push(bytes);
    // The plugin is still decoding when the payload stops.
    payload.abort(new Error('stopped'));
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(reported).toHaveLength(0);
    await expectNoUnhandled();
  });
});

describe('binary deserialize', () => {
  it('rejects with the reason of a signal that is already aborted', async () => {
    unhandled = [];
    await fc.assert(
      fc.asyncProperty(valueArb, async (value) => {
        const bytes = await encode(value);
        const reason = new Error('stopped');
        const controller = new AbortController();
        controller.abort(reason);
        await expect(
          settleWithin(decode([bytes], { signal: controller.signal, onError() {} }), 'decode'),
        ).rejects.toBe(reason);
        await expectNoUnhandled();
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('stops decoding when a signal aborts', async () => {
    unhandled = [];
    await fc.assert(
      fc.asyncProperty(valueArb, async (value) => {
        const bytes = await encode(value);
        const reason = new Error('stopped');
        const controller = new AbortController();
        // The bytes only arrive after the signal aborted.
        const decoding = binary.deserialize<unknown>({
          signal: controller.signal,
          onError() {},
          read: async () => {
            controller.abort(reason);
            return await Promise.resolve(bytes);
          },
        });
        await expect(settleWithin(decoding, 'decode')).rejects.toBe(reason);
        await expectNoUnhandled();
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('decodes with a signal that never aborts', async () => {
    await fc.assert(
      fc.asyncProperty(valueArb, cutsArb, async (value, cuts) => {
        const bytes = await encode(value);
        const controller = new AbortController();
        const result = await settleWithin(
          decode(split(bytes, cuts), { signal: controller.signal, onError: rethrow }),
          'decode',
        );
        expectSame(result.value, value);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('leaves nothing pending once every promise and stream settled', async () => {
    await fc.assert(
      fc.asyncProperty(asyncRootArb, cutsArb, async (root: AsyncRoot, cuts) => {
        const bytes = await encode(buildAsyncValue(root));
        const result = await settleWithin(
          decode(split(bytes, cuts), { onError: rethrow }),
          'deserialize',
        );
        const difference = await settleWithin(findAsyncDifference(result.value, root), 'check');
        if (difference) {
          throw new Error(`the decoded value differs at ${difference}`);
        }
        // Everything was read to its end, so nothing can still be open.
        await new Promise((resolve) => {
          setTimeout(resolve, 0);
        });
        expect(getPending(result)).toBe(0);
      }),
      FUZZ_PARAMETERS,
    );
  });
});

class Feed {
  constructor(public readonly source: AsyncIterable<unknown>) {}
}

interface FeedData {
  values: Stream<unknown>;
}

const FeedPlugin = createPlugin<Feed, { s: SerovalNode }, FeedData>({
  tag: 'properties-feed',
  test: (value) => value instanceof Feed,
  parse: {
    sync: (_value, ctx) => ({ s: ctx.parse(0) }),
    async: async (_value, ctx) => ({ s: await ctx.parse(0) }),
    stream: (_value, ctx) => ({ s: ctx.parse(0) }),
  },
  serialize: () => '0',
  deserialize: () => new Feed(collectable(createStream())),
  binary: {
    serialize: (value, ctx) => ({ values: ctx.streamSource(value.source) }),
    deserialize: (data) => new Feed(collectable(data.values)),
  },
});

// Reads the decoded stream as an async iterable of its values, then its end.
function collectable(stream: Stream<unknown>): AsyncIterable<unknown> {
  return {
    async *[Symbol.asyncIterator](): AsyncGenerator {
      const events: { type: 'next' | 'return' | 'throw'; value: unknown }[] = [];
      const waiters: (() => void)[] = [];
      function push(type: 'next' | 'return' | 'throw', value: unknown): void {
        events.push({ type, value });
        waiters.shift()?.();
      }
      async function waitForEvent(): Promise<void> {
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
        });
      }
      stream.on({
        next: (value) => {
          push('next', value);
        },
        return: (value) => {
          push('return', value);
        },
        throw: (value) => {
          push('throw', value);
        },
      });
      for (;;) {
        const event = events.shift();
        if (!event) {
          await waitForEvent();
          continue;
        }
        if (event.type === 'throw') {
          throw new Error('the source failed', { cause: event.value });
        }
        if (event.type === 'return') {
          return;
        }
        yield event.value;
      }
    },
  };
}

async function readAll(
  source: AsyncIterable<unknown>,
): Promise<{ items: unknown[]; error?: { value: unknown } }> {
  const items: unknown[] = [];
  try {
    for await (const item of source) {
      items.push(item);
    }
  } catch (error) {
    return { items, error: { value: error } };
  }
  return { items };
}

describe('binary plugin stream source', () => {
  const itemsArb = fc.array(
    valueArb.filter((value) => typeof value !== 'object' || value === null),
    { maxLength: 5 },
  );

  it('sends the values of an async iterable, and the error that ends it', async () => {
    await fc.assert(
      fc.asyncProperty(
        itemsArb,
        fc.option(fc.string({ maxLength: 8 }), { nil: undefined }),
        cutsArb,
        async (items, failure, cuts) => {
          async function* generate(): AsyncGenerator {
            for (const item of items) {
              yield await Promise.resolve(item);
            }
            if (failure !== undefined) {
              throw new Error(failure);
            }
          }
          const bytes = await encode(new Feed({ [Symbol.asyncIterator]: generate }), {
            plugins: [FeedPlugin],
          });
          const result = await settleWithin(
            decode<Feed>(split(bytes, cuts), { onError: rethrow, plugins: [FeedPlugin] }),
            'deserialize',
          );
          const read = await settleWithin(readAll(result.value.source), 'read');
          expectSame(read.items, items);
          if (failure === undefined) {
            expect(read.error).toBeUndefined();
          } else {
            const thrown = read.error?.value;
            expect(thrown).toBeInstanceOf(Error);
            const cause = thrown instanceof Error ? thrown.cause : undefined;
            expect(cause).toBeInstanceOf(Error);
            expect(cause instanceof Error ? cause.message : undefined).toBe(failure);
          }
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('stops the source and reports the error for a value it cannot send', async () => {
    unhandled = [];
    await fc.assert(
      fc.asyncProperty(itemsArb, async (items) => {
        let returned = 0;
        const source: AsyncIterable<unknown> = {
          [Symbol.asyncIterator]() {
            let index = 0;
            return {
              next: async () => {
                await Promise.resolve();
                if (index < items.length) {
                  return { done: false, value: items[index++] };
                }
                // A function that was never registered cannot be sent.
                return { done: false, value: () => 1 };
              },
              return: async () => {
                returned++;
                return await Promise.resolve({ done: true, value: undefined });
              },
            };
          },
        };
        const error = await settleWithin(
          new Promise<unknown>((resolve) => {
            binary.serialize(new Feed(source), {
              refs: new Map(),
              plugins: [FeedPlugin],
              onSerialize() {},
              onDone() {
                resolve(undefined);
              },
              onError: resolve,
            });
          }),
          'serialize',
        );
        expect(error).toBeInstanceOf(SerovalUnsupportedTypeError);
        // The source is returned once, in a later microtask.
        await new Promise((resolve) => {
          setTimeout(resolve, 0);
        });
        expect(returned).toBe(1);
        await expectNoUnhandled();
      }),
      FUZZ_PARAMETERS,
    );
  });
});

describe('compact array buffer views', () => {
  it('sends only the bytes of each view', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(binaryArb, { maxLength: 4 }), cutsArb, async (views, cuts) => {
        const bytes = await encode(views, { compactArrayBufferViews: true });
        const result = await settleWithin(
          decode<unknown[]>(split(bytes, cuts), { onError: rethrow }),
          'deserialize',
        );
        expect(result.value).toHaveLength(views.length);
        for (let i = 0; i < views.length; i++) {
          const original = views[i];
          const decoded = result.value[i];
          if (!ArrayBuffer.isView(original) || !ArrayBuffer.isView(decoded)) {
            // A whole buffer is not a view, and keeps its bytes.
            expectSame(decoded, original);
            continue;
          }
          expect(Object.getPrototypeOf(decoded)).toBe(Object.getPrototypeOf(original));
          expect(decoded.byteOffset).toBe(0);
          expect(decoded.byteLength).toBe(original.byteLength);
          expect(new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength)).toEqual(
            new Uint8Array(original.buffer, original.byteOffset, original.byteLength),
          );
        }
      }),
      FUZZ_PARAMETERS,
    );
  });
});

describe('binary size limit', () => {
  const lengthArb = fc.integer({ min: 1_000_001, max: 2 ** 31 });
  const viewArb = fc.oneof(
    fc.constantFrom(Uint8Array, Float64Array, Int16Array).map((View) => new View(1)),
    fc.constant(null).map(() => new BigInt64Array(1)),
    fc.constant(null).map(() => new DataView(new ArrayBuffer(1))),
  );

  it('refuses a typed array or DataView longer than the limit', async () => {
    await fc.assert(
      fc.asyncProperty(viewArb, lengthArb, async (view, length) => {
        // An own property that claims a size, so no memory is allocated.
        Object.defineProperty(view, view instanceof DataView ? 'byteLength' : 'length', {
          value: length,
        });
        await expect(encode(view)).rejects.toBeInstanceOf(SerovalUnsupportedTypeError);
      }),
      FUZZ_PARAMETERS,
    );
  });
});
