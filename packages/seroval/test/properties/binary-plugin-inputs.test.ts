// oxlint-disable no-unsafe-type-assertion -- The test plugins read their own payloads back.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { SerovalBinaryWorkLimitError, createPlugin, createStream } from '../../src';
import * as binary from '../../src/binary';
import { FUZZ_PARAMETERS } from './arbitraries';
import { decode, encode } from './binary';
import { settleWithin } from './helpers';

// Many plugin values can share one large value. However they reach it, the
// bytes that plugins get again must stay within a limit that grows with the
// input.

const REPEATED_BYTES_PER_BYTE = 64;
const FREE_REPEATED_BYTES = 64 * 1024 * 1024;
const SIZE = 1_000_000;

const ROOT = 1;
const STRING = 4;
const BIGINT = 5;
const WK_SYMBOL = 6;
const OBJECT_ASSIGN = 7;
const ARRAY_ASSIGN = 8;
const ARRAY = 10;
const STREAM = 11;
const STREAM_NEXT = 12;
const STREAM_RETURN = 14;
const PLUGIN = 17;
const OBJECT = 18;
const ERROR = 21;
const BOXED = 22;
const ARRAY_BUFFER = 23;
const TYPED_ARRAY = 24;
const BIGINT_TYPED_ARRAY = 25;
const DATA_VIEW = 26;
const PROMISE = 31;
const PROMISE_SUCCESS = 32;
const PROMISE_FAILURE = 33;
const REGEXP = 34;
const AGGREGATE_ERROR = 35;
const ASYNC_ITERATOR = 37;
const PENDING = 38;

const UINT8_TAG = 4;
const BIGINT64_TAG = 1;
const ASYNC_ITERATOR_TAG = 0;

class Writer {
  private readonly parts: Uint8Array[] = [Uint8Array.of(0, 1)];
  private lastId = 0;

  id(): number {
    this.lastId++;
    return this.lastId;
  }

  current(): number {
    return this.lastId;
  }

  node(type: number, ...fields: number[]): this {
    this.parts.push(Uint8Array.of(type));
    for (const field of fields) {
      this.uint(field);
    }
    return this;
  }

  byte(value: number): this {
    this.parts.push(Uint8Array.of(value));
    return this;
  }

  uint(value: number): this {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value, true);
    this.parts.push(bytes);
    return this;
  }

  raw(bytes: Uint8Array): this {
    this.parts.push(bytes);
    return this;
  }

  string(value: string): number {
    const id = this.id();
    const encoded = new TextEncoder().encode(value);
    this.node(STRING, id, encoded.length).raw(encoded);
    return id;
  }

  buffer(): number {
    const id = this.id();
    this.node(ARRAY_BUFFER, id, SIZE).raw(new Uint8Array(SIZE));
    return id;
  }

  object(key: number, value: number): number {
    const id = this.id();
    this.node(OBJECT, id).node(OBJECT_ASSIGN, id, key, value).node(PENDING, id, 1);
    return id;
  }

  bytes(): Uint8Array {
    let length = 0;
    for (const part of this.parts) {
      length += part.length;
    }
    const result = new Uint8Array(length);
    let offset = 0;
    for (const part of this.parts) {
      result.set(part, offset);
      offset += part.length;
    }
    return result;
  }
}

