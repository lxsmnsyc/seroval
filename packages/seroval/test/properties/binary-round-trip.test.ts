import fc from 'fast-check';
import { describe, it } from 'vitest';
import { FUZZ_PARAMETERS, isAdoptedValue } from './arbitraries';

import { decode, encode } from './binary';
import { cutsArb, settleWithin, split } from './helpers';
import { findDifference, valueArb } from './source';

const promisedValueArb = valueArb.filter((value) => !isAdoptedValue(value));

function expectSame(actual: unknown, expected: unknown): void {
  const difference = findDifference(actual, expected);
  if (difference) {
    throw new Error(`the decoded value differs at ${difference}`);
  }
}

function rethrow(error: unknown): never {
  throw error;
}

describe('binary round trip', () => {
  it('serialize and deserialize', async () => {
    await fc.assert(
      fc.asyncProperty(valueArb, cutsArb, async (value, cuts) => {
        const bytes = await encode(value);
        const result = await settleWithin(
          decode(split(bytes, cuts), { onError: rethrow }),
          'deserialize',
        );
        expectSame(result.value, value);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('a promise of the value', async () => {
    await fc.assert(
      // `resolve` adopts a thenable, so a promise never holds one.
      fc.asyncProperty(promisedValueArb, cutsArb, async (value, cuts) => {
        const bytes = await encode({ value: Promise.resolve(value) });
        const result = await settleWithin(
          decode<{ value: Promise<unknown> }>(split(bytes, cuts), { onError: rethrow }),
          'deserialize',
        );
        expectSame(await settleWithin(result.value.value, 'the decoded promise'), value);
      }),
      FUZZ_PARAMETERS,
    );
  });
});
