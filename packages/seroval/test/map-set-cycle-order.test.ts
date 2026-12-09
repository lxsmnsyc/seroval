import { describe, expect, it } from 'vitest';
import {
  crossSerialize,
  crossSerializeAsync,
  deserialize,
  serialize,
  serializeAsync,
} from '../src';

// An entry that refers to its own Set or Map is added after the constructor
// runs. The entries after it must be added after it, so the entry order
// survives the round trip.

type Container = Map<unknown, unknown> | Set<unknown>;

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
 * Describes the entries of every container reachable from the root in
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
    if (current instanceof Map) {
      for (const [key, value] of current) {
        parts.push(label(key) + '>' + label(value));
      }
      lines.push('Map[' + parts.join(',') + ']');
    } else if (current instanceof Set) {
      for (const value of current) {
        parts.push(label(value));
      }
      lines.push('Set[' + parts.join(',') + ']');
    } else {
      for (const [key, value] of Object.entries(current)) {
        parts.push(key + ':' + label(value));
      }
      lines.push('Object{' + parts.join(',') + '}');
    }
  }
  return lines.join(';');
}

function createSetSelf(): Container {
  const set = new Set<unknown>([1]);
  set.add(set);
  set.add(2);
  return set;
}

function createSetMiddleCycle(): Container {
  const set = new Set<unknown>();
  const inner = new Set<unknown>([1, set, 2]);
  set.add('a');
  set.add(inner);
  set.add('b');
  return set;
}

function createSetSeveralDeferred(): Container {
  const set = new Set<unknown>([1]);
  set.add(set);
  set.add(2);
  set.add(set);
  set.add(3);
  const inner = new Set<unknown>([set]);
  set.add(inner);
  set.add(4);
  return set;
}

function createSetSharedLater(): Container {
  const shared = { n: 1 };
  const set = new Set<unknown>();
  set.add({ shared });
  set.add(set);
  set.add({ shared });
  set.add(shared);
  return set;
}

function createMapSelfKey(): Container {
  const map = new Map<unknown, unknown>([[1, 'a']]);
  map.set(map, 'b');
  map.set(2, 'c');
  return map;
}

function createMapSelfValue(): Container {
  const map = new Map<unknown, unknown>([[1, 'a']]);
  map.set('self', map);
  map.set(2, 'c');
  return map;
}

function createMapKeyReferringBack(): Container {
  const map = new Map<unknown, unknown>();
  const inner = new Map<unknown, unknown>();
  inner.set(1, 'x');
  inner.set(map, 'y');
  inner.set(2, 'z');
  map.set(inner, 'v');
  map.set(3, 4);
  return map;
}

function createMapMiddleCycle(): Container {
  const map = new Map<unknown, unknown>();
  map.set('first', 1);
  map.set('self', { map });
  map.set('last', 2);
  return map;
}

function createMapSeveralDeferred(): Container {
  const map = new Map<unknown, unknown>([[1, 'a']]);
  map.set(map, 'b');
  map.set(2, 'c');
  map.set('d', map);
  map.set(3, 'e');
  map.set(map, map);
  map.set(4, 'f');
  return map;
}

function createMapSharedLater(): Container {
  const shared = { n: 1 };
  const map = new Map<unknown, unknown>();
  map.set({ shared }, 1);
  map.set(map, 2);
  map.set({ shared }, 3);
  map.set(4, shared);
  map.set(shared, 5);
  return map;
}

const FIXTURES: Record<string, () => Container> = {
  'a Set that holds itself': createSetSelf,
  'a Set with a cycle in the middle': createSetMiddleCycle,
  'a Set with several deferred items': createSetSeveralDeferred,
  'a Set with a shared object after a deferred item': createSetSharedLater,
  'a Map with itself as a key': createMapSelfKey,
  'a Map with itself as a value': createMapSelfValue,
  'a Map whose key refers back to it': createMapKeyReferringBack,
  'a Map with a cycle in the middle': createMapMiddleCycle,
  'a Map with several deferred entries': createMapSeveralDeferred,
  'a Map with a shared object after a deferred entry': createMapSharedLater,
};

describe('Map and Set entry order with cycles', () => {
  for (const [mode, roundTrip] of Object.entries(MODES)) {
    describe(mode, () => {
      for (const [name, create] of Object.entries(FIXTURES)) {
        it('keeps the order of ' + name, async () => {
          const source = create();
          expect(describeShape(await roundTrip(source))).toBe(describeShape(source));
        });
      }
    });
  }

  it('keeps the order of random cyclic graphs in every string mode', async () => {
    let seed = 1;
    const random = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const pickFrom = <T>(items: T[]): T => items[Math.floor(random() * items.length)];
    const createGraph = (): Container => {
      const count = 2 + Math.floor(random() * 4);
      const nodes: Container[] = [];
      for (let i = 0; i < count; i++) {
        nodes.push(random() < 0.5 ? new Map() : new Set());
      }
      const wrappers = new Map<Container, object>();
      const createReference = (fallback: unknown): unknown => {
        const roll = random();
        if (roll < 0.45) {
          return pickFrom(nodes);
        }
        if (roll < 0.6) {
          const target = pickFrom(nodes);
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
        const size = 1 + Math.floor(random() * 4);
        for (let i = 0; i < size; i++) {
          if (node instanceof Map) {
            node.set(random() < 0.4 ? createReference('k' + i) : 'k' + i, createReference(i));
          } else {
            node.add(createReference(i));
          }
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

  it('keeps the output of a Map and a Set without a cycle', () => {
    expect(serialize(new Map([[1, 2]]))).toBe('new Map([[1,2]])');
    expect(serialize(new Set([1, 2]))).toBe('new Set([1,2])');
  });
});
