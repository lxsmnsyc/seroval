// oxlint-disable no-unsafe-type-assertion -- The test plugins read their own payloads back.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  SerovalBinaryWorkLimitError,
  SerovalMalformedBinaryTypeError,
  createPlugin,
  createStream,
} from '../../src';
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
// A value this short is not counted when a payload names it again directly.
const SHORT = 127;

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
const MAP = 27;
const MAP_SET = 28;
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

type Nested = 'no' | 'pass' | 'list' | 'field';

const NESTED_TAGS: Record<Nested, string> = {
  no: 'test/pass',
  pass: 'test/pass',
  list: 'test/list',
  field: 'test/field',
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
  // The plugins get what another plugin built: its data as it is, in a list
  // or in a field.
  nested: Nested;
}

const COUNT = 400;
// Few enough to stay within the limit.
const MIDDLE = 3;

function buildPayload(options: Sharing): { chunks: Uint8Array[]; length: number } {
  const w = new Writer();
  const readerTag = w.string('test/reader');
  const passTag = w.string(NESTED_TAGS[options.nested]);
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
    if (options.nested === 'no') {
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
    return value < 1n << 1024n ? SHORT : SIZE;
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

// Hands on its data in a list, as a plugin that keeps what it was given does.
const ListPlugin = createPlugin<object, never, unknown>({
  tag: 'test/list',
  test: () => false,
  parse: {},
  serialize: () => '',
  deserialize: () => undefined as never,
  binary: { serialize: () => undefined, deserialize: (data) => [data] },
});

// Hands on its data in a field.
const FieldPlugin = createPlugin<object, never, unknown>({
  tag: 'test/field',
  test: () => false,
  parse: {},
  serialize: () => '',
  deserialize: () => undefined as never,
  binary: { serialize: () => undefined, deserialize: (data) => ({ value: data }) },
});

// Hands on the last item of its data, as a plugin that keeps one field does.
const LastItemPlugin = createPlugin<object, never, unknown>({
  tag: 'test/last',
  test: () => false,
  parse: {},
  serialize: () => '',
  deserialize: () => undefined as never,
  binary: {
    serialize: () => undefined,
    deserialize: (data) => (Array.isArray(data) ? data[data.length - 1] : data) as object,
  },
});

// Builds its value later, and hands on the last item of its data.
const SlowItemPlugin = createPlugin<object, never, unknown>({
  tag: 'test/slow',
  test: () => false,
  parse: {},
  serialize: () => '',
  deserialize: () => undefined as never,
  binary: {
    serialize: () => undefined,
    async deserialize(data) {
      await waitForTasks();
      return (Array.isArray(data) ? data[data.length - 1] : data) as object;
    },
  },
});

// Cuts `bytes` into chunks at the given offsets.
function splitBytes(bytes: Uint8Array, cuts: number[]): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  let start = 0;
  for (const end of cuts) {
    chunks.push(bytes.subarray(start, end));
    start = end;
  }
  chunks.push(bytes.subarray(start));
  return chunks;
}

// Decodes hand-written chunks, one for each read, and returns every error.
async function collectErrors(chunks: Uint8Array[]): Promise<unknown[]> {
  const errors: unknown[] = [];
  function collect(error: unknown): void {
    errors.push(error);
  }
  await binary
    .deserialize({
      plugins: [PassPlugin, LastItemPlugin, SlowItemPlugin],
      async read() {
        await waitForTasks();
        return chunks.shift();
      },
      onError: collect,
    })
    .catch(collect);
  await waitForTasks();
  return errors;
}

function hasError(errors: unknown[], kind: new (...args: never[]) => Error): boolean {
  for (const error of errors) {
    if (error instanceof kind) {
      return true;
    }
  }
  return false;
}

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
    plugins: [ReaderPlugin, PassPlugin, ListPlugin, FieldPlugin],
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
  nested: fc.constantFrom<Nested>('no', 'pass', 'list', 'field'),
});

class Outer {
  constructor(public inner: unknown) {}
}

class Inner {
  constructor(public value: unknown) {}
}

class PassValue {
  constructor(public data: unknown) {}
}

const PassValuePlugin = createPlugin<PassValue, never, unknown>({
  tag: 'test/pass-value',
  test: (value) => value instanceof PassValue,
  parse: {},
  serialize: () => '',
  deserialize: () => undefined as never,
  binary: {
    serialize: (value) => value.data,
    deserialize: (data) => new PassValue(data),
  },
});

class View {
  constructor(public bytes: Uint8Array) {}
}

// Serializes `value` with the real serializer and decodes it chunk by chunk.
async function decodeSerialized<T>(
  value: T,
  plugins: Parameters<typeof binary.serialize>[1]['plugins'],
  feed: () => void,
): Promise<{ value: T; errors: unknown[] }> {
  const chunks: Uint8Array[] = [];
  const done = new Promise<void>((resolve, reject) => {
    binary.serialize(value, {
      refs: new Map(),
      plugins,
      onSerialize(bytes) {
        chunks.push(bytes.slice());
      },
      onDone: resolve,
      onError: reject,
    });
  });
  feed();
  await settleWithin(done, 'serialize');
  const errors: unknown[] = [];
  const session = binary.createDeserializer({ plugins });
  const payload = session.open<T>({
    onError(error) {
      errors.push(error);
    },
  });
  for (const chunk of chunks) {
    payload.push(chunk);
    // Plugins are built before the next chunk arrives.
    await waitForTasks();
  }
  payload.end();
  const result = await payload.result;
  await waitForTasks();
  return { value: result.value, errors };
}

class Late {
  constructor(public name: string) {}
}

const LatePlugin = createPlugin<Late, never, unknown>({
  tag: 'test/late',
  test: (value) => value instanceof Late,
  parse: {},
  serialize: () => '',
  deserialize: () => undefined as never,
  binary: {
    serialize: (value) => value.name,
    async deserialize(data) {
      await waitForTasks();
      return new Late(String(data));
    },
  },
});

class Own {
  kind = 'own';
}

// Its data names the value itself between two values of an async plugin.
const OwnPlugin = createPlugin<Own, never, unknown>({
  tag: 'test/own',
  test: (value) => value instanceof Own,
  parse: {},
  serialize: () => '',
  deserialize: () => undefined as never,
  binary: {
    serialize: (value) => [new Late('before'), value, new Late('after')],
    deserialize: () => new Own(),
  },
});

type Wrap = 'array' | 'object' | 'promise' | 'late promise' | 'stream';

interface Nesting {
  kind: string;
  // From the inside out: what holds the value below, and how many times the
  // list above names that holder.
  levels: { wrap: Wrap; count: number }[];
}

// One payload whose lists name the same container many times, level by level.
function buildNestedPayload(nesting: Nesting): { chunks: Uint8Array[]; length: number } {
  const w = new Writer();
  const tag = w.string('test/reader');
  const key = w.string('value');
  // A short value is not counted on its own, only by the container that
  // holds it.
  let value: number;
  if (nesting.kind === 'short string') {
    value = w.string('a'.repeat(SHORT));
  } else if (nesting.kind === 'short bigint') {
    value = w.id();
    w.node(BIGINT, value, SHORT).raw(new Uint8Array(SHORT).fill(1));
  } else {
    value = LARGE_VALUES[nesting.kind](w)();
  }
  const after: (() => void)[] = [];
  for (const { wrap, count } of nesting.levels) {
    let holder = value;
    if (wrap === 'object') {
      holder = w.object(key, value);
    } else if (wrap === 'promise' || wrap === 'late promise') {
      const id = w.id();
      const inner = value;
      w.node(PROMISE, id);
      if (wrap === 'promise') {
        w.node(PROMISE_SUCCESS, id, inner);
      } else {
        after.push(() => {
          w.node(PROMISE_SUCCESS, id, inner);
        });
      }
      holder = id;
    } else if (wrap === 'stream') {
      const id = w.id();
      const inner = value;
      w.node(STREAM, id).byte(0);
      after.push(() => {
        w.node(STREAM_NEXT, id, inner).node(STREAM_RETURN, id, key);
      });
      holder = id;
    }
    const list = w.id();
    w.node(ARRAY, list, count);
    for (let i = 0; i < count; i++) {
      w.node(ARRAY_ASSIGN, list, i, holder);
    }
    w.node(PENDING, list, count);
    value = list;
  }
  w.node(PLUGIN, w.id(), tag, w.object(key, value)).node(ROOT, key);
  const cut = w.bytes().length;
  for (const deliver of after) {
    deliver();
  }
  const all = w.bytes();
  return { chunks: [all.subarray(0, cut), all.subarray(cut)], length: all.length };
}

function createLevels(shapes: number[][]): fc.Arbitrary<Nesting['levels']> {
  return fc.constantFrom(...shapes).chain((counts) =>
    fc.tuple(
      ...counts.map((count) =>
        fc.record({
          wrap: fc.constantFrom<Wrap>('array', 'object', 'promise', 'late promise', 'stream'),
          count: fc.constant(count),
        }),
      ),
    ),
  );
}

const nestingArbitrary: fc.Arbitrary<Nesting> = fc.oneof(
  fc.record({
    kind: fc.constantFrom(...Object.keys(LARGE_VALUES)),
    // Each shape leads to the large part about 400 times.
    levels: createLevels([[400], [20, 20], [8, 8, 8], [2, 2, 2, 2, 2, 2, 2, 2, 2]]),
  }),
  fc.record({
    kind: fc.constantFrom('short string', 'short bigint'),
    // Each shape leads to the short value about a million times.
    levels: createLevels([
      [1_000, 1_000],
      [100, 100, 100],
    ]),
  }),
);

interface TreeNode {
  parent: TreeNode | undefined;
  text: string;
  children: TreeNode[];
}

