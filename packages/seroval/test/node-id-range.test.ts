// oxlint-disable typescript/no-unsafe-type-assertion -- The test edits untyped JSON nodes on purpose.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { fromCrossJSON, fromJSON, toCrossJSON, toJSON } from '../src';
import { ID_RANGE_FLOOR } from '../src/core/id-range';

/** Adds `offset` to every id in a payload: node ids, references and marks. */
function shiftIds<T>(payload: T, offset: number): T {
  const copy = structuredClone(payload);
  const stack: unknown[] = [copy];
  while (stack.length > 0) {
    const item = stack.pop();
    if (typeof item !== 'object' || item === null) {
      continue;
    }
    const record = item as Record<string, unknown>;
    if (typeof record.t === 'number' && typeof record.i === 'number') {
      record.i += offset;
    }
    for (const key of Object.keys(record)) {
      stack.push(record[key]);
    }
  }
  const json = copy as { m?: unknown };
  if (Array.isArray(json.m)) {
    const shifted: number[] = [];
    for (const id of json.m as number[]) {
      shifted.push(id + offset);
    }
    json.m = shifted;
  }
  return copy;
}

// Values that share objects, so payloads carry references and marks.
const valueArb = fc
  .array(fc.anything({ withMap: true, withSet: true, withDate: true }), {
    minLength: 1,
    maxLength: 4,
  })
  .map((items) => [...items, ...items]);

describe('node ids', () => {
  it('reads ids that stay close to the ids declared before them', () => {
    fc.assert(
      fc.property(valueArb, fc.nat({ max: 1000 }), (value, offset) => {
        expect(fromJSON(shiftIds(toJSON(value), offset))).toEqual(value);
        expect(fromCrossJSON(shiftIds(toCrossJSON(value), offset), { refs: new Map() })).toEqual(
          value,
        );
      }),
    );
  });

  it('refuses ids far past the ids declared before them', () => {
    fc.assert(
      fc.property(valueArb, fc.integer({ min: ID_RANGE_FLOOR, max: 2 ** 40 }), (value, offset) => {
        expect(() => fromJSON(shiftIds(toJSON(value), offset))).toThrow();
        expect(() =>
          fromCrossJSON(shiftIds(toCrossJSON(value), offset), { refs: new Map() }),
        ).toThrow();
      }),
    );
  });
});