// Writes the large part once, and returns a function that writes a value that
// holds it.
const LARGE_VALUES: Record<string, (w: Writer) => () => number> = {
  string: (w) => {
    const text = w.string('a'.repeat(SIZE));
    return () => text;
  },
  bigint: (w) => {
    const id = w.id();
    w.node(BIGINT, id, SIZE).raw(new Uint8Array(SIZE).fill(1));
    return () => id;
  },
  boxed: (w) => {
    const text = w.string('a'.repeat(SIZE));
    return () => {
      const id = w.id();
      w.node(BOXED, id, text);
      return id;
    };
  },
  key: (w) => {
    const text = w.string('a'.repeat(SIZE));
    const empty = w.string('');
    return () => w.object(text, empty);
  },
  error: (w) => {
    const text = w.string('a'.repeat(SIZE));
    return () => {
      const id = w.id();
      w.node(ERROR, id).byte(0).uint(text).node(PENDING, id, 0);
      return id;
    };
  },
  aggregateError: (w) => {
    const text = w.string('a'.repeat(SIZE));
    return () => {
      const id = w.id();
      w.node(AGGREGATE_ERROR, id, text).node(PENDING, id, 0);
      return id;
    };
  },
  buffer: (w) => {
    const buffer = w.buffer();
    return () => buffer;
  },
  typedArray: (w) => {
    const buffer = w.buffer();
    return () => {
      const id = w.id();
      w.node(TYPED_ARRAY, id).byte(UINT8_TAG).uint(buffer).uint(0).uint(SIZE);
      return id;
    };
  },
  bigintTypedArray: (w) => {
    const buffer = w.buffer();
    return () => {
      const id = w.id();
      w.node(BIGINT_TYPED_ARRAY, id)
        .byte(BIGINT64_TAG)
        .uint(buffer)
        .uint(0)
        .uint(SIZE / 8);
      return id;
    };
  },
  dataView: (w) => {
    const buffer = w.buffer();
    return () => {
      const id = w.id();
      w.node(DATA_VIEW, id, buffer, 0, SIZE);
      return id;
    };
  },
};

type Delivery = 'plain' | 'promise' | 'rejection' | 'chain' | 'stream' | 'iterable';

interface Sharing {
  kind: string;
  delivery: Delivery;
  // One value, promise or stream for every plugin value, or one for each.
  sharedValue: boolean;
  sharedSource: boolean;
  sharedPayload: boolean;
  // The promise settles or the stream sends before any plugin has it, once a
  // few do, or once all do.
  timing: 'early' | 'middle' | 'late';
  // The plugins get what another plugin built.
  nested: boolean;
}

const COUNT = 400;
// Few enough to stay within the limit.
const MIDDLE = 3;

function buildPayload(options: Sharing): { chunks: Uint8Array[]; length: number } {
  const w = new Writer();
  const readerTag = w.string('test/reader');
  const passTag = w.string('test/pass');
  const key = w.string('value');
  const asyncIteratorKey = w.id();
  w.node(WK_SYMBOL, asyncIteratorKey).byte(ASYNC_ITERATOR_TAG);
  const createValue = LARGE_VALUES[options.kind](w);
  const after: (() => void)[] = [];

  function createShared(shared: boolean, create: () => number): () => number {
    let known: number | undefined;
    return () => {
      if (known === undefined || !shared) {
        known = create();
      }
      return known;
    };
  }

  function wrapPass(value: number): number {
    if (!options.nested) {
      return value;
    }
    const id = w.id();
    w.node(PLUGIN, id, passTag, value);
    return id;
  }

  const getValue = createShared(options.sharedValue, () => wrapPass(createValue()));
  const getSource = createShared(options.sharedSource, () => {
    if (options.delivery === 'plain') {
      return getValue();
    }
    const id = w.id();
    const value = getValue();
    let source = id;
    let deliver: () => void;
    if (options.delivery === 'stream' || options.delivery === 'iterable') {
      w.node(STREAM, id).byte(0);
      if (options.delivery === 'iterable') {
        const iterator = w.id();
        w.node(ASYNC_ITERATOR, iterator, id);
        source = w.object(asyncIteratorKey, iterator);
      }
      deliver = () => {
        w.node(STREAM_NEXT, id, value).node(STREAM_RETURN, id, key);
      };
    } else if (options.delivery === 'chain') {
      // A promise of an object that holds a promise of the value.
      const inner = w.id();
      w.node(PROMISE, id).node(PROMISE, inner);
      const holder = w.object(key, inner);
      deliver = () => {
        w.node(PROMISE_SUCCESS, id, holder).node(PROMISE_SUCCESS, inner, value);
      };
    } else {
      const type = options.delivery === 'promise' ? PROMISE_SUCCESS : PROMISE_FAILURE;
      w.node(PROMISE, id);
      deliver = () => {
        w.node(type, id, value);
      };
    }
    if (options.timing === 'early') {
      deliver();
    } else {
      after.push(deliver);
    }
    return source;
  });
  const getPayload = createShared(options.sharedPayload, () => w.object(key, getSource()));

  const cuts: number[] = [];
  function cut(): void {
    cuts.push(w.bytes().length);
  }
  function deliverAll(): void {
    cut();
    for (const deliver of after.splice(0)) {
      deliver();
    }
    cut();
  }
  for (let i = 0; i < COUNT; i++) {
    const payload = getPayload();
    w.node(PLUGIN, w.id(), readerTag, payload);
    if (i === MIDDLE && options.timing === 'middle') {
      deliverAll();
    }
  }
  w.node(ROOT, key);
  deliverAll();
  const all = w.bytes();
  const chunks: Uint8Array[] = [];
  let start = 0;
  for (const end of cuts) {
    chunks.push(all.subarray(start, end));
    start = end;
  }
  return { chunks, length: all.length };
}