// A graph of lists, strings and streams, the plugins that get a list as their
// data, and what happens after: a stream sends a value, or one more plugin
// gets a list.
type GraphRef =
  | { kind: 'string'; index: number }
  | { kind: 'stream'; index: number }
  | { kind: 'list'; index: number }
  // The value of a plugin that hands on its data in a list.
  | { kind: 'wrap'; index: number };

type GraphStep =
  | { type: 'send'; stream: number; value: GraphRef }
  | { type: 'plugin'; list: number };

interface Graph {
  strings: number[];
  streams: number;
  lists: GraphRef[][];
  plugins: number[];
  steps: GraphStep[];
  // The data of each wrapping plugin value: a list, a stream or an earlier
  // such value.
  wraps?: GraphRef[];
  // Lists that are filled after those values exist. A plugin gets each one.
  outer?: GraphRef[][];
}

const GRAPH_REF: fc.Arbitrary<GraphRef> = fc.oneof(
  fc.record({ kind: fc.constant<'string'>('string'), index: fc.nat(7) }),
  fc.record({ kind: fc.constant<'stream'>('stream'), index: fc.nat(7) }),
  { arbitrary: fc.record({ kind: fc.constant<'list'>('list'), index: fc.nat(7) }), weight: 2 },
);

function createGraph(streams: fc.Arbitrary<number>, sends: number): fc.Arbitrary<Graph> {
  return fc.record({
    // Long enough that each one counts every time it is read again.
    strings: fc.array(fc.constantFrom(200, 3000, 40_000), { minLength: 1, maxLength: 3 }),
    streams,
    lists: fc.array(fc.array(GRAPH_REF, { maxLength: 5 }), { minLength: 1, maxLength: 7 }),
    plugins: fc.array(fc.nat(7), { minLength: 1, maxLength: 3 }),
    steps: fc.array(
      fc.oneof(
        {
          arbitrary: fc.record({
            type: fc.constant<'send'>('send'),
            stream: fc.nat(7),
            value: GRAPH_REF,
          }),
          weight: 3,
        },
        fc.record({ type: fc.constant<'plugin'>('plugin'), list: fc.nat(7) }),
      ),
      { maxLength: sends },
    ),
  });
}

const WRAP_REF: fc.Arbitrary<GraphRef> = fc.oneof(
  { arbitrary: fc.record({ kind: fc.constant<'wrap'>('wrap'), index: fc.nat(3) }), weight: 3 },
  GRAPH_REF,
);

// A graph whose plugins also get what nested plugins built from its lists.
const WRAP_GRAPH: fc.Arbitrary<Graph> = fc
  .record({
    graph: createGraph(fc.nat(2), 0),
    wraps: fc.array(WRAP_REF, { minLength: 1, maxLength: 4 }),
    outer: fc.array(fc.array(WRAP_REF, { minLength: 1, maxLength: 5 }), {
      minLength: 1,
      maxLength: 3,
    }),
    steps: fc.array(
      fc.oneof(
        fc.record({ type: fc.constant<'send'>('send'), stream: fc.nat(2), value: WRAP_REF }),
        fc.record({ type: fc.constant<'plugin'>('plugin'), list: fc.nat(7) }),
      ),
      { maxLength: 6 },
    ),
  })
  .map(({ graph, wraps, outer, steps }) => ({ ...graph, wraps, outer, steps }));

// Mostly lists and streams, and one string that comes late. Until it does
// there is nothing to read, so the count has readers that wait.
const LIST_OR_STREAM: fc.Arbitrary<GraphRef> = fc.oneof(
  fc.record({ kind: fc.constant<'stream'>('stream'), index: fc.nat(1) }),
  { arbitrary: fc.record({ kind: fc.constant<'list'>('list'), index: fc.nat(4) }), weight: 2 },
);

const LATE_GRAPH: fc.Arbitrary<Graph> = fc
  .record({
    lists: fc.array(fc.array(LIST_OR_STREAM, { minLength: 1, maxLength: 3 }), {
      minLength: 2,
      maxLength: 5,
    }),
    plugin: fc.nat(4),
    before: fc.array(
      fc.record({ type: fc.constant<'send'>('send'), stream: fc.nat(1), value: LIST_OR_STREAM }),
      { maxLength: 4 },
    ),
    late: fc.nat(1),
    after: fc.array(
      fc.oneof(
        fc.record({ type: fc.constant<'send'>('send'), stream: fc.nat(1), value: LIST_OR_STREAM }),
        fc.record({ type: fc.constant<'plugin'>('plugin'), list: fc.nat(4) }),
      ),
      { maxLength: 2 },
    ),
  })
  .map(({ lists, plugin, before, late, after }) => ({
    strings: [40_000],
    streams: 2,
    lists,
    plugins: [plugin],
    steps: [
      ...before,
      { type: 'send', stream: late, value: { kind: 'string', index: 0 } },
      ...after,
    ],
  }));

function buildGraph(graph: Graph): Uint8Array[] {
  const w = new Writer();
  const tag = w.string('test/read');
  const listTag = w.string('test/list');
  const wraps: number[] = [];
  const strings: number[] = [];
  for (let i = 0; i < graph.strings.length; i++) {
    strings.push(w.string(String.fromCodePoint(97 + i).repeat(graph.strings[i])));
  }
  const streams: number[] = [];
  for (let i = 0; i < graph.streams; i++) {
    const id = w.id();
    w.node(STREAM, id).byte(0);
    streams.push(id);
  }
  // The lists are declared before they are filled, so they can name each
  // other in any direction.
  const lists: number[] = [];
  for (const items of graph.lists) {
    const id = w.id();
    w.node(ARRAY, id, items.length);
    lists.push(id);
  }
  function resolve(ref: GraphRef): number {
    if (ref.kind === 'stream' && streams.length > 0) {
      return streams[ref.index % streams.length];
    }
    if (ref.kind === 'list') {
      return lists[ref.index % lists.length];
    }
    if (ref.kind === 'wrap' && wraps.length > 0) {
      return wraps[ref.index % wraps.length];
    }
    return strings[ref.index % strings.length];
  }
  for (let i = 0; i < graph.lists.length; i++) {
    for (let k = 0; k < graph.lists[i].length; k++) {
      w.node(ARRAY_ASSIGN, lists[i], k, resolve(graph.lists[i][k]));
    }
  }
  for (let i = 0; i < graph.lists.length; i++) {
    w.node(PENDING, lists[i], graph.lists[i].length);
  }
  for (const list of graph.plugins) {
    w.node(PLUGIN, w.id(), tag, lists[list % lists.length]);
  }
  // Values of a plugin that hands on its data in a list, and readers of lists
  // that name those values.
  for (const ref of graph.wraps ?? []) {
    const data = resolve(ref.kind === 'string' ? createList(ref.index) : ref);
    const id = w.id();
    w.node(PLUGIN, id, listTag, data);
    wraps.push(id);
  }
  for (const items of graph.outer ?? []) {
    const id = w.id();
    w.node(ARRAY, id, items.length);
    for (let k = 0; k < items.length; k++) {
      w.node(ARRAY_ASSIGN, id, k, resolve(items[k]));
    }
    w.node(PENDING, id, items.length).node(PLUGIN, w.id(), tag, id);
  }
  const cuts = [w.bytes().length];
  for (const step of graph.steps) {
    if (step.type === 'plugin') {
      w.node(PLUGIN, w.id(), tag, lists[step.list % lists.length]);
    } else if (streams.length > 0) {
      w.node(STREAM_NEXT, streams[step.stream % streams.length], resolve(step.value));
    }
    cuts.push(w.bytes().length);
  }
  // The streams end with a value without a size, which changes no count.
  const nothing = w.id();
  w.node(ARRAY, nothing, 0).node(PENDING, nothing, 0);
  for (const stream of streams) {
    w.node(STREAM_RETURN, stream, nothing);
  }
  w.node(ROOT, tag);
  return splitBytes(w.bytes(), cuts);
}

function createList(index: number): GraphRef {
  return { kind: 'list', index };
}

function createStreamRef(index: number): GraphRef {
  return { kind: 'stream', index };
}

// Shapes that the generator meets too rarely.
const LATE_EXAMPLES: [Graph][] = [
  // A reader waits at a list that holds the first stream. That stream sent a
  // list with the second stream, which then sends the string.
  [
    {
      strings: [40_000],
      streams: 2,
      lists: [
        [createList(1), createList(2)],
        [createStreamRef(0)],
        [createList(1)],
        [createStreamRef(1)],
      ],
      plugins: [0],
      steps: [
        { type: 'send', stream: 0, value: createList(3) },
        { type: 'send', stream: 1, value: { kind: 'string', index: 0 } },
      ],
    },
  ],
];

interface StreamLike {
  on: (listener: {
    next: (value: unknown) => void;
    throw: (value: unknown) => void;
    return: (value: unknown) => void;
  }) => void;
}

function isStreamLike(value: unknown): value is StreamLike {
  return typeof value === 'object' && value !== null && 'on' in value;
}

const MAX_READER_STEPS = 300_000;

// Reads everything it can get to, the way a plugin does that copies its
// data: into a list each time something names it, and into each value of a
// stream, but never into a value that it is in.
class GraphReader {
  // The characters read, and the ones that were read for the first time.
  read = 0;
  first = 0;
  steps = 0;
  private readonly seen = new Set<string>();

  visit(value: unknown, path: Set<unknown>): void {
    this.steps++;
    if (this.steps > MAX_READER_STEPS) {
      return;
    }
    if (typeof value === 'string') {
      this.read += value.length;
      if (!this.seen.has(value)) {
        this.seen.add(value);
        this.first += value.length;
      }
      return;
    }
    if (path.has(value)) {
      return;
    }
    if (Array.isArray(value)) {
      path.add(value);
      for (const item of value) {
        this.visit(item, path);
      }
      path.delete(value);
      return;
    }
    if (isStreamLike(value)) {
      const inner = new Set(path);
      inner.add(value);
      value.on({
        next: (item) => {
          this.visit(item, inner);
        },
        throw() {},
        return() {},
      });
    }
  }
}

