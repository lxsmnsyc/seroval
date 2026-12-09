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
import { evaluateCross } from './utils/cross';

const events = async (stream: Stream<unknown>): Promise<unknown[]> =>
  new Promise<unknown[]>((resolve) => {
    const seen: unknown[] = [];
    stream.on({
      next: (value) => {
        seen.push(value);
      },
      throw: (value) => {
        resolve([...seen, value]);
      },
      return: (value) => {
        resolve([...seen, value]);
      },
    });
  });

const later = async <T>(value: T, ms = 20): Promise<T> =>
  new Promise<T>((resolve) => {
    setTimeout(() => {
      resolve(value);
    }, ms);
  });

type Holder = { s: Stream<unknown> };
type Root = { '': Stream<unknown> };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readA(event: unknown): unknown {
  assert(isRecord(event));
  return event.a;
}

function readB(event: unknown): unknown {
  assert(isRecord(event));
  return event.b;
}

const containers: Record<string, [(shared: object) => unknown, (event: unknown) => unknown]> = {
  'map value': [
    (o) => ({ a: new Map([['k', o]]) }),
    (e) => {
      const a = readA(e);
      assert(a instanceof Map);
      const value: unknown = a.get('k');
      return value;
    },
  ],
  'map key': [
    (o) => ({ a: new Map([[o, 1]]) }),
    (e) => {
      const a = readA(e);
      assert(a instanceof Map);
      const keys: unknown[] = [...a.keys()];
      return keys[0];
    },
  ],
  set: [
    (o) => ({ a: new Set([o]) }),
    (e) => {
      const a = readA(e);
      assert(a instanceof Set);
      const items: unknown[] = [...a];
      return items[0];
    },
  ],
  array: [
    (o) => ({ a: [o] }),
    (e) => {
      const a = readA(e);
      assert(Array.isArray(a));
      const items: unknown[] = a;
      return items[0];
    },
  ],
  object: [
    (o) => ({ a: { k: o } }),
    (e) => {
      const a = readA(e);
      assert(isRecord(a));
      return a.k;
    },
  ],
};

function createSource(make: (shared: object) => unknown): Stream<unknown> {
  const shared = { s: 1 };
  const stream = createStream<unknown>();
  stream.next(make(shared));
  stream.return({ b: shared });
  return stream;
}

const modes: Record<string, (source: Stream<unknown>) => Promise<Stream<unknown>>> = {
  serializeAsync: async (source) => deserialize<Holder>(await serializeAsync({ s: source })).s,
  crossSerializeAsync: async (source) =>
    evaluateCross<Holder>(await crossSerializeAsync({ s: source })).s,
  toJSONAsync: async (source) => fromJSON<Holder>(await toJSONAsync({ s: source })).s,
  toCrossJSONAsync: async (source) =>
    fromCrossJSON<Holder>(await toCrossJSONAsync({ s: source }), { refs: new Map() }).s,
};

async function collectUnhandled(run: () => Promise<void>): Promise<unknown[]> {
  const unhandled: unknown[] = [];
  const record = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', record);
  try {
    await run();
    // Let the runtime report any rejection that has no handler yet.
    await later(undefined, 120);
    await later(undefined, 1);
  } finally {
    process.off('unhandledRejection', record);
  }
  return unhandled;
}

describe('a value shared by several stream events', () => {
  for (const [mode, decode] of Object.entries(modes)) {
    for (const [name, [make, pick]] of Object.entries(containers)) {
      it(`keeps one object in a ${name} (${mode})`, async () => {
        const seen = await events(await decode(createSource(make)));
        expect(pick(seen[0])).toBe(readB(seen[1]));
      });
    }
  }

  it('defines a typed array helper before its first use', async () => {
    const inner = createStream<unknown>();
    const outer = createStream<unknown>();
    outer.next(inner);
    outer.throw(new DataView(new ArrayBuffer(2)));
    setTimeout(() => {
      inner.throw([new DataView(new ArrayBuffer(2))]);
    }, 5);
    const root = deserialize<Root>(await serializeAsync({ '': outer }));
    const seen = await events(root['']);
    expect(seen[1]).toBeInstanceOf(DataView);
  });

  it('keeps the shared value when an earlier event settles late', async () => {
    const shared = { s: 1 };
    const stream = createStream<unknown>();
    stream.next({ p: later('slow'), a: new Map([['k', shared]]) });
    stream.return({ b: shared });
    const decoded = deserialize<Holder>(await serializeAsync({ s: stream }));
    const seen = await events(decoded.s);
    assert(isRecord(seen[0]));
    await expect(seen[0].p).resolves.toBe('slow');
    const a = readA(seen[0]);
    assert(a instanceof Map);
    expect(a.get('k')).toBe(readB(seen[1]));
  });

  it('handles a promise nested in an event that waits for an earlier one', async () => {
    const stream = createStream<unknown>();
    stream.next({ p: later('slow', 80) });
    stream.next({ nested: Promise.reject(new Error('boom')) });
    stream.return(undefined);
    const unhandled = await collectUnhandled(async () => {
      await serializeAsync({ s: stream }).catch(() => {});
    });
    expect(unhandled).toEqual([]);
  });

  it('fails once when an earlier event cannot be serialized', async () => {
    const stream = createStream<unknown>();
    stream.next({ a: new Map([['k', Symbol('unsupported')]]) });
    stream.next({ b: new Map([['k', Promise.reject(new Error('boom'))]]) });
    stream.return({ c: 1 });
    const unhandled = await collectUnhandled(async () => {
      await expect(serializeAsync({ s: stream })).rejects.toBeInstanceOf(Error);
    });
    expect(unhandled).toEqual([]);
  });
});
