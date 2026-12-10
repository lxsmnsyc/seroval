import { assert, describe, expect, it } from 'vitest';
import {
  type Plugin,
  type PluginInfo,
  type SerovalNode,
  type Stream,
  createPlugin,
  createStream,
  crossSerializeAsync,
  deserialize,
  fromCrossJSON,
  fromJSON,
  serializeAsync,
  toCrossJSONAsync,
  toJSONAsync,
} from '../src';
import { evaluateCross, streamCross, streamCrossJSON } from './utils/cross';

type Root = { s: Stream<unknown> };

const wait = async (ms: number): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const later = async <T>(value: T, ms: number): Promise<T> => {
  await wait(ms);
  return value;
};

interface Listenable {
  on(listener: {
    next(value: unknown): void;
    throw(value: unknown): void;
    return(value: unknown): void;
  }): unknown;
}

function isListenable(value: unknown): value is Listenable {
  return isRecord(value) && typeof value.on === 'function';
}

async function collectEvents(stream: Listenable): Promise<unknown[]> {
  return new Promise<unknown[]>((resolve) => {
    const seen: unknown[] = [];
    stream.on({
      next(value) {
        seen.push(value);
      },
      throw(value) {
        resolve([...seen, value]);
      },
      return(value) {
        resolve([...seen, value]);
      },
    });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readMap(value: unknown): Map<unknown, unknown> {
  assert(value instanceof Map);
  return value;
}

async function readPromise(value: unknown): Promise<unknown> {
  assert(value instanceof Promise);
  const result: unknown = await value;
  return result;
}

function readField(event: unknown, name: string): unknown {
  assert(isRecord(event));
  return event[name];
}

type Decode = (source: unknown) => Promise<Stream<unknown>>;

// oxlint-disable-next-line no-explicit-any -- Plugin is invariant, so any is needed to hold every plugin.
type AnyPlugin = Plugin<any, any>;

function createModes(plugins?: AnyPlugin[]): Record<string, Decode> {
  return {
    serializeAsync: async (source) =>
      deserialize<Root>(await serializeAsync({ s: source }, { plugins })).s,
    crossSerializeAsync: async (source) =>
      evaluateCross<Root>(await crossSerializeAsync({ s: source }, { plugins })).s,
    toJSONAsync: async (source) =>
      fromJSON<Root>(await toJSONAsync({ s: source }, { plugins }), { plugins }).s,
    toCrossJSONAsync: async (source) =>
      fromCrossJSON<Root>(await toCrossJSONAsync({ s: source }, { plugins }), {
        refs: new Map(),
        plugins,
      }).s,
  };
}

const MODES = createModes();

const HOLDERS: Record<string, [(shared: object) => unknown, (event: unknown) => unknown]> = {
  'map value': [
    (o) => ({ a: new Map([['k', o]]) }),
    (e) => {
      const a = readField(e, 'a');
      assert(a instanceof Map);
      const value: unknown = a.get('k');
      return value;
    },
  ],
  'map key': [
    (o) => ({ a: new Map([[o, 1]]) }),
    (e) => {
      const a = readField(e, 'a');
      assert(a instanceof Map);
      const keys: unknown[] = [...a.keys()];
      return keys[0];
    },
  ],
  set: [
    (o) => ({ a: new Set([o]) }),
    (e) => {
      const a = readField(e, 'a');
      assert(a instanceof Set);
      const items: unknown[] = [...a];
      return items[0];
    },
  ],
  'plain object': [
    (o) => ({ a: { k: o } }),
    (e) => {
      const a = readField(e, 'a');
      assert(isRecord(a));
      return a.k;
    },
  ],
  array: [
    (o) => ({ a: [o] }),
    (e) => {
      const a = readField(e, 'a');
      assert(Array.isArray(a));
      const items: unknown[] = a;
      return items[0];
    },
  ],
};

describe('a value shared by several stream events', () => {
  for (const [mode, decode] of Object.entries(MODES)) {
    for (const [name, [make, pick]] of Object.entries(HOLDERS)) {
      it(`decodes one object held by a ${name} (${mode})`, async () => {
        const shared = { s: 1 };
        const stream = createStream<unknown>();
        stream.next(make(shared));
        stream.return({ b: shared });
        const seen = await collectEvents(await decode(stream));
        const first = pick(seen[0]);
        expect(first).toEqual({ s: 1 });
        expect(first).toBe(readField(seen[1], 'b'));
      });
    }
  }

  for (const [mode, decode] of Object.entries(MODES)) {
    it(`defines the typed array helper before its first use (${mode})`, async () => {
      const inner = createStream<unknown>();
      const outer = createStream<unknown>();
      outer.next(inner);
      outer.throw(new DataView(new ArrayBuffer(2)));
      setTimeout(() => {
        inner.throw([new DataView(new ArrayBuffer(2))]);
      }, 5);
      const seen = await collectEvents(await decode(outer));
      expect(seen[1]).toBeInstanceOf(DataView);
      assert(isListenable(seen[0]));
      const innerSeen = await collectEvents(seen[0]);
      expect(innerSeen[0]).toBeInstanceOf(Array);
    });
  }

  for (const [mode, decode] of Object.entries(MODES)) {
    it(`keeps one object across promise results (${mode})`, async () => {
      const shared = { s: 1 };
      const stream = createStream<unknown>();
      stream.next({ p: later(new Map([['k', shared]]), 15) });
      stream.next({ q: Promise.resolve({ inner: new Set([shared]) }) });
      stream.return({ b: shared });
      const seen = await collectEvents(await decode(stream));
      const p = readMap(await readPromise(readField(seen[0], 'p')));
      const q = await readPromise(readField(seen[1], 'q'));
      const inner = readField(q, 'inner');
      assert(inner instanceof Set);
      const items: unknown[] = [...inner];
      const b = readField(seen[2], 'b');
      expect(p.get('k')).toBe(b);
      expect(items[0]).toBe(b);
    });

    it(`keeps a cycle through the moved value (${mode})`, async () => {
      // `parent` and `child` point at each other. The short later event reaches
      // them first, the deeper earlier event holds them first in output order.
      const parent: { child?: unknown; name: string } = { name: 'parent' };
      const child = { parent, name: 'child', self: null as unknown };
      child.self = child;
      parent.child = child;
      const stream = createStream<unknown>();
      stream.next({ a: new Map([['k', new Set([child])]]) });
      stream.next({ b: parent });
      stream.return({ c: child });
      const seen = await collectEvents(await decode(stream));
      const map = readMap(readField(seen[0], 'a'));
      const held: unknown = map.get('k');
      assert(held instanceof Set);
      const items: unknown[] = [...held];
      const moved = items[0];
      expect(readField(moved, 'name')).toBe('child');
      expect(readField(moved, 'self')).toBe(moved);
      const movedParent = readField(moved, 'parent');
      expect(readField(movedParent, 'child')).toBe(moved);
      expect(readField(seen[1], 'b')).toBe(movedParent);
      expect(readField(seen[2], 'c')).toBe(moved);
    });

    it(`keeps a cycle that runs through a Map (${mode})`, async () => {
      const shared: { map: Map<unknown, unknown>; name: string } = {
        map: new Map(),
        name: 'shared',
      };
      shared.map.set('me', shared);
      shared.map.set(shared, 'key');
      const stream = createStream<unknown>();
      stream.next({ a: [{ deep: [shared] }] });
      stream.return({ b: shared });
      const seen = await collectEvents(await decode(stream));
      const a = readField(seen[0], 'a');
      assert(Array.isArray(a));
      const deep = readField(a[0], 'deep');
      assert(Array.isArray(deep));
      const moved: unknown = deep[0];
      const map = readMap(readField(moved, 'map'));
      expect(map.get('me')).toBe(moved);
      expect(map.get(moved)).toBe('key');
      expect(readField(seen[1], 'b')).toBe(moved);
    });
  }

  it('decodes a shared value in the streaming modes', async () => {
    const make = (): Stream<unknown> => {
      const shared = { s: 1 };
      const stream = createStream<unknown>();
      stream.next({ a: new Map([['k', shared]]) });
      stream.return({ b: shared });
      return stream;
    };
    for (const decode of [streamCross<Root>, streamCrossJSON<Root>]) {
      const root = await decode({ s: make() });
      const seen = await collectEvents(root.s);
      const a = readField(seen[0], 'a');
      assert(a instanceof Map);
      expect(a.get('k')).toBe(readField(seen[1], 'b'));
    }
  });
});

describe('the order fix leaves parsing as it was', () => {
  it('reports no unhandled rejection from a promise in a later event', async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', record);
    try {
      const stream = createStream<unknown>();
      stream.next({ p: later('slow', 40) });
      stream.next({ nested: { deep: Promise.reject(new Error('boom')) } });
      stream.return(undefined);
      await serializeAsync({ s: stream }).catch(() => {});
      await wait(120);
    } finally {
      process.off('unhandledRejection', record);
    }
    expect(unhandled).toEqual([]);
  });

  it('runs a getter once, and not inside stream.next', async () => {
    let reads = 0;
    const value = {
      get g(): number {
        reads++;
        return 1;
      },
    };
    const stream = createStream<unknown>();
    stream.next({ pad: later(1, 10) });
    stream.next(value);
    expect(reads).toBe(0);
    stream.return({ a: 1 });
    expect(reads).toBe(0);
    await serializeAsync({ s: stream });
    expect(reads).toBe(1);
  });

  it('runs a proxy trap once per read, and not inside stream.next', async () => {
    const reads: string[] = [];
    const proxy = new Proxy(
      { x: 1 },
      {
        get(target, key, receiver): unknown {
          reads.push(String(key));
          const value: unknown = Reflect.get(target, key, receiver);
          return value;
        },
      },
    );
    const stream = createStream<unknown>();
    stream.next({ pad: later(1, 10) });
    stream.next(proxy);
    expect(reads).toEqual([]);
    stream.return(1);
    expect(reads).toEqual([]);
    await serializeAsync({ s: stream });
    // Reads the keys as it did before: the class check and the property.
    const count = reads.length;
    expect(count).toBeGreaterThan(0);
    expect(reads.filter((key) => key === 'x')).toHaveLength(1);
  });

  it('rejects once when a trap throws, instead of hanging', async () => {
    const stream = createStream<unknown>();
    stream.next({ pad: later(1, 10) });
    stream.next(
      new Proxy(
        {},
        {
          ownKeys() {
            throw new Error('trap');
          },
        },
      ),
    );
    stream.return(1);
    await expect(serializeAsync({ s: stream })).rejects.toBeInstanceOf(Error);
  });
});

class Box {
  constructor(public readonly v: unknown) {}
}

class Nothing {
  readonly n = 1;
}

type BoxInfo = { inner: SerovalNode; meta: SerovalNode };

// Plugin data that has the shape of a node.
function createLookalike(t: number): SerovalNode {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Plugin data that only looks like a node.
  return { t } as unknown as SerovalNode;
}

function createBoxPlugin(t: number): Plugin<Box, BoxInfo> {
  return createPlugin<Box, BoxInfo>({
    tag: 'Box' + t,
    test: (value) => value instanceof Box,
    parse: {
      async async(value, ctx) {
        return { inner: await ctx.parse(value.v), meta: createLookalike(t) };
      },
    },
    serialize: (info, ctx) => '{v:' + ctx.serialize(info.inner) + '}',
    deserialize: (info, ctx) => ({ v: ctx.deserialize(info.inner) }),
  });
}

const NothingPlugin = createPlugin<Nothing, BoxInfo>({
  tag: 'Nothing',
  test: (value) => value instanceof Nothing,
  parse: {
    async: async () => {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A plugin may return no payload.
      const payload = null as unknown as BoxInfo;
      return await Promise.resolve(payload);
    },
  },
  serialize: () => '{n:1}',
  deserialize: () => new Nothing(),
});

class Wrap {
  constructor(public readonly v: unknown) {}
}

// The payload type is an object of nodes, but this plugin returns a node as the payload.
function toPayload(node: SerovalNode): PluginInfo {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A node is the payload on purpose.
  return node as unknown as PluginInfo;
}

function fromPayload(info: PluginInfo): SerovalNode {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- toPayload put a node in it.
  return info as unknown as SerovalNode;
}

// Its payload is the node the parse context returned.
const WrapPlugin = createPlugin<Wrap, PluginInfo>({
  tag: 'Wrap',
  test: (value) => value instanceof Wrap,
  parse: {
    async async(value, ctx) {
      return toPayload(await ctx.parse(value.v));
    },
  },
  serialize: (node, ctx) => '{v:' + ctx.serialize(fromPayload(node)) + '}',
  deserialize: (node, ctx) => ({ v: ctx.deserialize(fromPayload(node)) }),
});

describe('a plugin payload', () => {
  for (const [mode, decode] of Object.entries(createModes([WrapPlugin]))) {
    it(`can be the parsed node itself (${mode})`, async () => {
      const shared = { s: 1 };
      const stream = createStream<unknown>();
      stream.next({ a: new Map([['k', shared]]), w: new Wrap(shared) });
      stream.return({ b: shared });
      const seen = await collectEvents(await decode(stream));
      const map = readMap(readField(seen[0], 'a'));
      expect(readField(readField(seen[0], 'w'), 'v')).toBe(map.get('k'));
      expect(readField(seen[1], 'b')).toBe(map.get('k'));
    });
  }

  // The payload field holds data with the shape of each node type.
  for (const t of [7, 8, 9, 25, 31]) {
    for (const [mode, decode] of Object.entries(createModes([createBoxPlugin(t)]))) {
      it(`is not read as nodes when a field looks like type ${t} (${mode})`, async () => {
        const shared = { s: 1 };
        const stream = createStream<unknown>();
        stream.next({ a: new Map([['k', shared]]), box: new Box(shared) });
        stream.next({ box: new Box(shared) });
        stream.return({ b: shared });
        const seen = await collectEvents(await decode(stream));
        const map = readMap(readField(seen[0], 'a'));
        expect(map.get('k')).toEqual({ s: 1 });
        expect(readField(readField(seen[0], 'box'), 'v')).toBe(map.get('k'));
        expect(readField(readField(seen[1], 'box'), 'v')).toBe(map.get('k'));
        expect(readField(seen[2], 'b')).toBe(map.get('k'));
      });
    }
  }

  for (const [mode, decode] of Object.entries(createModes([createBoxPlugin(9)]))) {
    it(`moves a definition held by a plugin field to an earlier event (${mode})`, async () => {
      const shared = { s: 1 };
      const stream = createStream<unknown>();
      stream.next({ pad: later(1, 10), a: new Map([['k', shared]]) });
      stream.return({ box: new Box(shared) });
      const seen = await collectEvents(await decode(stream));
      const map = readMap(readField(seen[0], 'a'));
      expect(readField(readField(seen[1], 'box'), 'v')).toBe(map.get('k'));
    });
  }

  for (const [mode, decode] of Object.entries(createModes([NothingPlugin]))) {
    it(`may be null (${mode})`, async () => {
      const shared = { s: 1 };
      const stream = createStream<unknown>();
      stream.next({ a: new Map([['k', shared]]), n: new Nothing() });
      stream.return({ b: shared });
      const seen = await collectEvents(await decode(stream));
      const map = readMap(readField(seen[0], 'a'));
      expect(map.get('k')).toBe(readField(seen[1], 'b'));
      expect(readField(seen[0], 'n')).toEqual({ n: 1 });
    });
  }
});

describe('a definition moved below the depth limit', () => {
  function createDeepSource(depth: number): Stream<unknown> {
    let chain: unknown = { leaf: 1 };
    for (let i = 0; i < depth; i++) {
      chain = { next: chain };
    }
    let wrapper: unknown = [chain];
    for (let i = 0; i < depth; i++) {
      wrapper = [wrapper];
    }
    const stream = createStream<unknown>();
    stream.next([later(1, 10), wrapper]);
    stream.return({ b: chain });
    return stream;
  }

  it('fails the serialization with a depth error', async () => {
    await expect(toJSONAsync({ s: createDeepSource(600) }, { depthLimit: 1000 })).rejects.toThrow(
      /depth limit/i,
    );
  });

  it('decodes when the limit allows the deeper tree', async () => {
    const json = await toJSONAsync({ s: createDeepSource(600) }, { depthLimit: 5000 });
    const seen = await collectEvents(fromJSON<Root>(json, { depthLimit: 5000 }).s);
    const first = seen[0];
    assert(Array.isArray(first));
    let wrapper: unknown = first[1];
    for (let i = 0; i < 600; i++) {
      assert(Array.isArray(wrapper));
      const inner: unknown = wrapper[0];
      wrapper = inner;
    }
    assert(Array.isArray(wrapper));
    expect(wrapper[0]).toBe(readField(seen[1], 'b'));
  });
});

class Items {
  constructor(public readonly v: unknown) {}
}

function readItems(info: unknown): SerovalNode[] {
  assert(isRecord(info));
  const items: unknown = info.items;
  assert(Array.isArray(items));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The plugin put nodes in it.
  return items as SerovalNode[];
}

// The nodes sit in arrays and objects below the payload.
const ItemsPlugin = createPlugin<Items, PluginInfo>({
  tag: 'Items',
  test: (value) => value instanceof Items,
  parse: {
    async async(value, ctx) {
      const node = await ctx.parse(value.v);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Nested nodes do not fit the type.
      return { items: [{ deep: [node] }] } as unknown as PluginInfo;
    },
  },
  serialize: (info, ctx) => {
    const [entry] = readItems(info);
    return '{v:' + ctx.serialize(readDeep(entry)) + '}';
  },
  deserialize: (info, ctx) => {
    const [entry] = readItems(info);
    return { v: ctx.deserialize(readDeep(entry)) };
  },
});

function readDeep(entry: unknown): SerovalNode {
  assert(isRecord(entry));
  const deep: unknown = entry.deep;
  assert(Array.isArray(deep));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The plugin put a node in it.
  return deep[0] as SerovalNode;
}

describe('a plugin payload with nested nodes', () => {
  for (const [mode, decode] of Object.entries(createModes([ItemsPlugin]))) {
    it(`finds a node in an array in an object (${mode})`, async () => {
      const shared = { s: 1 };
      const stream = createStream<unknown>();
      stream.next({ pad: later(1, 10), w: new Items(shared) });
      stream.return({ b: shared });
      const seen = await collectEvents(await decode(stream));
      const held = readField(readField(seen[0], 'w'), 'v');
      expect(held).toEqual({ s: 1 });
      expect(held).toBe(readField(seen[1], 'b'));
    });
  }
});

function isIterable(value: unknown): value is Iterable<unknown> {
  return isRecord(value) && Symbol.iterator in value;
}

describe('a cycle through a moved definition', () => {
  const CASES: Record<string, (shared: Record<string, unknown>) => unknown> = {
    'an Error cause': (shared) => {
      const error = new Error('boom', { cause: shared });
      shared.link = error;
      return error;
    },
    'an AggregateError list': (shared) => {
      const error = new AggregateError([shared], 'many');
      shared.link = error;
      return error;
    },
    // oxlint-disable-next-line promise-function-async -- The case holds the promise itself.
    'a promise result': (shared) => {
      const promise = Promise.resolve(shared);
      shared.link = promise;
      return promise;
    },
    'an iterable': (shared) => {
      const iterable = {
        *[Symbol.iterator]() {
          yield shared;
        },
      };
      shared.link = iterable;
      return iterable;
    },
  };

  for (const [mode, decode] of Object.entries(MODES)) {
    for (const [name, link] of Object.entries(CASES)) {
      it(`keeps ${name} (${mode})`, async () => {
        const shared: Record<string, unknown> = { s: 1 };
        const held = link(shared);
        const stream = createStream<unknown>();
        stream.next({ pad: later(1, 10), held });
        stream.return({ b: shared });
        const seen = await collectEvents(await decode(stream));
        const target = readField(seen[1], 'b');
        const first = readField(seen[0], 'held');
        expect(readField(target, 'link')).toBe(first);
        let back: unknown;
        if (first instanceof Error) {
          const errors: unknown[] = first instanceof AggregateError ? first.errors : [first.cause];
          back = errors.at(0);
        } else if (first instanceof Promise) {
          const settled: unknown = await first;
          back = settled;
        } else {
          assert(isIterable(first));
          back = [...first].at(0);
        }
        expect(back).toBe(target);
      });
    }

    it(`moves a boxed value (${mode})`, async () => {
      const shared: unknown = Object(5);
      const stream = createStream<unknown>();
      stream.next({ pad: later(1, 10), a: [shared] });
      stream.return({ b: shared });
      const seen = await collectEvents(await decode(stream));
      const a = readField(seen[0], 'a');
      assert(Array.isArray(a));
      const boxed: unknown = a[0];
      expect(boxed).toBe(readField(seen[1], 'b'));
      expect(boxed).toBeInstanceOf(Number);
    });
  }
});

describe('the depth limit boundary', () => {
  const LIMIT = 200;

  function createChainSource(depth: number): Stream<unknown> {
    let chain: unknown = { leaf: 1 };
    for (let i = 0; i < depth; i++) {
      chain = { next: chain };
    }
    let wrapper: unknown = [chain];
    for (let i = 0; i < depth; i++) {
      wrapper = [wrapper];
    }
    const stream = createStream<unknown>();
    stream.next([later(1, 5), wrapper]);
    stream.return({ b: chain });
    return stream;
  }

  it('rejects at the serializer exactly where the deserializer would', async () => {
    let failing = 0;
    for (let depth = 1; depth < LIMIT && failing === 0; depth++) {
      const outcome = await toJSONAsync(
        { s: createChainSource(depth) },
        { depthLimit: LIMIT },
      ).then(
        () => 'ok',
        () => 'depth',
      );
      if (outcome === 'depth') {
        failing = depth;
      }
    }
    // Both halves of the moved tree count, so it fails near half the limit.
    expect(failing).toBeGreaterThan(1);
    expect(failing).toBeLessThan(LIMIT / 2 + 10);
    // One level less decodes with the same limit.
    const fits = await toJSONAsync({ s: createChainSource(failing - 1) }, { depthLimit: 5000 });
    const seen = await collectEvents(fromJSON<Root>(fits, { depthLimit: LIMIT }).s);
    expect(readField(readField(seen[1], 'b'), 'next')).toBeDefined();
    // The failing one is rejected by the deserializer too.
    const tooDeep = await toJSONAsync({ s: createChainSource(failing) }, { depthLimit: 5000 });
    expect(() => fromJSON<Root>(tooDeep, { depthLimit: LIMIT })).toThrow(/depth limit/i);
  });
});
