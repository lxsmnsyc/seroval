import { describe, expect, it } from 'vitest';
import {
  compileJSON,
  crossSerialize,
  crossSerializeAsync,
  deserialize,
  fromCrossJSON,
  fromJSON,
  serialize,
  serializeAsync,
  toCrossJSON,
  toCrossJSONAsync,
  toJSON,
  toJSONAsync,
} from '../src';
import { evaluateCross } from './utils/cross';

const FLAGS: [string, (value: object) => object][] = [
  ['freeze', (value) => Object.freeze(value)],
  ['seal', (value) => Object.seal(value)],
  ['preventExtensions', (value) => Object.preventExtensions(value)],
];

type Kind = 'Map' | 'Set';

function createSource(
  kind: Kind,
  filled: boolean,
  cyclic: boolean,
): Map<unknown, unknown> | Set<unknown> {
  if (kind === 'Map') {
    const map = new Map<unknown, unknown>();
    if (filled) {
      map.set('a', 1);
    }
    if (cyclic) {
      map.set('self', map);
    }
    return map;
  }
  const set = new Set<unknown>();
  if (filled) {
    set.add(1);
  }
  if (cyclic) {
    set.add(set);
  }
  return set;
}

function readFlags(value: unknown): [boolean, boolean, boolean] {
  return [Object.isFrozen(value), Object.isSealed(value), Object.isExtensible(value)];
}

async function decodeAll(source: unknown): Promise<unknown[]> {
  return [
    deserialize(serialize(source)),
    await deserialize<Promise<unknown>>(await serializeAsync(source)),
    deserialize(compileJSON(toJSON(source))),
    fromJSON(toJSON(source)),
    fromJSON(await toJSONAsync(source)),
    fromCrossJSON(toCrossJSON(source), { refs: new Map() }),
    fromCrossJSON(await toCrossJSONAsync(source), { refs: new Map() }),
    evaluateCross(crossSerialize(source)),
    await evaluateCross<Promise<unknown>>(await crossSerializeAsync(source)),
  ];
}

describe('object flags on Map and Set', () => {
  for (const kind of ['Map', 'Set'] as Kind[]) {
    for (const [name, apply] of FLAGS) {
      for (const filled of [false, true]) {
        for (const cyclic of [false, true]) {
          const label = `${filled ? 'filled' : 'empty'} ${kind}${cyclic ? ' with a cycle' : ''}`;
          it(`keeps Object.${name} on a ${label}`, async () => {
            const source = apply(createSource(kind, filled, cyclic));
            const expected = readFlags(source);
            for (const result of await decodeAll(source)) {
              expect(result).toBeInstanceOf(kind === 'Map' ? Map : Set);
              expect(readFlags(result)).toEqual(expected);
            }
          });
        }
      }
    }
  }

  it('leaves an unmarked Map and Set extensible next to a frozen one', async () => {
    const source = { frozen: Object.freeze(new Map()), loose: new Set() };
    for (const result of await decodeAll(source)) {
      const value = result as typeof source;
      expect(Object.isFrozen(value.frozen)).toBe(true);
      expect(Object.isExtensible(value.loose)).toBe(true);
    }
  });
});
