import { describe, expect, it } from 'vitest';
import {
  compileJSON,
  crossSerialize,
  crossSerializeAsync,
  deserialize,
  serialize,
  serializeAsync,
  toJSON,
} from '../src';
import { evaluateCross } from './utils/cross';

const FLAGS: [string, (value: unknown[]) => unknown][] = [
  ['freeze', (value) => Object.freeze(value)],
  ['seal', (value) => Object.seal(value)],
  ['preventExtensions', (value) => Object.preventExtensions(value)],
];

function readFlags(value: unknown): [boolean, boolean, boolean] {
  return [Object.isFrozen(value), Object.isSealed(value), Object.isExtensible(value)];
}

describe('object flags on an empty array', () => {
  for (const [name, apply] of FLAGS) {
    it(`keeps Object.${name} in the modes that output JavaScript`, async () => {
      const source = apply([]);
      const expected = readFlags(source);
      const results: unknown[] = [
        deserialize(serialize(source)),
        await deserialize<Promise<unknown>>(await serializeAsync(source)),
        deserialize(compileJSON(toJSON(source))),
        evaluateCross(crossSerialize(source)),
        await evaluateCross<Promise<unknown>>(await crossSerializeAsync(source)),
      ];
      for (const result of results) {
        expect(Array.isArray(result)).toBe(true);
        expect(readFlags(result)).toEqual(expected);
      }
    });
  }
});