function readSize(value: unknown): number {
  if (typeof value === 'string') {
    return value.length;
  }
  if (typeof value === 'bigint') {
    return SIZE;
  }
  if (value instanceof String) {
    return value.length;
  }
  if (value instanceof RegExp) {
    return value.source.length;
  }
  if (value instanceof Error) {
    return value.message.length;
  }
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return value.byteLength;
  }
  let size = 0;
  if (typeof value === 'object' && value !== null) {
    for (const key of Object.keys(value)) {
      size += key.length;
    }
  }
  return size;
}

const PassPlugin = createPlugin<object, never, unknown>({
  tag: 'test/pass',
  test: () => false,
  parse: {},
  serialize: () => '',
  deserialize: () => undefined as never,
  binary: { serialize: () => undefined, deserialize: (data) => data as object },
});

async function waitForTasks(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  }
}

async function measureReceived(
  chunks: Uint8Array[],
): Promise<{ received: number; limited: boolean }> {
  let received = 0;
  let limited = false;
  function receive(value: unknown): void {
    if (typeof value !== 'object' || value === null) {
      received += readSize(value);
    } else if (value instanceof Promise) {
      value.then(receive, receive);
    } else if ('on' in value) {
      (value as { on(listener: object): void }).on({ next: receive, throw() {}, return() {} });
    } else if (Symbol.asyncIterator in value) {
      receiveAll(value as AsyncIterable<unknown>).catch(() => {});
    } else if (Array.isArray(value)) {
      for (const item of value) {
        receive(item);
      }
    } else if ('value' in value) {
      receive(value.value);
      // The decoder rejects a promise with its own error at the limit.
    } else if (!(value instanceof SerovalBinaryWorkLimitError)) {
      received += readSize(value);
    }
  }
  async function receiveAll(values: AsyncIterable<unknown>): Promise<void> {
    for await (const value of values) {
      receive(value);
    }
  }
  const ReaderPlugin = createPlugin<object, never, { value: unknown }>({
    tag: 'test/reader',
    test: () => false,
    parse: {},
    serialize: () => '',
    deserialize: () => undefined as never,
    binary: {
      serialize: () => ({ value: undefined }),
      deserialize(data) {
        receive(data.value);
        return {};
      },
    },
  });
  const session = binary.createDeserializer({
    plugins: [ReaderPlugin, PassPlugin],
    onError() {},
  });
  function acceptLimit(error: unknown): void {
    expect(error).toBeInstanceOf(SerovalBinaryWorkLimitError);
    limited = true;
  }
  const payload = session.open({ onError: acceptLimit });
  payload.result.catch(() => {});
  for (const chunk of chunks) {
    try {
      payload.push(chunk);
    } catch (error) {
      acceptLimit(error);
    }
    await waitForTasks();
  }
  payload.end();
  await waitForTasks();
  return { received, limited };
}

