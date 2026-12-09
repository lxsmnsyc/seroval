import { describe, expect, it } from 'vitest';
import {
  SerovalDeserializationError,
  SerovalMalformedNodeError,
  fromCrossJSON,
  fromJSON,
  toCrossJSON,
  toJSON,
} from '../src';
import { SerovalNodeType } from '../src/core/constants';
import type { SerovalNode } from '../src/core/types';

function expectMalformed(callback: () => unknown): void {
  try {
    callback();
  } catch (error) {
    expect(error).toBeInstanceOf(SerovalDeserializationError);
    expect((error as SerovalDeserializationError).cause).toBeInstanceOf(SerovalMalformedNodeError);
    return;
  }
  throw new Error('Expected deserialization failure');
}

// Moves the reference to the second element before the definition of its id.
function swapItems(node: unknown): void {
  const array = node as { a: SerovalNode[] };
  array.a = [array.a[1], array.a[0]];
}

describe('forward references', () => {
  const shared = { a: 1 };

  it('rejects a reference before its definition in fromJSON', () => {
    const json = toJSON([shared, shared]);
    swapItems(json.t);
    expectMalformed(() => fromJSON(json));
  });

  it('rejects a reference before its definition in fromCrossJSON', () => {
    const json = toCrossJSON([shared, shared]);
    swapItems(json);
    expectMalformed(() => fromCrossJSON(json, {}));
  });

  it('rejects a reference to an id nothing defines', () => {
    const json = toJSON([1]);
    (json.t as unknown as { a: SerovalNode[] }).a = [
      { t: SerovalNodeType.IndexedValue, i: 99 } as SerovalNode,
    ];
    expectMalformed(() => fromJSON(json));
  });

  it('decodes a reference after its definition', () => {
    const result = fromJSON(toJSON([shared, shared])) as unknown[];
    expect(result[0]).toBe(result[1]);
  });

  it('decodes a cycle', () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const result = fromJSON(toJSON(cycle)) as Record<string, unknown>;
    expect(result.self).toBe(result);
  });
});
