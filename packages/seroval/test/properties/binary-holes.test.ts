// oxlint-disable no-sparse-arrays, unicorn/no-new-array -- The test builds sparse arrays on purpose.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { SerovalArrayLengthLimitError, SerovalError } from '../../src';
import * as binary from '../../src/binary';
import { FUZZ_PARAMETERS } from './arbitraries';
import { decode, encode } from './binary';
import { cutsArb, split } from './helpers';

// An array hole costs a slot of memory but no byte of input. The memory that
// holes take must grow with the input, or a reader that decodes many small
// payloads can be made to hold far more memory than it received.

// Holes a payload may declare before each one costs a byte of input.
const FREE_HOLES = 64;

interface ArraySpec {
  length: number;
  // Indexes that hold a value, as fractions of the length.
  filled: number[];
}

const arraySpecArb: fc.Arbitrary<ArraySpec> = fc.record({
  length: fc.oneof(
    fc.nat({ max: 16 }),
    fc.nat({ max: 2_000 }),
    fc.integer({ min: 10_000, max: 200_000 }),
  ),
  filled: fc.array(fc.double({ min: 0, max: 1, noNaN: true, maxExcluded: true }), {
    maxLength: 4,
  }),
});

function buildArray(spec: ArraySpec): unknown[] {
  const array = new Array<unknown>(spec.length);
  for (const fraction of spec.filled) {
    if (spec.length > 0) {
      array[Math.floor(fraction * spec.length)] = 1;
    }
  }
  return array;
}

// Arrays alone, side by side and nested, as a sender would build them.
const payloadArb: fc.Arbitrary<unknown> = fc
  .array(arraySpecArb, { minLength: 1, maxLength: 4 })
  .chain((specs) =>
    fc
      .constantFrom<(arrays: unknown[][]) => unknown>(
        (arrays) => arrays,
        (arrays) => ({ arrays }),
        (arrays) => {
          let nested: unknown = arrays[0];
          for (let i = 1; i < arrays.length; i++) {
            arrays[i][0] = nested;
            nested = arrays[i];
          }
          return nested;
        },
      )
      .map((shape) => shape(specs.map(buildArray))),
  );

function countHoles(value: unknown, seen: Set<unknown>): number {
  if (typeof value !== 'object' || value === null || seen.has(value)) {
    return 0;
  }
  seen.add(value);
  let holes = 0;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (i in value) {
        holes += countHoles(value[i], seen);
      } else {
        holes++;
      }
    }
    return holes;
  }
  for (const item of Object.values(value)) {
    holes += countHoles(item, seen);
  }
  return holes;
}

function countBytes(chunks: Uint8Array[]): number {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.length;
  }
  return total;
}

function expectLimitError(error: unknown): void {
  expect(error).toBeInstanceOf(SerovalError);
  expect(error).toBeInstanceOf(SerovalArrayLengthLimitError);
}

describe('binary array holes grow with the input', () => {
  it('deserialize', async () => {
    await fc.assert(
      fc.asyncProperty(payloadArb, cutsArb, async (payload, cuts) => {
        const chunks = split(await encode(payload), cuts);
        const reported: unknown[] = [];
        let value: unknown;
        try {
          value = (
            await decode(chunks, {
              onError(error) {
                reported.push(error);
              },
            })
          ).value;
        } catch (error) {
          expectLimitError(error);
          return;
        }
        for (const error of reported) {
          expectLimitError(error);
        }
        expect(countHoles(value, new Set())).toBeLessThanOrEqual(countBytes(chunks) + FREE_HOLES);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('a session that decodes many payloads', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(payloadArb, { minLength: 1, maxLength: 6 }), async (payloads) => {
        const session = binary.createDeserializer({ onError() {} });
        // One map, so the payloads share ids as a session expects.
        const refs = new Map();
        const seen = new Set<unknown>();
        let holes = 0;
        let bytes = 0;
        let failed = false;
        for (const payload of payloads) {
          const chunk = await encode(payload, { refs });
          const opened = session.open({ onError() {} });
          try {
            opened.push(chunk);
            opened.end();
            holes += countHoles((await opened.result).value, seen);
            bytes += chunk.length;
          } catch (error) {
            // A later payload can refer to a value of a refused one, and
            // then fails because that value is missing.
            if (failed) {
              expect(error).toBeInstanceOf(SerovalError);
            } else {
              expectLimitError(error);
            }
            failed = true;
          }
        }
        expect(holes).toBeLessThanOrEqual(bytes + payloads.length * FREE_HOLES);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('refuses the smallest case: a large array with no elements', async () => {
    const chunks = [await encode(new Array(100_000))];
    await expect(decode(chunks, { onError() {} })).rejects.toBeInstanceOf(
      SerovalArrayLengthLimitError,
    );
  });

  it('accepts exactly one hole per byte past the free ones', async () => {
    // The array length takes a fixed number of bytes, so the payload size
    // does not depend on it.
    const size = (await encode(new Array(1))).length;
    const allowed = size + FREE_HOLES;
    const accepted = await encode(new Array(allowed));
    expect(accepted.length).toBe(size);
    const { value } = await decode<unknown[]>([accepted], { onError() {} });
    expect(value).toHaveLength(allowed);
    await expect(
      decode([await encode(new Array(allowed + 1))], { onError() {} }),
    ).rejects.toBeInstanceOf(SerovalArrayLengthLimitError);
  });

  it('keeps a small sparse array', async () => {
    const { value } = await decode<unknown[]>([await encode([1, , 3])], { onError() {} });
    expect(value).toHaveLength(3);
    expect(1 in value).toBe(false);
  });
});