const sharingArbitrary: fc.Arbitrary<Sharing> = fc.record({
  kind: fc.constantFrom(...Object.keys(LARGE_VALUES)),
  delivery: fc.constantFrom<Delivery>(
    'plain',
    'promise',
    'rejection',
    'chain',
    'stream',
    'iterable',
  ),
  sharedValue: fc.boolean(),
  sharedSource: fc.boolean(),
  sharedPayload: fc.boolean(),
  timing: fc.constantFrom('early', 'middle', 'late'),
  // What a plugin builds is opaque, except for strings, buffers and errors.
  nested: fc.boolean(),
});

function isMeasured({ kind, nested }: Sharing): boolean {
  return !nested || (kind !== 'key' && kind !== 'boxed' && kind !== 'bigint');
}

class Outer {
  constructor(public inner: unknown) {}
}

class Inner {
  constructor(public value: unknown) {}
}

class View {
  constructor(public bytes: Uint8Array) {}
}

describe('bytes that binary plugins get again', () => {
  it('stay within the limit however plugin values share them', { timeout: 120_000 }, async () => {
    await fc.assert(
      fc.asyncProperty(sharingArbitrary.filter(isMeasured), async (sharing) => {
        const { chunks, length } = buildPayload(sharing);
        const { received, limited } = await measureReceived(chunks);
        // One promise that every plugin value holds passes the limit at once.
        expect(limited || received >= SIZE).toBe(true);
        // The first plugin value may get the large part as a key and a value.
        expect(received).toBeLessThanOrEqual(
          length * REPEATED_BYTES_PER_BYTE + FREE_REPEATED_BYTES + SIZE * 2,
        );
      }),
      FUZZ_PARAMETERS,
    );
  });

  it.each(Object.keys(LARGE_VALUES))('stay within the limit for a shared %s', async (kind) => {
    const { chunks, length } = buildPayload({
      kind,
      delivery: 'plain',
      sharedValue: true,
      sharedSource: true,
      sharedPayload: false,
      timing: 'early',
      nested: false,
    });
    const { received } = await measureReceived(chunks);
    expect(received).toBeLessThanOrEqual(
      length * REPEATED_BYTES_PER_BYTE + FREE_REPEATED_BYTES + SIZE * 2,
    );
  });

  it('stay within the limit for a shared RegExp', async () => {
    const w = new Writer();
    const tag = w.string('test/reader');
    const size = 20_000;
    const pattern = w.string('a'.repeat(size));
    const empty = w.string('');
    const id = w.id();
    w.node(REGEXP, id, pattern, empty);
    for (let i = 0; i < 8_000; i++) {
      w.node(PLUGIN, w.id(), tag, w.object(w.string('value'), id));
    }
    w.node(ROOT, empty);
    const bytes = w.bytes();
    const { received } = await measureReceived([bytes]);
    expect(received).toBeLessThanOrEqual(
      bytes.length * REPEATED_BYTES_PER_BYTE + FREE_REPEATED_BYTES + size,
    );
  });

  it.each(['array', 'errors', 'objects', 'promises', 'same error'])(
    'stay within the limit when one payload names a long string many times: %s',
    async (shape) => {
      const w = new Writer();
      const tag = w.string('test/reader');
      const key = w.string('value');
      const text = w.string('a'.repeat(SIZE));
      const items: number[] = [];
      for (let i = 0; i < COUNT; i++) {
        if (shape === 'errors') {
          const id = w.id();
          w.node(ERROR, id).byte(0).uint(text).node(PENDING, id, 0);
          items.push(id);
        } else if (shape === 'same error') {
          if (i === 0) {
            w.node(ERROR, w.id()).byte(0);
            const id = w.current();
            w.uint(text).node(PENDING, id, 0);
          }
          items.push(items[0] ?? w.current());
        } else if (shape === 'promises') {
          const id = w.id();
          w.node(PROMISE, id).node(PROMISE_SUCCESS, id, text);
          items.push(id);
        } else {
          items.push(shape === 'array' ? text : w.object(key, text));
        }
      }
      const list = w.id();
      w.node(ARRAY, list, COUNT);
      for (const [index, item] of items.entries()) {
        w.node(ARRAY_ASSIGN, list, index, item);
      }
      w.node(PENDING, list, COUNT);
      w.node(PLUGIN, w.id(), tag, w.object(key, list)).node(ROOT, key);
      const bytes = w.bytes();
      const { received } = await measureReceived([bytes]);
      expect(received).toBeLessThanOrEqual(
        bytes.length * REPEATED_BYTES_PER_BYTE + FREE_REPEATED_BYTES + SIZE,
      );
    },
  );

  it('count a stream event that was first sent before its value existed', async () => {
    const w = new Writer();
    const tag = w.string('test/pass');
    const text = w.string('a'.repeat(SIZE));
    const stream = w.id();
    w.node(STREAM, stream).byte(0);
    w.node(PLUGIN, w.id(), tag, stream).node(ROOT, w.current());
    const cut = w.bytes().length;
    // The first event names an id that is declared right after it.
    const late = w.id();
    w.node(STREAM_NEXT, stream, late);
    w.node(ARRAY, late, COUNT);
    for (let i = 0; i < COUNT; i++) {
      w.node(ARRAY_ASSIGN, late, i, text);
    }
    w.node(PENDING, late, COUNT);
    w.node(STREAM_NEXT, stream, late);
    const bytes = w.bytes();
    const chunks = [bytes.subarray(0, cut), bytes.subarray(cut)];
    const errors: unknown[] = [];
    function collect(error: unknown): void {
      errors.push(error);
    }
    await binary
      .deserialize({
        plugins: [PassPlugin],
        async read() {
          // The plugin gets its stream before the events arrive.
          await waitForTasks();
          return chunks.shift();
        },
        onError: collect,
      })
      .catch(collect);
    await waitForTasks();
    let limited = false;
    for (const error of errors) {
      limited ||= error instanceof SerovalBinaryWorkLimitError;
    }
    expect(limited).toBe(true);
  });

  it.each([false, true])(
    'end a stream whose last event passes the limit, queued: %s',
    async (queued) => {
      const w = new Writer();
      const passTag = w.string('test/pass');
      const streams: number[] = [];
      for (let i = 0; i < COUNT; i++) {
        const id = w.id();
        w.node(STREAM, id).byte(0);
        w.node(PLUGIN, w.id(), passTag, id);
        streams.push(id);
      }
      w.node(ROOT, streams[COUNT - 1]);
      const text = w.string('a'.repeat(SIZE));
      const start = w.bytes().length;
      for (const id of streams) {
        if (queued) {
          // Later events wait behind a plugin value that is still being built.
          const value = w.id();
          w.node(PLUGIN, value, passTag, w.object(passTag, passTag)).node(STREAM_NEXT, id, value);
        }
        w.node(STREAM_RETURN, id, text);
      }
      const bytes = w.bytes();
      const chunks = [bytes.subarray(0, start), bytes.subarray(start)];
      const errors: unknown[] = [];
      const { value } = await binary.deserialize<{ on(listener: object): void }>({
        plugins: [PassPlugin],
        async read() {
          // The plugins get their streams before the events arrive.
          await waitForTasks();
          return chunks.shift();
        },
        onError(error) {
          errors.push(error);
        },
      });
      const ended = await settleWithin(
        new Promise((resolve) => {
          value.on({ next() {}, throw: resolve, return: resolve });
        }),
        'stream',
      );
      expect(ended).toBeInstanceOf(SerovalBinaryWorkLimitError);
      expect(errors).not.toEqual([]);
    },
  );

  it('hand over nothing more once a promise passed the limit', async () => {
    const streams = 300;
    const w = new Writer();
    const tag = w.string('test/pass');
    const text = w.string('a'.repeat(SIZE));
    const first = w.id();
    w.node(STREAM, first).byte(0);
    const promise = w.id();
    w.node(PROMISE, promise);
    const options = w.id();
    w.node(ARRAY, options, 2);
    w.node(ARRAY_ASSIGN, options, 0, first).node(ARRAY_ASSIGN, options, 1, promise);
    w.node(PENDING, options, 2);
    w.node(PLUGIN, w.id(), tag, options).node(ROOT, w.current());
    const later: number[] = [];
    for (let i = 0; i < streams; i++) {
      later.push(w.id());
      w.node(STREAM, w.current()).byte(0);
    }
    // The promise passes the limit with a value that also names the streams.
    const value = w.id();
    w.node(ARRAY, value, streams + COUNT);
    for (let i = 0; i < streams; i++) {
      w.node(ARRAY_ASSIGN, value, i, later[i]);
    }
    for (let i = 0; i < COUNT; i++) {
      w.node(ARRAY_ASSIGN, value, streams + i, text);
    }
    w.node(PENDING, value, streams + COUNT).node(PROMISE_SUCCESS, promise, value);
    const cut = w.bytes().length;
    // More input raises the limit again. Then the streams send the text.
    w.string('b'.repeat(SIZE));
    for (const stream of later) {
      w.node(STREAM_NEXT, first, stream);
    }
    for (const stream of later) {
      w.node(STREAM_NEXT, stream, text);
    }
    const bytes = w.bytes();
    let received = 0;
    function receive(item: unknown): void {
      if (typeof item === 'string') {
        received += item.length;
      } else if (Array.isArray(item)) {
        for (const entry of item) {
          receive(entry);
        }
      } else if (item instanceof Promise) {
        item.then(receive, () => {});
      } else if (typeof item === 'object' && item !== null && 'on' in item) {
        (item as { on(listener: object): void }).on({ next: receive, throw() {}, return() {} });
      }
    }
    // The plugin reads what it gets, also what arrives later.
    const ReadPlugin = createPlugin<object, never, unknown>({
      tag: 'test/pass',
      test: () => false,
      parse: {},
      serialize: () => '',
      deserialize: () => undefined as never,
      binary: {
        serialize: () => undefined,
        deserialize(data) {
          receive(data);
          return {};
        },
      },
    });
    const chunks = [bytes.subarray(0, cut), bytes.subarray(cut)];
    await binary
      .deserialize({
        plugins: [ReadPlugin],
        async read() {
          await waitForTasks();
          return chunks.shift();
        },
        onError() {},
      })
      .catch(() => {});
    await waitForTasks();
    expect(received).toBeLessThanOrEqual(
      bytes.length * REPEATED_BYTES_PER_BYTE + FREE_REPEATED_BYTES,
    );
  });

  it('count a small view by its own size, not by its buffer', async () => {
    const ViewPlugin = createPlugin<View, never, { bytes: Uint8Array }>({
      tag: 'test/view',
      test: (value) => value instanceof View,
      parse: {},
      serialize: () => '',
      deserialize: () => undefined as never,
      binary: {
        serialize: (value) => ({ bytes: value.bytes }),
        deserialize: (data) => new View(data.bytes.slice()),
      },
    });
    const buffer = new ArrayBuffer(SIZE);
    const views: View[] = [];
    for (let i = 0; i < 1_000; i++) {
      views.push(new View(new Uint8Array(buffer, i * 1_000, 1_000)));
    }
    const plugins = [ViewPlugin];
    const errors: unknown[] = [];
    const result = await decode<View[]>([await encode(views, { plugins })], {
      plugins,
      onError(error) {
        errors.push(error);
      },
    });
    expect(errors).toEqual([]);
    expect(result.value).toEqual(views);
  });
});

