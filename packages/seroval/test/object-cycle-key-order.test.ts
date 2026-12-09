import { describe, expect, it } from 'vitest';
import {
  crossSerialize,
  crossSerializeAsync,
  deserialize,
  serialize,
  serializeAsync,
} from '../src';

// A property that refers to its own object is assigned after the object
// literal. The literal still creates the key, so the keys keep their order.

function evaluateCross(source: string): unknown {
  // oxlint-disable-next-line eslint/no-new-func, typescript/no-implied-eval, typescript/no-unsafe-call, typescript/no-unsafe-type-assertion -- evaluates the serialized output.
  return new Function('$R', 'return ' + source)([]);
}

const MODES: Record<string, (value: unknown) => unknown> = {
  serialize: (value) => deserialize(serialize(value)),
  crossSerialize: (value) => evaluateCross(crossSerialize(value)),
  serializeAsync: async (value) => deserialize(await serializeAsync(value)),
  crossSerializeAsync: async (value) => evaluateCross(await crossSerializeAsync(value)),
};

/**
 * Describes the keys of every plain object reachable from the root in
 * breadth-first order. A reference to an object is its first-seen number.
 */
function describeShape(root: unknown): string {
  const ids = new Map<object, number>();
  const queue: object[] = [];
  const label = (value: unknown): string => {
    if (value !== null && typeof value === 'object') {
      let id = ids.get(value);
      if (id == null) {
        id = ids.size;
        ids.set(value, id);
        queue.push(value);
      }
      return '#' + id;
    }
    return String(value);
  };
  label(root);
  const lines: string[] = [];
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    const parts: string[] = [];
    for (const [key, value] of Object.entries(current)) {
      parts.push(key + ':' + label(value));
    }
    lines.push('{' + parts.join(',') + '}');
  }
  return lines.join(';');
}

function createSelfInMiddle(): object {
  const a: Record<string, unknown> = { x: 1 };
  a.y = a;
  a.z = 2;
  return a;
}

function createSelfFirst(): object {
  const a: Record<string, unknown> = {};
  a.first = a;
  a.second = 1;
  a.third = 2;
  return a;
}

function createSeveralDeferred(): object {
  const a: Record<string, unknown> = { a: 1 };
  a.b = a;
  a.c = 2;
  a.d = a;
  a.e = 3;
  a.f = { back: a };
  a.g = 4;
  return a;
}

function createAncestorCycle(): object {
  const root: Record<string, unknown> = { before: 1 };
  const child: Record<string, unknown> = { one: 1 };
  child.parent = root;
  child.two = 2;
  root.child = child;
  root.after = 2;
  return root;
}

function createNullPrototype(): object {
  const a: Record<string, unknown> = Object.create(null);
  a.x = 1;
  a.y = a;
  a.z = 2;
  return a;
}

function createQuotedKeys(): object {
  const a: Record<string, unknown> = { 'a-b': 1 };
  a['c d'] = a;
  a['e"f'] = 2;
  return a;
}

function createIntegerKeys(): object {
  const a: Record<string, unknown> = { b: 1 };
  a[2] = a;
  a.c = 2;
  a[1] = 3;
  return a;
}

function createSharedAfterCycle(): object {
  const shared = { n: 1 };
  const a: Record<string, unknown> = { first: { shared } };
  a.self = a;
  a.second = { shared };
  a.third = shared;
  return a;
}

const FIXTURES: Record<string, () => object> = {
  'a cycle between plain keys': createSelfInMiddle,
  'a cycle in the first key': createSelfFirst,
  'several cyclic keys': createSeveralDeferred,
  'a cycle through a child': createAncestorCycle,
  'a null-prototype object': createNullPrototype,
  'keys that need quotes': createQuotedKeys,
  'integer-like keys': createIntegerKeys,
  'a shared object after a cyclic key': createSharedAfterCycle,
};

describe('object key order with cycles', () => {
  for (const [mode, roundTrip] of Object.entries(MODES)) {
    describe(mode, () => {
      for (const [name, create] of Object.entries(FIXTURES)) {
        it('keeps the key order of ' + name, async () => {
          const source = create();
          expect(describeShape(await roundTrip(source))).toBe(describeShape(source));
        });
      }
    });
  }

  it('keeps the key order of random cyclic graphs in every string mode', async () => {
    let seed = 1;
    const random = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const createGraph = (): object => {
      const count = 2 + Math.floor(random() * 4);
      const nodes: Record<string, unknown>[] = [];
      for (let i = 0; i < count; i++) {
        nodes.push(random() < 0.3 ? Object.create(null) : {});
      }
      const wrappers = new Map<object, object>();
      const createReference = (fallback: unknown): unknown => {
        const roll = random();
        const target = nodes[Math.floor(random() * count)];
        if (roll < 0.45) {
          return target;
        }
        if (roll < 0.6) {
          let wrapper = wrappers.get(target);
          if (!wrapper) {
            wrapper = { target };
            wrappers.set(target, wrapper);
          }
          return wrapper;
        }
        return fallback;
      };
      for (const node of nodes) {
        const size = 1 + Math.floor(random() * 5);
        for (let i = 0; i < size; i++) {
          node['p' + i] = createReference(i);
        }
      }
      return nodes[0];
    };
    for (let run = 0; run < 400; run++) {
      const source = createGraph();
      const expected = describeShape(source);
      for (const [mode, roundTrip] of Object.entries(MODES)) {
        expect(describeShape(await roundTrip(source)), mode + ' run ' + run).toBe(expected);
      }
    }
  });

  it('keeps the output of an object without a cycle', () => {
    expect(serialize({ x: 1, 'a-b': { y: 2 }, 3: 4 })).toBe('({3:4,x:1,"a-b":{y:2}})');
    expect(serialize(Object.assign(Object.create(null), { x: 1 }))).toBe(
      'Object.assign(Object.create(null),{x:1})',
    );
  });
});
