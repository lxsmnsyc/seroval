import { describe, expect, it } from 'vitest';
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

type Holder = Record<string, unknown>;
type Event = { a: Map<unknown, unknown> & Set<unknown> & unknown[] & { k: unknown } };

const containers: Record<string, [(shared: object) => unknown, (event: Event) => unknown]> = {
  'map value': [(o) => ({ a: new Map([['k', o]]) }), (e) => e.a.get('k')],
  'map key': [(o) => ({ a: new Map([[o, 1]]) }), (e) => [...e.a.keys()][0]],
  set: [(o) => ({ a: new Set([o]) }), (e) => [...e.a][0]],
  array: [(o) => ({ a: [o] }), (e) => e.a[0]],
  object: [(o) => ({ a: { k: o } }), (e) => e.a.k],
};

function createSource(make: (shared: object) => unknown): Stream<unknown> {
  const shared = { s: 1 };
  const stream = createStream<unknown>();
  stream.next(make(shared));
  stream.return({ b: shared });
  return stream;
}

const modes: Record<string, (source: Stream<unknown>) => Promise<Stream<unknown>>> = {
  serializeAsync: async (source) =>
    (deserialize(await serializeAsync({ s: source })) as { s: Stream<unknown> }).s,
  crossSerializeAsync: async (source) => {
    const result = await crossSerializeAsync({ s: source });
    // oxlint-disable-next-line eslint/no-new-func, typescript/no-implied-eval, typescript/no-unsafe-call -- evaluates the serialized output.
    return (new Function('$R', `return ${result}`)({}) as { s: Stream<unknown> }).s;
  },
  toJSONAsync: async (source) =>
    (fromJSON(await toJSONAsync({ s: source })) as { s: Stream<unknown> }).s,
  toCrossJSONAsync: async (source) =>
    (
      fromCrossJSON(await toCrossJSONAsync({ s: source }), { refs: new Map() }) as {
        s: Stream<unknown>;
      }
    ).s,
};

describe('a value shared by two stream events', () => {
  for (const [mode, decode] of Object.entries(modes)) {
    for (const [name, [make, pick]] of Object.entries(containers)) {
      it(`keeps one object in a ${name} (${mode})`, async () => {
        const seen = await events(await decode(createSource(make)));
        expect(pick(seen[0] as Event)).toBe((seen[1] as { b: unknown }).b);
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
    const root = deserialize(await serializeAsync({ '': outer })) as Holder;
    const seen = await events(root[''] as Stream<unknown>);
    expect(seen[1]).toBeInstanceOf(DataView);
  });
});