describe('streams that binary plugin values share', () => {
  it('decode when events point back at the stream or at one large value', async () => {
    const LinkPlugin = createPlugin<Inner, never, { value: unknown }>({
      tag: 'test/link',
      test: (current) => current instanceof Inner,
      parse: {},
      serialize: () => '',
      deserialize: () => undefined as never,
      binary: {
        serialize: (current) => ({ value: current.value }),
        deserialize: (data) => new Inner(data.value),
      },
    });
    const plugins = [LinkPlugin];
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 200, max: 400 }),
        fc.constantFrom('stream', 'root', 'rows'),
        async (holders, count, shape) => {
          const stream = createStream<unknown>();
          const root: Record<string, unknown> = {};
          const rows: object[] = [];
          for (let i = 0; i < 2_000; i++) {
            rows.push({ i, name: 'row' + i });
          }
          const values: Inner[] = [];
          for (let i = 0; i < holders; i++) {
            values.push(new Inner(stream));
          }
          root.values = values;
          const chunks: Uint8Array[] = [];
          const done = new Promise<void>((resolve, reject) => {
            binary.serialize(root, {
              refs: new Map(),
              plugins,
              onSerialize(bytes) {
                chunks.push(bytes.slice());
              },
              onDone: resolve,
              onError: reject,
            });
          });
          const targets: Record<string, unknown> = { stream, root, rows };
          for (let i = 0; i < count; i++) {
            stream.next({ i, target: targets[shape], text: 'x'.repeat(100) + i });
          }
          stream.return(undefined);
          await settleWithin(done, 'serialize');
          const session = binary.createDeserializer({ plugins });
          const payload = session.open<{ values: Inner[] }>();
          for (const chunk of chunks) {
            payload.push(chunk);
            // Plugins are built before the next chunk arrives.
            await Promise.resolve();
          }
          payload.end();
          const { value } = await payload.result;
          let received = 0;
          await settleWithin(
            new Promise((resolve, reject) => {
              (value.values[0].value as { on(listener: object): void }).on({
                next() {
                  received++;
                },
                throw: reject,
                return: resolve,
              });
            }),
            'stream',
          );
          expect(received).toBe(count);
        },
      ),
      { ...FUZZ_PARAMETERS, numRuns: 30 },
    );
  });
});

