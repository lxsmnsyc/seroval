import { describe, expect, it } from 'vitest';
import { roundtrip } from './utils';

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

describe('binary object flags on Map and Set', () => {
  for (const kind of ['Map', 'Set'] as Kind[]) {
    for (const [name, apply] of FLAGS) {
      for (const filled of [false, true]) {
        for (const cyclic of [false, true]) {
          const label = `${filled ? 'filled' : 'empty'} ${kind}${cyclic ? ' with a cycle' : ''}`;
          it(`keeps Object.${name} on a ${label}`, async () => {
            const source = apply(createSource(kind, filled, cyclic));
            const { value } = await roundtrip<unknown>(source);
            expect(value).toBeInstanceOf(kind === 'Map' ? Map : Set);
            expect(readFlags(value)).toEqual(readFlags(source));
          });
        }
      }
    }
  }

  it('leaves an unmarked Map and Set extensible next to a frozen one', async () => {
    const { value } = await roundtrip<{ frozen: Map<unknown, unknown>; loose: Set<unknown> }>({
      frozen: Object.freeze(new Map()),
      loose: new Set(),
    });
    expect(Object.isFrozen(value.frozen)).toBe(true);
    expect(Object.isExtensible(value.loose)).toBe(true);
  });
});
