import { assert, describe, expect, it } from 'vitest';
import {
  type Stream,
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

const MODES: Record<string, (source: unknown) => Promise<Stream<unknown>>> = {
  serializeAsync: async (source) => deserialize<Root>(await serializeAsync({ s: source })).s,
  crossSerializeAsync: async (source) =>
    evaluateCross<Root>(await crossSerializeAsync({ s: source })).s,
  toJSONAsync: async (source) => fromJSON<Root>(await toJSONAsync({ s: source })).s,
  toCrossJSONAsync: async (source) =>
    fromCrossJSON<Root>(await toCrossJSONAsync({ s: source }), { refs: new Map() }).s,
};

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