describe('binary plugin whose payload is another plugin value', () => {
  it('round-trips, whether the inner plugin is async or not', async () => {
    await fc.assert(
      fc.asyncProperty(fc.jsonValue(), fc.boolean(), async (value, isAsync) => {
        const InnerPlugin = createPlugin<Inner, never, { value: unknown }>({
          tag: 'test/inner',
          test: (current) => current instanceof Inner,
          parse: {},
          serialize: () => '',
          deserialize: () => undefined as never,
          binary: {
            serialize: (current) => ({ value: current.value }),
            // oxlint-disable-next-line typescript/promise-function-async -- One case returns the value itself.
            deserialize: (data) => {
              const inner = new Inner(data.value);
              return isAsync ? Promise.resolve(inner) : inner;
            },
          },
        });
        const OuterPlugin = createPlugin<Outer, never, unknown>({
          tag: 'test/outer',
          test: (current) => current instanceof Outer,
          parse: {},
          serialize: () => '',
          deserialize: () => undefined as never,
          binary: {
            serialize: (current) => current.inner,
            deserialize: (data) => new Outer(data),
          },
        });
        const plugins = [InnerPlugin, OuterPlugin];
        const source = new Outer(new Outer(new Inner(value)));
        const errors: unknown[] = [];
        const result = await decode<Outer>([await encode(source, { plugins })], {
          plugins,
          onError(error) {
            errors.push(error);
          },
        });
        expect(errors).toEqual([]);
        expect(result.value).toBeInstanceOf(Outer);
        const inner = (result.value.inner as Outer).inner;
        expect(inner).toBeInstanceOf(Inner);
        expect(JSON.stringify((inner as Inner).value)).toBe(JSON.stringify(value));
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('rejects a plugin that is its own payload', async () => {
    const w = new Writer();
    const tag = w.string('test/reader');
    const id = w.id();
    w.node(PLUGIN, id, tag, id).node(ROOT, id);
    await expect(decode([w.bytes()], { plugins: [], onError() {} })).rejects.toThrow();
  });
});
