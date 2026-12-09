import { describe, expect, it } from 'vitest';
import {
  Feature,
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

type RoundTrip = (value: unknown, disabledFeatures: number) => unknown;

const MODES: Record<string, RoundTrip> = {
  serialize: (value, disabledFeatures) => deserialize(serialize(value, { disabledFeatures })),
  crossSerialize: (value, disabledFeatures) =>
    evaluateCross(crossSerialize(value, { disabledFeatures })),
  serializeAsync: async (value, disabledFeatures) =>
    deserialize(await serializeAsync(value, { disabledFeatures })),
  crossSerializeAsync: async (value, disabledFeatures) =>
    evaluateCross(await crossSerializeAsync(value, { disabledFeatures })),
};

// The objects with a null prototype are built from `Object.assign` by default.
// Without it, the properties are assigned one by one.
const CONFIGS: Record<string, number> = {
  default: 0,
  'without Object.assign': Feature.ObjectAssign,
};

function createNullObject(): Record<string, unknown> {
  // oxlint-disable-next-line typescript/no-unsafe-return -- `Object.create(null)` is typed as any.
  return Object.create(null);
}

function defineOwn(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    configurable: true,
    enumerable: true,
    writable: true,
  });
}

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
      // An AggregateError comes back with its name as an own property
      if (current instanceof Error && key === 'name') {
        continue;
      }
      parts.push(key + ':' + label(value));
    }
    const flags =
      (Object.isFrozen(current) ? 'F' : '') +
      (Object.isSealed(current) ? 'S' : '') +
      (Object.isExtensible(current) ? 'E' : '');
    lines.push('{' + parts.join(',') + '}' + flags);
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
  const a = createNullObject();
  a.x = 1;
  a.y = a;
  a.z = 2;
  return a;
}

function createProtoKeyCycle(): object {
  const a = createNullObject();
  a.x = 1;
  defineOwn(a, '__proto__', a);
  a.z = 2;
  return a;
}

function createProtoKeyFirst(): object {
  const a: Record<string, unknown> = {};
  defineOwn(a, '__proto__', 1);
  a.y = a;
  a.z = 2;
  return a;
}

function createProtoKeyPlain(): object {
  const a = createNullObject();
  defineOwn(a, '__proto__', 1);
  a.y = 2;
  a.z = 3;
  return a;
}

function createLoneProtoKeyCycle(): object {
  const a: Record<string, unknown> = { z: 2 };
  const b = createNullObject();
  b.x = 1;
  defineOwn(b, '__proto__', b);
  b.z = a;
  return b;
}

function createFrozen(): object {
  const a: Record<string, unknown> = { x: 1 };
  a.y = a;
  a.z = 2;
  return Object.freeze(a);
}

function createSealed(): object {
  const a: Record<string, unknown> = { x: 1 };
  a.y = a;
  a.z = 2;
  return Object.seal(a);
}

function createNonExtensible(): object {
  const a = createNullObject();
  a.x = 1;
  a.y = a;
  a.z = 2;
  return Object.preventExtensions(a);
}

function createErrorField(): object {
  const error = new Error('boom');
  const fields: Record<string, unknown> = Object.assign(error, { x: 1 });
  fields.y = error;
  fields.z = 2;
  return error;
}

function createAggregateErrorField(): object {
  const error = new AggregateError([], 'boom');
  const fields: Record<string, unknown> = Object.assign(error, { x: 1 });
  fields.y = error;
  fields.z = 2;
  return error;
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
  'a cyclic own __proto__ key': createProtoKeyCycle,
  'an own __proto__ key before a cyclic key': createProtoKeyFirst,
  'an own __proto__ key without a cycle': createProtoKeyPlain,
  'a lone cyclic __proto__ key': createLoneProtoKeyCycle,
  'a frozen object': createFrozen,
  'a sealed object': createSealed,
  'a non-extensible object': createNonExtensible,
  'an Error with a cyclic field': createErrorField,
  'an AggregateError with a cyclic field': createAggregateErrorField,
  'keys that need quotes': createQuotedKeys,
  'integer-like keys': createIntegerKeys,
  'a shared object after a cyclic key': createSharedAfterCycle,
};

describe('object key order with cycles', () => {
  for (const [mode, roundTrip] of Object.entries(MODES)) {
    for (const [config, disabledFeatures] of Object.entries(CONFIGS)) {
      describe(mode + ' ' + config, () => {
        for (const [name, create] of Object.entries(FIXTURES)) {
          it('keeps the key order of ' + name, async () => {
            const source = create();
            expect(describeShape(await roundTrip(source, disabledFeatures))).toBe(
              describeShape(source),
            );
          });
        }
      });
    }
  }

  it('keeps the key order of random cyclic graphs in every string mode and feature set', async () => {
    let seed = 1;
    const random = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const createGraph = (): object => {
      const count = 2 + Math.floor(random() * 4);
      const nodes: Record<string, unknown>[] = [];
      for (let i = 0; i < count; i++) {
        nodes.push(random() < 0.3 ? createNullObject() : {});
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
          if (random() < 0.15) {
            defineOwn(node, '__proto__', createReference(i));
          } else {
            node['p' + i] = createReference(i);
          }
        }
      }
      return nodes[0];
    };
    for (let run = 0; run < 300; run++) {
      const source = createGraph();
      const expected = describeShape(source);
      for (const [mode, roundTrip] of Object.entries(MODES)) {
        for (const [config, disabledFeatures] of Object.entries(CONFIGS)) {
          expect(
            describeShape(await roundTrip(source, disabledFeatures)),
            mode + ' ' + config + ' run ' + run,
          ).toBe(expected);
        }
      }
    }
  });

  it('keeps the output of an object without a cycle', () => {
    expect(serialize({ x: 1, 'a-b': { y: 2 }, 3: 4 })).toBe('({3:4,x:1,"a-b":{y:2}})');
    expect(serialize(Object.assign(createNullObject(), { x: 1 }))).toBe(
      'Object.assign(Object.create(null),{x:1})',
    );
  });
});