// The bytes of strings that were counted. Some steps of the count are paid
// for in bytes too, which are no bytes of a string.
function countGraphBytes(refs: binary.ReferenceMap): number {
  return refs.repeatedPluginBytes - refs.paidWalkSteps * 16;
}

interface GraphResult {
  reader: GraphReader;
  refs: binary.ReferenceMap;
  errors: unknown[];
}

async function readGraph(graph: Graph): Promise<GraphResult> {
  const reader = new GraphReader();
  const ReadPlugin = createPlugin<object, never, unknown>({
    tag: 'test/read',
    test: () => false,
    parse: {},
    serialize: () => '',
    deserialize: () => undefined as never,
    binary: {
      serialize: () => undefined,
      deserialize(data) {
        reader.visit(data, new Set());
        return {};
      },
    },
  });
  const chunks = buildGraph(graph);
  const refs = binary.createReferenceMap();
  const errors: unknown[] = [];
  function collect(error: unknown): void {
    errors.push(error);
  }
  await binary
    .deserialize({
      refs,
      plugins: [ReadPlugin, ListPlugin],
      async read() {
        await waitForTasks();
        return chunks.shift();
      },
      onError: collect,
    })
    .catch(collect);
  await waitForTasks();
  return { reader, refs, errors };
}

describe('bytes that binary plugins get again', () => {
  it(
    'count exactly what a reader reads again when nothing is delivered',
    { timeout: 600_000 },
    async () => {
      await fc.assert(
        fc.asyncProperty(createGraph(fc.constant(0), 3), async (graph) => {
          const { reader, refs, errors } = await readGraph(graph);
          if (hasError(errors, SerovalBinaryWorkLimitError) || reader.steps > MAX_READER_STEPS) {
            return;
          }
          expect(errors).toEqual([]);
          expect(countGraphBytes(refs)).toBe(reader.read - reader.first);
        }),
        FUZZ_PARAMETERS,
      );
    },
  );

  it(
    'count no less than a reader reads from a string that a stream sends late',
    { timeout: 600_000 },
    async () => {
      await fc.assert(
        fc.asyncProperty(LATE_GRAPH, async (graph) => {
          const { reader, refs, errors } = await readGraph(graph);
          if (hasError(errors, SerovalBinaryWorkLimitError) || reader.steps > MAX_READER_STEPS) {
            return;
          }
          expect(errors).toEqual([]);
          expect(countGraphBytes(refs)).toBeGreaterThanOrEqual(reader.read - reader.first);
        }),
        { ...FUZZ_PARAMETERS, examples: LATE_EXAMPLES },
      );
    },
  );

  it(
    'count no less than a reader of lists and streams reads again',
    { timeout: 600_000 },
    async () => {
      await fc.assert(
        fc.asyncProperty(createGraph(fc.integer({ min: 1, max: 3 }), 10), async (graph) => {
          const { reader, refs, errors } = await readGraph(graph);
          if (hasError(errors, SerovalBinaryWorkLimitError) || reader.steps > MAX_READER_STEPS) {
            return;
          }
          expect(errors).toEqual([]);
          expect(countGraphBytes(refs)).toBeGreaterThanOrEqual(reader.read - reader.first);
        }),
        FUZZ_PARAMETERS,
      );
    },
  );

  it(
    'count no less than a reader reads again through what nested plugins built',
    { timeout: 600_000 },
    async () => {
      await fc.assert(
        fc.asyncProperty(WRAP_GRAPH, async (graph) => {
          const { reader, refs, errors } = await readGraph(graph);
          if (hasError(errors, SerovalBinaryWorkLimitError) || reader.steps > MAX_READER_STEPS) {
            return;
          }
          expect(errors).toEqual([]);
          expect(countGraphBytes(refs)).toBeGreaterThanOrEqual(reader.read - reader.first);
        }),
        FUZZ_PARAMETERS,
      );
    },
  );

  it(
    'stay within the limit however one payload repeats a container',
    { timeout: 120_000 },
    async () => {
      await fc.assert(
        fc.asyncProperty(nestingArbitrary, async (nesting) => {
          const { chunks, length } = buildNestedPayload(nesting);
          const { received } = await measureReceived(chunks);
          expect(received).toBeLessThanOrEqual(
            length * REPEATED_BYTES_PER_BYTE + FREE_REPEATED_BYTES + SIZE * 2,
          );
        }),
        FUZZ_PARAMETERS,
      );
    },
  );

  it.each([
    ['', false],
    ['a', true],
  ])('count containers that repeat inside each other very deep, text %j', async (text, limited) => {
    const w = new Writer();
    const tag = w.string('test/pass');
    let value = w.string(text);
    for (let i = 0; i < 5_000; i++) {
      const id = w.id();
      w.node(ARRAY, id, 2)
        .node(ARRAY_ASSIGN, id, 0, value)
        .node(ARRAY_ASSIGN, id, 1, value)
        .node(PENDING, id, 2);
      value = id;
    }
    w.node(PLUGIN, w.id(), tag, value).node(ROOT, w.current());
    const result = decode([w.bytes()], { plugins: [PassPlugin], onError() {} });
    if (limited) {
      await expect(result).rejects.toBeInstanceOf(SerovalBinaryWorkLimitError);
    } else {
      await expect(result).resolves.toBeDefined();
    }
  });

  it('count a late value for every way that leads to its promise', async () => {
    const w = new Writer();
    const tag = w.string('test/pass');
    const text = w.string('a'.repeat(100_000));
    const promise = w.id();
    w.node(PROMISE, promise);
    const holder = w.id();
    w.node(ARRAY, holder, 2)
      .node(ARRAY_ASSIGN, holder, 0, text)
      .node(ARRAY_ASSIGN, holder, 1, promise)
      .node(PENDING, holder, 2);
    const inner = w.id();
    w.node(ARRAY, inner, 201).node(ARRAY_ASSIGN, inner, 0, holder);
    for (let i = 1; i <= 200; i++) {
      const id = w.id();
      w.node(ARRAY, id, 1).node(ARRAY_ASSIGN, id, 0, promise).node(PENDING, id, 1);
      w.node(ARRAY_ASSIGN, inner, i, id);
    }
    w.node(PENDING, inner, 201);
    const outer = w.id();
    w.node(ARRAY, outer, 200);
    for (let i = 0; i < 200; i++) {
      w.node(ARRAY_ASSIGN, outer, i, inner);
    }
    w.node(PENDING, outer, 200);
    w.node(PLUGIN, w.id(), tag, outer).node(ROOT, tag);
    const cut = w.bytes().length;
    // The promise settles with the array that holds it.
    w.node(PROMISE_SUCCESS, promise, holder);
    const bytes = w.bytes();
    const session = binary.createDeserializer({ plugins: [PassPlugin], onError() {} });
    const errors: unknown[] = [];
    const payload = session.open({
      onError(error) {
        errors.push(error);
      },
    });
    payload.result.catch(() => {});
    for (const chunk of [bytes.subarray(0, cut), bytes.subarray(cut)]) {
      try {
        payload.push(chunk);
      } catch (error) {
        errors.push(error);
      }
      await waitForTasks();
    }
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toBeInstanceOf(SerovalBinaryWorkLimitError);
  });

  it('decode a stream whose events name a value that holds the stream', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 300 }),
        fc.constantFrom('room', 'rows'),
        async (count, shape) => {
          const stream = createStream<unknown>();
          const room = { name: 'room', messages: stream };
          const me = { name: 'me', rooms: [room] };
          const rows: object[] = [];
          for (let i = 0; i < 300; i++) {
            rows.push({ i, updates: stream });
          }
          const data = shape === 'room' ? { room, me } : { rows, me };
          const chunks: Uint8Array[] = [];
          const done = new Promise<void>((resolve, reject) => {
            binary.serialize(new PassValue(data), {
              refs: new Map(),
              plugins: [PassValuePlugin],
              onSerialize(bytes) {
                chunks.push(bytes.slice());
              },
              onDone: resolve,
              onError: reject,
            });
          });
          for (let i = 0; i < count; i++) {
            stream.next({ text: 'message ' + i, author: me });
          }
          stream.return(undefined);
          await settleWithin(done, 'serialize');
          const errors: unknown[] = [];
          const session = binary.createDeserializer({ plugins: [PassValuePlugin] });
          const payload = session.open<PassValue>({
            onError(error) {
              errors.push(error);
            },
          });
          for (const chunk of chunks) {
            payload.push(chunk);
            // Plugins are built before the next chunk arrives.
            await waitForTasks();
          }
          payload.end();
          const { value } = await payload.result;
          expect(errors).toEqual([]);
          expect(value).toBeInstanceOf(PassValue);
        },
      ),
      { ...FUZZ_PARAMETERS, numRuns: 20 },
    );
  });

  it('decode a stream that sends the values that hold it', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 400 }),
        fc.integer({ min: 1, max: 400 }),
        async (users, events) => {
          const feed = createStream<unknown>();
          const list: object[] = [];
          for (let i = 0; i < users; i++) {
            list.push({ name: 'user ' + i, feed });
          }
          const result = await decodeSerialized(
            new PassValue({ users: list, feed }),
            [PassValuePlugin],
            () => {
              for (let i = 0; i < events; i++) {
                feed.next(list[i % users]);
              }
              feed.return(undefined);
            },
          );
          expect(result.errors).toEqual([]);
          expect(result.value).toBeInstanceOf(PassValue);
        },
      ),
      { ...FUZZ_PARAMETERS, numRuns: 20 },
    );
  });

  it('decode items that link to their list and share a stream', async () => {
    const feed = createStream<unknown>();
    const list: { items: unknown[] } = { items: [] };
    for (let i = 0; i < 200; i++) {
      list.items.push({ id: i, parent: list, events: feed });
    }
    const result = await decodeSerialized(new PassValue(list), [PassValuePlugin], () => {
      feed.next('hello');
      feed.next(list.items[3]);
      feed.return(undefined);
    });
    expect(result.errors).toEqual([]);
    expect(result.value).toBeInstanceOf(PassValue);
  });

  it('decode a long list of items that link to it when their stream sends one', async () => {
    const feed = createStream<unknown>();
    const list: { items: unknown[] } = { items: [] };
    for (let i = 0; i < 4000; i++) {
      list.items.push({ id: i, parent: list, events: feed });
    }
    const result = await decodeSerialized(new PassValue(list), [PassValuePlugin], () => {
      feed.next(list.items[0]);
      feed.return(undefined);
    });
    expect(result.errors).toEqual([]);
    expect(result.value).toBeInstanceOf(PassValue);
  });

  it('decode a stream that sends one value that holds it many times', async () => {
    const feed = createStream<unknown>();
    const room: unknown[] = [feed];
    for (let i = 0; i < 500; i++) {
      room.push(i);
    }
    const rows: unknown[] = [];
    for (let i = 0; i < 500; i++) {
      rows.push(room);
    }
    const result = await decodeSerialized(new PassValue({ feed }), [PassValuePlugin], () => {
      // One event names the value many times, and then it is sent many times.
      feed.next(rows);
      for (let i = 0; i < 500; i++) {
        feed.next(room);
      }
      feed.return(undefined);
    });
    expect(result.errors).toEqual([]);
    expect(result.value).toBeInstanceOf(PassValue);
  });

  it('decode a stream that sends objects with a then entry that hold it', async () => {
    const feed = createStream<unknown>();
    const items: object[] = [];
    // Spelled in two parts: the entry is data and no method.
    const name = ['th', 'en'].join('');
    for (let i = 0; i < 40; i++) {
      // A data entry, not a method: the object is not a thenable.
      items.push(
        Object.fromEntries<unknown>([
          [name, i],
          ['source', feed],
        ]),
      );
    }
    const result = await decodeSerialized(new PassValue({ items, feed }), [PassValuePlugin], () => {
      feed.next('a'.repeat(200));
      for (const item of items) {
        feed.next(item);
      }
      feed.return(undefined);
    });
    expect(result.errors).toEqual([]);
    expect(result.value).toBeInstanceOf(PassValue);
  });

  it('decode two streams that send in turn below many holders', async () => {
    const feeds = [createStream<unknown>(), createStream<unknown>()];
    const members: unknown[] = [];
    const settle: (() => void)[] = [];
    for (let i = 0; i < 200; i++) {
      members.push([
        new Promise<void>((resolve) => {
          settle.push(resolve);
        }),
      ]);
    }
    const rows: object[] = [];
    for (let i = 0; i < 200; i++) {
      rows.push({ feeds: feeds.slice() });
    }
    const result = await decodeSerialized(
      new PassValue({ members, rows, feeds }),
      [PassValuePlugin],
      () => {
        for (let i = 0; i < 1000; i++) {
          feeds[i % 2].next([members]);
        }
        for (const feed of feeds) {
          feed.return(undefined);
        }
        for (const resolve of settle) {
          resolve();
        }
      },
    );
    expect(result.errors).toEqual([]);
    expect(result.value).toBeInstanceOf(PassValue);
  });

  // Wraps `value` in so many lists that a reader at `value` no longer knows
  // what it came through before them.
  function nestDeep(value: unknown): unknown[] {
    let lists: unknown[] = [value];
    for (let i = 1; i < 40; i++) {
      lists = [lists];
    }
    return lists;
  }

  // Decodes what the serializer makes of `value` with a limit that is never
  // reached, and returns the counters.
  async function countSerialized(
    value: unknown,
    feed: () => Promise<void>,
  ): Promise<{ refs: ReturnType<typeof binary.createReferenceMap>; errors: unknown[] }> {
    const chunks: Uint8Array[] = [];
    const done = new Promise<void>((resolve, reject) => {
      binary.serialize(value, {
        refs: new Map(),
        plugins: [PassValuePlugin],
        onSerialize(bytes) {
          chunks.push(bytes.slice());
        },
        onDone: resolve,
        onError: reject,
      });
    });
    await feed();
    await settleWithin(done, 'serialize');
    const refs = binary.createReferenceMap();
    const errors: unknown[] = [];
    function collect(error: unknown): void {
      errors.push(error);
    }
    await binary
      .deserialize({
        refs,
        plugins: [PassValuePlugin],
        maxRepeatedPluginBytes: 2 ** 40,
        async read() {
          await waitForTasks();
          return chunks.shift();
        },
        onError: collect,
      })
      .catch(collect);
    while (chunks.length > 0) {
      await waitForTasks();
    }
    await waitForTasks();
    return { refs, errors };
  }

  it('count a settled value that a stream leads back to past many lists', async () => {
    let settle: (value: unknown) => void = () => {};
    const promise = new Promise<unknown>((resolve) => {
      settle = resolve;
    });
    const feed = createStream<unknown>();
    const late = createStream<unknown>();
    const lists = nestDeep(feed);
    const holders: unknown[] = [];
    for (let i = 0; i < 2000; i++) {
      holders.push(lists);
    }
    const { refs, errors } = await countSerialized(
      { first: new PassValue(promise), feed, late },
      async () => {
        feed.next(['y'.repeat(200), promise]);
        settle(['x'.repeat(50_000), lists, [lists]]);
        await waitForTasks();
        late.next(new PassValue(holders));
        feed.return(undefined);
        late.return(undefined);
      },
    );
    expect(errors).toEqual([]);
    // A reader that copies its data reads the long string once for each
    // time the last value names the lists.
    expect(refs.repeatedPluginBytes).toBeGreaterThanOrEqual(1999 * 50_000);
  });

  it('count a string below a stream that another stream sent with its holder', async () => {
    const source = createStream<unknown>();
    const other = createStream<unknown>();
    const late = createStream<unknown>();
    const held = ['x'.repeat(50_000), nestDeep(other)];
    const holder = [source];
    const holders: unknown[] = [];
    for (let i = 0; i < 2000; i++) {
      holders.push(holder);
    }
    const { refs, errors } = await countSerialized({ source, other, late }, async () => {
      source.next(held);
      other.next(source);
      other.next(holder);
      late.next(new PassValue(held));
      late.next(new PassValue(holders));
      await waitForTasks();
      source.return(undefined);
      other.return(undefined);
      late.return(undefined);
    });
    expect(errors).toEqual([]);
    expect(refs.repeatedPluginBytes).toBeGreaterThanOrEqual(1999 * 50_000);
  });

  it('decode rooms whose streams send events that name a room', async () => {
    const feeds: ReturnType<typeof createStream<unknown>>[] = [];
    const rooms: object[] = [];
    for (let i = 0; i < 5; i++) {
      const messages = createStream<unknown>();
      const presence = createStream<unknown>();
      feeds.push(messages, presence);
      rooms.push({ i, messages, presence });
    }
    const result = await decodeSerialized(new PassValue(rooms), [PassValuePlugin], () => {
      for (let i = 0; i < 50; i++) {
        feeds[i % feeds.length].next({ room: rooms[i % rooms.length], text: `hi ${i}` });
      }
      for (const feed of feeds) {
        feed.return(undefined);
      }
    });
    expect(result.errors).toEqual([]);
    expect(result.value).toBeInstanceOf(PassValue);
  });

  it('decode a feed whose events name users that hold the feed', async () => {
    const feed = createStream<unknown>();
    const users: object[] = [];
    for (let i = 0; i < 100; i++) {
      users.push({ name: `user ${i}`, feed });
    }
    const result = await decodeSerialized(new PassValue({ users, feed }), [PassValuePlugin], () => {
      for (let i = 0; i < 200; i++) {
        feed.next({ from: users[i % users.length], text: `hi ${i}`, feed });
      }
      feed.return(undefined);
    });
    expect(result.errors).toEqual([]);
    expect(result.value).toBeInstanceOf(PassValue);
  });

  it('decode streams that send values without a size that hold other streams', async () => {
    const feeds = [createStream<unknown>(), createStream<unknown>(), createStream<unknown>()];
    const users: unknown[] = [];
    for (let i = 0; i < 600; i++) {
      users.push([i, feeds[i % feeds.length]]);
    }
    const result = await decodeSerialized(
      new PassValue({ users, feeds }),
      [PassValuePlugin],
      () => {
        for (let i = 0; i < 3000; i++) {
          feeds[i % feeds.length].next([users[(i * 7) % 600], users[(i * 13 + 5) % 600]]);
        }
        for (const feed of feeds) {
          feed.return(undefined);
        }
      },
    );
    expect(result.errors).toEqual([]);
    expect(result.value).toBeInstanceOf(PassValue);
  });

  it('decode a plugin whose data names itself before a value of an async plugin', async () => {
    const result = await decodeSerialized(new Own(), [OwnPlugin, LatePlugin], () => {});
    expect(hasError(result.errors, SerovalMalformedBinaryTypeError)).toBe(false);
    expect(result.value).toBeInstanceOf(Own);
  });

  it('decode a tree whose nodes point back at their parents', async () => {
    const TreePlugin = createPlugin<Outer, never, unknown>({
      tag: 'test/tree',
      test: (value) => value instanceof Outer,
      parse: {},
      serialize: () => '',
      deserialize: () => undefined as never,
      binary: {
        serialize: (value) => value.inner,
        deserialize: (data) => new Outer(data),
      },
    });
    const plugins = [TreePlugin];
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 200, max: 1_500 }),
        fc.integer({ min: 2, max: 8 }),
        async (count, width) => {
          const nodes: TreeNode[] = [
            { parent: undefined, text: 'a'.repeat(1_000) + 0, children: [] },
          ];
          for (let i = 1; i < count; i++) {
            const parent = nodes[Math.floor((i - 1) / width)];
            const node: TreeNode = { parent, text: 'a'.repeat(1_000) + i, children: [] };
            parent.children.push(node);
            nodes.push(node);
          }
          const errors: unknown[] = [];
          const result = await decode<Outer>([await encode(new Outer(nodes[0]), { plugins })], {
            plugins,
            onError(error) {
              errors.push(error);
            },
          });
          expect(errors).toEqual([]);
          let seen = 0;
          const queue = [result.value.inner as TreeNode];
          for (const node of queue) {
            seen++;
            for (const child of node.children) {
              expect(child.parent).toBe(node);
              queue.push(child);
            }
          }
          expect(seen).toBe(count);
        },
      ),
      { ...FUZZ_PARAMETERS, numRuns: 20 },
    );
  });

  it('stay within the limit however plugin values share them', { timeout: 120_000 }, async () => {
    await fc.assert(
      fc.asyncProperty(sharingArbitrary, async (sharing) => {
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
      nested: 'no',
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

  it.each(['array', 'errors', 'objects', 'promises', 'same error', 'same array'])(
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
        } else if (shape === 'same array') {
          if (i === 0) {
            const id = w.id();
            w.node(ARRAY, id, 1).node(ARRAY_ASSIGN, id, 0, text).node(PENDING, id, 1);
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

  it.each([
    [undefined, false],
    [1024 * 1024 * 1024, true],
  ])(
    'decode a long chain of linked values with maxRepeatedPluginBytes %j: %j',
    async (limit, ok) => {
      const length = 600;
      const w = new Writer();
      const tag = w.string('test/pass');
      const list = w.id();
      w.node(ARRAY, list, length);
      let previous: number | undefined;
      for (let i = 0; i < length; i++) {
        // Each item holds its own text and the item before it.
        const text = w.string(`${i}`.padEnd(1000, '.'));
        const item = w.id();
        w.node(ARRAY, item, 2).node(ARRAY_ASSIGN, item, 0, text);
        if (previous !== undefined) {
          w.node(ARRAY_ASSIGN, item, 1, previous);
        }
        w.node(PENDING, item, previous === undefined ? 1 : 2);
        w.node(ARRAY_ASSIGN, list, i, item);
        previous = item;
      }
      w.node(PENDING, list, length);
      w.node(PLUGIN, w.id(), tag, list).node(ROOT, w.current());
      const chunks = [w.bytes()];
      const errors: unknown[] = [];
      function collect(error: unknown): void {
        errors.push(error);
      }
      await binary
        .deserialize({
          plugins: [PassPlugin],
          maxRepeatedPluginBytes: limit,
          async read() {
            await waitForTasks();
            return chunks.shift();
          },
          onError: collect,
        })
        .catch(collect);
      await waitForTasks();
      if (ok) {
        expect(errors).toEqual([]);
      } else {
        expect(errors[0]).toBeInstanceOf(SerovalBinaryWorkLimitError);
      }
    },
  );

  it('reject a maxRepeatedPluginBytes that is not a size', () => {
    expect(() =>
      binary.createDeserializer({ maxRepeatedPluginBytes: -1, onError() {} }).open(),
    ).toThrow(RangeError);
  });

  it('decode events whose promises settle with the value that holds the stream', async () => {
    const events = 300;
    const w = new Writer();
    const tag = w.string('test/pass');
    const text = w.string('a'.repeat(SIZE));
    const stream = w.id();
    w.node(STREAM, stream).byte(0);
    const post = w.id();
    w.node(ARRAY, post, 2);
    w.node(ARRAY_ASSIGN, post, 0, text).node(ARRAY_ASSIGN, post, 1, stream);
    w.node(PENDING, post, 2);
    w.node(PLUGIN, w.id(), tag, post).node(ROOT, w.current());
    const cut = w.bytes().length;
    const promises: number[] = [];
    for (let i = 0; i < events; i++) {
      // Each event holds a promise that leads back to the post.
      const promise = w.id();
      w.node(PROMISE, promise);
      promises.push(promise);
      const event = w.id();
      w.node(ARRAY, event, 1).node(ARRAY_ASSIGN, event, 0, promise).node(PENDING, event, 1);
      w.node(STREAM_NEXT, stream, event);
    }
    for (const promise of promises) {
      w.node(PROMISE_SUCCESS, promise, post);
    }
    const bytes = w.bytes();
    const chunks = [bytes.subarray(0, cut), bytes.subarray(cut)];
    const errors: unknown[] = [];
    function collect(error: unknown): void {
      errors.push(error);
    }
    const refs = binary.createReferenceMap();
    await binary
      .deserialize({
        refs,
        plugins: [PassPlugin],
        async read() {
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
    expect(limited).toBe(false);
    // A reader that stops at the post reads the text once.
    expect(refs.repeatedPluginBytes).toBeLessThan(SIZE);
  });

  it('follow a long chain of values that each hold a pending promise only once', async () => {
    const length = 20_000;
    const w = new Writer();
    const tag = w.string('test/pass');
    let previous: number | undefined;
    for (let i = 0; i < length; i++) {
      const promise = w.id();
      w.node(PROMISE, promise);
      const item = w.id();
      w.node(ARRAY, item, 2).node(ARRAY_ASSIGN, item, 0, promise);
      if (previous !== undefined) {
        w.node(ARRAY_ASSIGN, item, 1, previous);
      }
      w.node(PENDING, item, previous === undefined ? 1 : 2);
      previous = item;
    }
    // The plugin gets the top of the chain twice.
    const list = w.id();
    w.node(ARRAY, list, 2);
    w.node(ARRAY_ASSIGN, list, 0, previous!).node(ARRAY_ASSIGN, list, 1, previous!);
    w.node(PENDING, list, 2);
    w.node(PLUGIN, w.id(), tag, list).node(ROOT, w.current());
    const bytes = w.bytes();
    const refs = binary.createReferenceMap();
    const chunks = [bytes];
    // The promises never settle, so the payload ends with an error.
    await binary
      .deserialize({
        refs,
        plugins: [PassPlugin],
        async read() {
          await waitForTasks();
          return chunks.shift();
        },
        onError() {},
      })
      .catch(() => {});
    // The steps grow with the chain, not with its square.
    expect(refs.walkSteps).toBeLessThan(length * 20);
  });

  it('decode many pages that each name one shared value and a promise for the next', async () => {
    const pages = 3000;
    const w = new Writer();
    const tag = w.string('test/pass');
    const label = w.string('label');
    const schema = w.id();
    w.node(ARRAY, schema, 1).node(ARRAY_ASSIGN, schema, 0, label).node(PENDING, schema, 1);
    let promise = w.id();
    w.node(PROMISE, promise);
    const first = w.id();
    w.node(ARRAY, first, 2);
    w.node(ARRAY_ASSIGN, first, 0, schema).node(ARRAY_ASSIGN, first, 1, promise);
    w.node(PENDING, first, 2);
    w.node(PLUGIN, w.id(), tag, first).node(ROOT, w.current());
    const cut = w.bytes().length;
    for (let i = 0; i < pages; i++) {
      const text = w.string(`page ${i}`);
      const next = w.id();
      w.node(PROMISE, next);
      const page = w.id();
      w.node(ARRAY, page, 3).node(ARRAY_ASSIGN, page, 0, schema);
      w.node(ARRAY_ASSIGN, page, 1, text).node(ARRAY_ASSIGN, page, 2, next);
      w.node(PENDING, page, 3).node(PROMISE_SUCCESS, promise, page);
      promise = next;
    }
    w.node(PROMISE_SUCCESS, promise, label);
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
          await waitForTasks();
          return chunks.shift();
        },
        onError: collect,
      })
      .catch(collect);
    await waitForTasks();
    expect(errors).toEqual([]);
  });

  it.each([
    // What each event of the feed names next to the value, and what the
    // stream inside the value sends.
    { child: false, text: false },
    { child: true, text: false },
    { child: false, text: true },
  ])('walk a value with an open stream once for each event that names it: %j', async (shape) => {
    const messages = 2000;
    const w = new Writer();
    const tag = w.string('test/pass');
    const feed = w.id();
    w.node(STREAM, feed).byte(0);
    w.node(PLUGIN, w.id(), tag, feed).node(ROOT, w.current());
    const presence = w.id();
    w.node(STREAM, presence).byte(0);
    const room = w.id();
    w.node(ARRAY, room, 1).node(ARRAY_ASSIGN, room, 0, presence).node(PENDING, room, 1);
    const cut = w.bytes().length;
    for (let i = 0; i < messages; i++) {
      const text = w.string(`message ${i}`);
      const message = w.id();
      w.node(ARRAY, message, 3).node(ARRAY_ASSIGN, message, 0, room);
      w.node(ARRAY_ASSIGN, message, 1, text);
      w.node(ARRAY_ASSIGN, message, 2, shape.child ? presence : text);
      w.node(PENDING, message, 3);
      // An event with no byte size only costs steps. A short string is read
      // again through every message, which the byte limit allows here.
      let mark = text;
      if (!shape.text) {
        mark = w.id();
        w.node(WK_SYMBOL, mark).byte(ASYNC_ITERATOR_TAG);
      }
      w.node(STREAM_NEXT, feed, message).node(STREAM_NEXT, presence, mark);
    }
    w.node(STREAM_RETURN, presence, tag).node(STREAM_RETURN, feed, tag);
    const bytes = w.bytes();
    const chunks = [bytes.subarray(0, cut), bytes.subarray(cut)];
    const refs = binary.createReferenceMap();
    const errors: unknown[] = [];
    function collect(error: unknown): void {
      errors.push(error);
    }
    await binary
      .deserialize({
        refs,
        plugins: [PassPlugin],
        async read() {
          await waitForTasks();
          return chunks.shift();
        },
        onError: collect,
      })
      .catch(collect);
    await waitForTasks();
    expect(errors).toEqual([]);
    expect(refs.walkSteps).toBeLessThan(messages * 40);
  });

  it('search a value with pending promises once while another stream has sent a value', async () => {
    const rows = 3000;
    const w = new Writer();
    const tag = w.string('test/pass');
    const ticker = w.id();
    w.node(STREAM, ticker).byte(0);
    w.node(PLUGIN, w.id(), tag, ticker);
    const board = w.id();
    w.node(ARRAY, board, 60);
    const cells: number[] = [];
    for (let i = 0; i < 60; i++) {
      const cell = w.id();
      cells.push(cell);
      w.node(PROMISE, cell).node(ARRAY_ASSIGN, board, i, cell);
    }
    w.node(PENDING, board, 60);
    w.node(PLUGIN, w.id(), tag, board);
    const cut = w.bytes().length;
    w.node(STREAM_NEXT, ticker, w.string('tick'));
    const list = w.id();
    w.node(ARRAY, list, rows);
    for (let i = 0; i < rows; i++) {
      w.node(ARRAY_ASSIGN, list, i, board);
    }
    w.node(PENDING, list, rows);
    w.node(PLUGIN, w.id(), tag, list).node(ROOT, w.current());
    for (const cell of cells) {
      w.node(PROMISE_SUCCESS, cell, tag);
    }
    w.node(STREAM_RETURN, ticker, tag);
    const bytes = w.bytes();
    const chunks = [bytes.subarray(0, cut), bytes.subarray(cut)];
    const refs = binary.createReferenceMap();
    const errors: unknown[] = [];
    function collect(error: unknown): void {
      errors.push(error);
    }
    await binary
      .deserialize({
        refs,
        plugins: [PassPlugin],
        async read() {
          await waitForTasks();
          return chunks.shift();
        },
        onError: collect,
      })
      .catch(collect);
    await waitForTasks();
    expect(errors).toEqual([]);
    expect(refs.walkSteps).toBeLessThan(rows * 20);
  });

  it('read a value with many open streams once after one of them sent a value', async () => {
    const rows = 3000;
    const w = new Writer();
    const tag = w.string('test/pass');
    const board = w.id();
    w.node(ARRAY, board, 60);
    const streams: number[] = [];
    for (let i = 0; i < 60; i++) {
      const stream = w.id();
      streams.push(stream);
      w.node(STREAM, stream).byte(0).node(ARRAY_ASSIGN, board, i, stream);
    }
    w.node(PENDING, board, 60);
    w.node(PLUGIN, w.id(), tag, board);
    const cut = w.bytes().length;
    w.node(STREAM_NEXT, streams[0], w.string('tick'));
    const list = w.id();
    w.node(ARRAY, list, rows);
    for (let i = 0; i < rows; i++) {
      w.node(ARRAY_ASSIGN, list, i, board);
    }
    w.node(PENDING, list, rows);
    w.node(PLUGIN, w.id(), tag, list).node(ROOT, w.current());
    for (const stream of streams) {
      w.node(STREAM_RETURN, stream, tag);
    }
    const bytes = w.bytes();
    const chunks = [bytes.subarray(0, cut), bytes.subarray(cut)];
    const refs = binary.createReferenceMap();
    const errors: unknown[] = [];
    function collect(error: unknown): void {
      errors.push(error);
    }
    await binary
      .deserialize({
        refs,
        plugins: [PassPlugin],
        async read() {
          await waitForTasks();
          return chunks.shift();
        },
        onError: collect,
      })
      .catch(collect);
    await waitForTasks();
    expect(errors).toEqual([]);
    expect(refs.walkSteps).toBeLessThan(rows * 20);
  });

  it('count what a container gets after a plugin got it before it was closed', async () => {
    const w = new Writer();
    const tag = w.string('test/pass');
    const short = w.string('x');
    const holder = w.id();
    w.node(ARRAY, holder, 1);
    // The item is named before it is declared, and is still open when the
    // plugin gets the holder.
    const late = w.id();
    w.node(ARRAY_ASSIGN, holder, 0, late).node(PENDING, holder, 1);
    w.node(PLUGIN, w.id(), tag, holder);
    w.node(ARRAY, late, 2).node(ARRAY_ASSIGN, late, 0, short);
    const cut = w.bytes().length;
    w.node(ARRAY_ASSIGN, late, 1, w.string('a'.repeat(SIZE))).node(PENDING, late, 2);
    const list = w.id();
    w.node(ARRAY, list, COUNT);
    for (let i = 0; i < COUNT; i++) {
      w.node(ARRAY_ASSIGN, list, i, late);
    }
    w.node(PENDING, list, COUNT);
    w.node(PLUGIN, w.id(), tag, list).node(ROOT, w.current());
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

  it('count the value of a plugin that was not built when its holder was counted', async () => {
    const w = new Writer();
    const pass = w.string('test/pass');
    const last = w.string('test/last');
    const large = w.string('a'.repeat(SIZE));
    const early = w.id();
    w.node(PLUGIN, early, pass, w.string('x'));
    // The holder names the plugin whose data it is part of.
    const holder = w.id();
    const data = w.id();
    const owner = w.id();
    w.node(ARRAY, holder, 2)
      .node(ARRAY_ASSIGN, holder, 0, early)
      .node(ARRAY_ASSIGN, holder, 1, owner)
      .node(PENDING, holder, 2);
    w.node(ARRAY, data, 2)
      .node(ARRAY_ASSIGN, data, 0, holder)
      .node(ARRAY_ASSIGN, data, 1, large)
      .node(PENDING, data, 2);
    // The plugin hands on the large string as its value.
    w.node(PLUGIN, owner, last, data);
    const cut = w.bytes().length;
    const list = w.id();
    w.node(ARRAY, list, COUNT);
    for (let i = 0; i < COUNT; i++) {
      w.node(ARRAY_ASSIGN, list, i, holder);
    }
    w.node(PENDING, list, COUNT);
    w.node(PLUGIN, w.id(), pass, list).node(ROOT, w.current());
    const bytes = w.bytes();
    const errors = await collectErrors([bytes.subarray(0, cut), bytes.subarray(cut)]);
    expect(hasError(errors, SerovalBinaryWorkLimitError)).toBe(true);
  });

  it('count a plugin value that is built after the data that names it was handed over', async () => {
    const w = new Writer();
    const pass = w.string('test/pass');
    const slow = w.string('test/slow');
    const large = w.string('a'.repeat(SIZE));
    const early = w.id();
    w.node(PLUGIN, early, slow, w.string('x'));
    const data = w.id();
    const owner = w.id();
    const late = w.id();
    // The data names its own plugin, and after it a plugin many times that
    // is declared later and hands on a large string.
    w.node(ARRAY, data, COUNT + 2)
      .node(ARRAY_ASSIGN, data, 0, early)
      .node(ARRAY_ASSIGN, data, 1, owner);
    for (let i = 0; i < COUNT; i++) {
      w.node(ARRAY_ASSIGN, data, i + 2, late);
    }
    w.node(PENDING, data, COUNT + 2);
    w.node(PLUGIN, owner, pass, data);
    w.node(PLUGIN, late, slow, large).node(ROOT, owner);
    const errors = await collectErrors([w.bytes()]);
    expect(hasError(errors, SerovalBinaryWorkLimitError)).toBe(true);
  });

  it('count a late value below two values that name each other after another stream sent', async () => {
    const w = new Writer();
    const pass = w.string('test/pass');
    const slow = w.string('test/slow');
    const short = w.string('x');
    const first = w.id();
    const second = w.id();
    w.node(STREAM, first).byte(0).node(STREAM, second).byte(0);
    const waiting = w.id();
    w.node(PLUGIN, waiting, slow, short);
    // Two values name each other. The inner one holds the first stream, the
    // outer one the second stream and a plugin that is declared after it.
    const inner = w.id();
    const outer = w.id();
    const early = w.id();
    w.node(ARRAY, inner, 2).node(ARRAY, outer, 4);
    w.node(ARRAY_ASSIGN, inner, 0, first).node(ARRAY_ASSIGN, inner, 1, outer);
    w.node(PENDING, inner, 2);
    w.node(ARRAY_ASSIGN, outer, 3, waiting).node(ARRAY_ASSIGN, outer, 0, inner);
    w.node(ARRAY_ASSIGN, outer, 1, early).node(ARRAY_ASSIGN, outer, 2, second);
    w.node(PENDING, outer, 4);
    w.node(PLUGIN, early, pass, inner);
    const cuts = [w.bytes().length];
    // A plugin gets the outer value many times.
    const list = w.id();
    w.node(ARRAY, list, COUNT);
    for (let i = 0; i < COUNT; i++) {
      w.node(ARRAY_ASSIGN, list, i, outer);
    }
    w.node(PENDING, list, COUNT).node(PLUGIN, w.id(), pass, list);
    cuts.push(w.bytes().length);
    // The second stream sends first, then the first one sends a large value.
    w.node(STREAM_NEXT, second, w.string('b'.repeat(200)));
    cuts.push(w.bytes().length);
    w.node(STREAM_NEXT, first, w.string('a'.repeat(SIZE)));
    cuts.push(w.bytes().length);
    w.node(STREAM_RETURN, first, short).node(STREAM_RETURN, second, short).node(ROOT, short);
    const bytes = w.bytes();
    const chunks: Uint8Array[] = [];
    let start = 0;
    for (const end of cuts) {
      chunks.push(bytes.subarray(start, end));
      start = end;
    }
    chunks.push(bytes.subarray(start));
    const errors = await collectErrors(chunks);
    expect(hasError(errors, SerovalBinaryWorkLimitError)).toBe(true);
  });

  it('count what a stream sends when the value only seemed to hold the stream', async () => {
    const w = new Writer();
    const pass = w.string('test/pass');
    const key = w.string('k');
    // Small enough that getting it once for each plugin stays within the limit.
    const large = w.string('a'.repeat(65536));
    const stream = w.id();
    w.node(STREAM, stream).byte(0);
    const item = w.id();
    w.node(ARRAY, item, 1).node(ARRAY_ASSIGN, item, 0, large).node(PENDING, item, 1);
    const list = w.id();
    w.node(ARRAY, list, COUNT);
    for (let i = 0; i < COUNT; i++) {
      w.node(ARRAY_ASSIGN, list, i, item);
    }
    w.node(PENDING, list, COUNT);
    // The second entry replaces the first, so the Map does not hold the
    // stream.
    const map = w.id();
    w.node(MAP, map).node(MAP_SET, map, key, stream).node(MAP_SET, map, key, list);
    w.node(PENDING, map, 2);
    w.node(PLUGIN, w.id(), pass, map).node(PLUGIN, w.id(), pass, stream);
    const cuts = [w.bytes().length];
    w.node(STREAM_NEXT, stream, map);
    cuts.push(w.bytes().length);
    for (let i = 0; i < COUNT; i++) {
      w.node(PLUGIN, w.id(), pass, stream);
    }
    w.node(STREAM_RETURN, stream, key).node(ROOT, key);
    const errors = await collectErrors(splitBytes(w.bytes(), cuts));
    expect(hasError(errors, SerovalBinaryWorkLimitError)).toBe(true);
  });

  it('count a value that holds its stream and has a plugin that was not built', async () => {
    const w = new Writer();
    const pass = w.string('test/pass');
    const slow = w.string('test/slow');
    const short = w.string('x');
    // Small enough that getting it once for each plugin stays within the limit.
    const large = w.string('a'.repeat(65536));
    const stream = w.id();
    w.node(STREAM, stream).byte(0);
    const item = w.id();
    w.node(ARRAY, item, 1).node(ARRAY_ASSIGN, item, 0, large).node(PENDING, item, 1);
    const waiting = w.id();
    w.node(PLUGIN, waiting, slow, short);
    // The value names the plugin that gets it, so no weight of it is kept.
    const value = w.id();
    const owner = w.id();
    w.node(ARRAY, value, COUNT + 3);
    w.node(ARRAY_ASSIGN, value, 0, waiting).node(ARRAY_ASSIGN, value, 1, owner);
    w.node(ARRAY_ASSIGN, value, 2, stream);
    for (let i = 0; i < COUNT; i++) {
      w.node(ARRAY_ASSIGN, value, i + 3, item);
    }
    w.node(PENDING, value, COUNT + 3).node(PLUGIN, owner, pass, value);
    for (let i = 0; i < COUNT; i++) {
      w.node(PLUGIN, w.id(), pass, stream);
    }
    const cuts = [w.bytes().length];
    w.node(STREAM_NEXT, stream, value);
    cuts.push(w.bytes().length);
    w.node(STREAM_RETURN, stream, short).node(ROOT, short);
    const errors = await collectErrors(splitBytes(w.bytes(), cuts));
    expect(hasError(errors, SerovalBinaryWorkLimitError)).toBe(true);
  });

  it('count what a stream sends when a write of the stream into the value failed', async () => {
    const w = new Writer();
    const pass = w.string('test/pass');
    const first = w.string('a');
    const second = w.string('b');
    // Small enough that getting it once for each plugin stays within the limit.
    const large = w.string('a'.repeat(65536));
    const item = w.id();
    w.node(ARRAY, item, 1).node(ARRAY_ASSIGN, item, 0, large).node(PENDING, item, 1);
    const list = w.id();
    w.node(ARRAY, list, COUNT);
    for (let i = 0; i < COUNT; i++) {
      w.node(ARRAY_ASSIGN, list, i, item);
    }
    w.node(PENDING, list, COUNT);
    // The object names the stream before it is declared, so that write fails
    // and the object does not hold the stream.
    const value = w.id();
    const stream = w.id();
    w.node(OBJECT, value).node(OBJECT_ASSIGN, value, first, stream);
    w.node(OBJECT_ASSIGN, value, second, list).node(PENDING, value, 2);
    w.node(STREAM, stream).byte(0);
    w.node(PLUGIN, w.id(), pass, value).node(PLUGIN, w.id(), pass, stream);
    const cuts = [w.bytes().length];
    w.node(STREAM_NEXT, stream, value);
    cuts.push(w.bytes().length);
    for (let i = 0; i < COUNT; i++) {
      w.node(PLUGIN, w.id(), pass, stream);
    }
    w.node(STREAM_RETURN, stream, first).node(ROOT, first);
    const errors = await collectErrors(splitBytes(w.bytes(), cuts));
    expect(hasError(errors, SerovalBinaryWorkLimitError)).toBe(true);
  });

  // Writes an array of the given ids and returns its id.
  function writeArray(w: Writer, items: number[]): number {
    const id = w.id();
    w.node(ARRAY, id, items.length);
    for (let i = 0; i < items.length; i++) {
      w.node(ARRAY_ASSIGN, id, i, items[i]);
    }
    w.node(PENDING, id, items.length);
    return id;
  }

  function writeStream(w: Writer): number {
    const id = w.id();
    w.node(STREAM, id).byte(0);
    return id;
  }

  it('count what a stream below a stream that holds itself sends later', async () => {
    const w = new Writer();
    const pass = w.string('test/pass');
    const short = w.string('x');
    // Small enough that getting it once for each plugin stays within the limit.
    const large = w.string('a'.repeat(65536));
    const first = writeStream(w);
    const second = writeStream(w);
    const third = writeStream(w);
    const item = writeArray(w, [third]);
    const list = writeArray(
      w,
      Array.from({ length: 100 }, () => item),
    );
    const value = writeArray(w, [first, second]);
    w.node(PLUGIN, w.id(), pass, value);
    const cuts = [w.bytes().length];
    // Every way to the first stream leads through the value that it sends.
    w.node(STREAM_NEXT, first, value).node(STREAM_NEXT, first, list);
    cuts.push(w.bytes().length);
    w.node(STREAM_NEXT, third, large);
    cuts.push(w.bytes().length);
    for (let i = 0; i < 60; i++) {
      w.node(PLUGIN, w.id(), pass, first);
    }
    cuts.push(w.bytes().length);
    w.node(STREAM_RETURN, first, short).node(ROOT, short);
    const errors = await collectErrors(splitBytes(w.bytes(), cuts));
    expect(hasError(errors, SerovalBinaryWorkLimitError)).toBe(true);
  });

  it('count what a stream sends later below a value that leads back to another stream', async () => {
    const w = new Writer();
    const pass = w.string('test/pass');
    const short = w.string('x');
    const large = w.string('a'.repeat(65536));
    const first = writeStream(w);
    const second = writeStream(w);
    const third = writeStream(w);
    // The second stream sends the value that holds it.
    const held = writeArray(w, [second, third]);
    w.node(PLUGIN, w.id(), pass, held);
    const cuts = [w.bytes().length];
    w.node(STREAM_NEXT, second, held);
    cuts.push(w.bytes().length);
    for (let i = 0; i < 8; i++) {
      w.node(PLUGIN, w.id(), pass, first);
    }
    const items = [first];
    for (let i = 0; i < 1000; i++) {
      items.push(second);
    }
    const value = writeArray(w, items);
    cuts.push(w.bytes().length);
    w.node(STREAM_NEXT, first, value);
    cuts.push(w.bytes().length);
    w.node(STREAM_NEXT, second, large);
    w.node(STREAM_RETURN, first, short).node(ROOT, short);
    const errors = await collectErrors(splitBytes(w.bytes(), cuts));
    expect(hasError(errors, SerovalBinaryWorkLimitError)).toBe(true);
  });

  it('count a value that leads back to its stream each time the stream sends it', async () => {
    const w = new Writer();
    const pass = w.string('test/pass');
    const short = w.string('x');
    const large = w.string('a'.repeat(65536));
    const first = writeStream(w);
    const second = writeStream(w);
    const third = writeStream(w);
    const held = writeArray(w, [first, second]);
    w.node(PLUGIN, w.id(), pass, held);
    const cuts = [w.bytes().length];
    w.node(STREAM_NEXT, first, held);
    const value = writeArray(w, [first, third]);
    cuts.push(w.bytes().length);
    for (let i = 0; i < 2000; i++) {
      w.node(STREAM_NEXT, first, value);
    }
    cuts.push(w.bytes().length);
    w.node(STREAM_NEXT, third, large);
    w.node(STREAM_RETURN, first, short).node(ROOT, short);
    const errors = await collectErrors(splitBytes(w.bytes(), cuts));
    expect(hasError(errors, SerovalBinaryWorkLimitError)).toBe(true);
  });

  it('count a value that holds its stream for plugins that get the stream later', async () => {
    const w = new Writer();
    const pass = w.string('test/pass');
    const short = w.string('x');
    // Small enough that getting it once for each plugin stays within the limit.
    const large = w.string('a'.repeat(65536));
    const item = w.id();
    w.node(ARRAY, item, 1).node(ARRAY_ASSIGN, item, 0, large).node(PENDING, item, 1);
    const stream = w.id();
    w.node(STREAM, stream).byte(0);
    const value = w.id();
    w.node(ARRAY, value, COUNT + 1).node(ARRAY_ASSIGN, value, 0, stream);
    for (let i = 0; i < COUNT; i++) {
      w.node(ARRAY_ASSIGN, value, i + 1, item);
    }
    w.node(PENDING, value, COUNT + 1).node(PLUGIN, w.id(), pass, stream);
    const cuts = [w.bytes().length];
    w.node(STREAM_NEXT, stream, value);
    cuts.push(w.bytes().length);
    // These get the stream after it sent the value.
    for (let i = 0; i < COUNT; i++) {
      w.node(PLUGIN, w.id(), pass, stream);
    }
    w.node(STREAM_RETURN, stream, short).node(ROOT, short);
    const errors = await collectErrors(splitBytes(w.bytes(), cuts));
    expect(hasError(errors, SerovalBinaryWorkLimitError)).toBe(true);
  });

  it('count a value each time a stream sends it again', async () => {
    const w = new Writer();
    const pass = w.string('test/pass');
    const short = w.string('x');
    const large = w.string('a'.repeat(SIZE));
    const stream = w.id();
    w.node(STREAM, stream).byte(0).node(PLUGIN, w.id(), pass, stream);
    const cuts = [w.bytes().length];
    for (let i = 0; i < COUNT; i++) {
      w.node(STREAM_NEXT, stream, large);
    }
    w.node(STREAM_RETURN, stream, short).node(ROOT, short);
    const errors = await collectErrors(splitBytes(w.bytes(), cuts));
    expect(hasError(errors, SerovalBinaryWorkLimitError)).toBe(true);
  });

  it('count the values that a stream sent again for a plugin that gets it later', async () => {
    const w = new Writer();
    const pass = w.string('test/pass');
    const short = w.string('x');
    const large = w.string('a'.repeat(SIZE));
    const stream = w.id();
    w.node(STREAM, stream).byte(0);
    for (let i = 0; i < COUNT; i++) {
      w.node(STREAM_NEXT, stream, large);
    }
    const cuts = [w.bytes().length];
    w.node(PLUGIN, w.id(), pass, stream);
    w.node(STREAM_RETURN, stream, short).node(ROOT, short);
    const errors = await collectErrors(splitBytes(w.bytes(), cuts));
    expect(hasError(errors, SerovalBinaryWorkLimitError)).toBe(true);
  });

  it('refuse plugin data that holds a container that is still open', async () => {
    const w = new Writer();
    const tag = w.string('test/pass');
    const large = w.string('a'.repeat(SIZE));
    const early = w.id();
    w.node(PLUGIN, early, tag, w.string('x'));
    const data = w.id();
    const owner = w.id();
    const late = w.id();
    // The data names a container many times before it is declared. The
    // container names the plugin, so the plugin does not wait for it.
    w.node(ARRAY, data, COUNT + 1).node(ARRAY_ASSIGN, data, 0, early);
    for (let i = 1; i <= COUNT; i++) {
      w.node(ARRAY_ASSIGN, data, i, late);
    }
    w.node(PENDING, data, COUNT + 1);
    w.node(PLUGIN, owner, tag, data);
    w.node(ARRAY, late, 2).node(ARRAY_ASSIGN, late, 0, owner);
    const cut = w.bytes().length;
    w.node(ARRAY_ASSIGN, late, 1, large).node(PENDING, late, 2).node(ROOT, owner);
    const bytes = w.bytes();
    const errors = await collectErrors([bytes.subarray(0, cut), bytes.subarray(cut)]);
    expect(hasError(errors, SerovalMalformedBinaryTypeError)).toBe(true);
  });

  it('count a late value for plugins that reach its stream through a cycle', async () => {
    const w = new Writer();
    const tag = w.string('test/pass');
    const short = w.string('x');
    // Two values name each other, and each holds a stream.
    const first = w.id();
    const second = w.id();
    const stream = w.id();
    const other = w.id();
    w.node(ARRAY, first, 2).node(ARRAY, second, 2);
    w.node(STREAM, stream).byte(0).node(STREAM, other).byte(0);
    w.node(ARRAY_ASSIGN, first, 0, second).node(ARRAY_ASSIGN, first, 1, stream);
    w.node(PENDING, first, 2);
    w.node(ARRAY_ASSIGN, second, 0, first).node(ARRAY_ASSIGN, second, 1, other);
    w.node(PENDING, second, 2);
    const cuts: number[] = [];
    function cut(): void {
      cuts.push(w.bytes().length);
    }
    function list(item: number): number {
      const id = w.id();
      w.node(ARRAY, id, 1).node(ARRAY_ASSIGN, id, 0, item).node(PENDING, id, 1);
      return id;
    }
    // Plugins get both, from either side, before and after one stream ends.
    w.node(PLUGIN, w.id(), tag, first);
    cut();
    w.node(PLUGIN, w.id(), tag, second);
    cut();
    w.node(STREAM_RETURN, other, list(second));
    cut();
    w.node(PLUGIN, w.id(), tag, first);
    cut();
    w.node(PLUGIN, w.id(), tag, second);
    cut();
    const holder = list(second);
    w.node(PLUGIN, w.id(), tag, holder);
    cut();
    w.node(STREAM_NEXT, stream, short);
    cut();
    // Many more plugins reach the open stream through the second value.
    const outer = list(holder);
    for (let i = 0; i < COUNT; i++) {
      w.node(PLUGIN, w.id(), tag, outer);
    }
    cut();
    w.node(STREAM_NEXT, stream, w.string('a'.repeat(SIZE))).node(STREAM_RETURN, stream, short);
    w.node(ARRAY, w.id(), 0).node(PENDING, w.current(), 0).node(ROOT, w.current());
    const bytes = w.bytes();
    const chunks: Uint8Array[] = [];
    let start = 0;
    for (const end of cuts) {
      chunks.push(bytes.subarray(start, end));
      start = end;
    }
    chunks.push(bytes.subarray(start));
    const errors = await collectErrors(chunks);
    expect(hasError(errors, SerovalBinaryWorkLimitError)).toBe(true);
  });

  it('stop every later payload of a session once one passed the limit', async () => {
    const first = new Writer();
    const tag = first.string('test/pass');
    const text = first.string('a'.repeat(SIZE));
    const list = first.id();
    first.node(ARRAY, list, COUNT);
    for (let i = 0; i < COUNT; i++) {
      first.node(ARRAY_ASSIGN, list, i, text);
    }
    first.node(PENDING, list, COUNT);
    first.node(PLUGIN, first.id(), tag, list).node(ROOT, first.current());
    // The next payload uses new ids and only hands over one short string.
    const second = new Writer();
    while (second.current() < first.current()) {
      second.id();
    }
    const small = second.string('x');
    second.node(PLUGIN, second.id(), tag, small).node(ROOT, second.current());
    const session = binary.createDeserializer({ plugins: [PassPlugin], onError() {} });
    const results: boolean[] = [];
    for (const bytes of [first.bytes(), second.bytes()]) {
      const errors: unknown[] = [];
      const payload = session.open({
        onError(error) {
          errors.push(error);
        },
      });
      payload.result.catch(() => {});
      try {
        payload.push(bytes);
        payload.end();
      } catch (error) {
        errors.push(error);
      }
      await waitForTasks();
      let limited = false;
      for (const error of errors) {
        limited ||= error instanceof SerovalBinaryWorkLimitError;
      }
      results.push(limited);
    }
    expect(results).toEqual([true, true]);
  });

  it('count a stream below two values that name each other before one is complete', async () => {
    const w = new Writer();
    const tag = w.string('test/pass');
    const stream = w.id();
    w.node(STREAM, stream).byte(0);
    const one = w.id();
    w.node(ARRAY, one, 2);
    const other = w.id();
    w.node(ARRAY, other, 3);
    // The last item of `other` is declared after plugins got both values.
    const late = w.id();
    w.node(ARRAY_ASSIGN, one, 0, other).node(ARRAY_ASSIGN, one, 1, stream).node(PENDING, one, 2);
    w.node(ARRAY_ASSIGN, other, 0, one).node(ARRAY_ASSIGN, other, 1, stream);
    w.node(ARRAY_ASSIGN, other, 2, late).node(PENDING, other, 3);
    w.node(PLUGIN, w.id(), tag, one).node(PLUGIN, w.id(), tag, other);
    const cuts = [w.bytes().length];
    w.node(STRING, late).uint(1).raw(Uint8Array.of(120));
    w.node(PLUGIN, w.id(), tag, other);
    const holder = w.id();
    w.node(ARRAY, holder, 1).node(ARRAY_ASSIGN, holder, 0, one).node(PENDING, holder, 1);
    w.node(PLUGIN, w.id(), tag, holder);
    cuts.push(w.bytes().length);
    const text = w.string('a'.repeat(SIZE));
    w.node(STREAM_NEXT, stream, text);
    cuts.push(w.bytes().length);
    const list = w.id();
    w.node(ARRAY, list, COUNT);
    for (let i = 0; i < COUNT; i++) {
      w.node(ARRAY_ASSIGN, list, i, holder);
    }
    w.node(PENDING, list, COUNT);
    w.node(PLUGIN, w.id(), tag, list).node(ROOT, w.current());
    const bytes = w.bytes();
    const chunks: Uint8Array[] = [];
    let start = 0;
    for (const end of [...cuts, bytes.length]) {
      chunks.push(bytes.subarray(start, end));
      start = end;
    }
    const errors: unknown[] = [];
    function collect(error: unknown): void {
      errors.push(error);
    }
    await binary
      .deserialize({
        plugins: [PassPlugin],
        async read() {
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
