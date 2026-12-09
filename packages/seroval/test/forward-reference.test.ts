import { describe, expect, it } from 'vitest';
import {
  SerovalDeserializationError,
  SerovalMalformedNodeError,
  fromCrossJSON,
  fromJSON,
  toCrossJSON,
  toJSON,
  toJSONAsync,
} from '../src';
import { SerovalNodeType } from '../src/core/constants';
import {
  createArrayNode,
  createIndexedValueNode,
  createSequenceNode,
  createWKSymbolNode,
} from '../src/core/base-primitives';
import { createSerovalNode } from '../src/core/node';
import type { SerovalNode } from '../src/core/types';

function expectMalformed(callback: () => unknown): void {
  try {
    callback();
  } catch (error) {
    expect(error).toBeInstanceOf(SerovalDeserializationError);
    if (error instanceof SerovalDeserializationError) {
      expect(error.cause).toBeInstanceOf(SerovalMalformedNodeError);
    }
    return;
  }
  throw new Error('Expected deserialization failure');
}

// Puts the reference before the definition it points to.
function swapItems(node: SerovalNode): void {
  if (node.t !== SerovalNodeType.Array) {
    throw new Error('Wrong fixture');
  }
  node.a = [node.a[1], node.a[0]];
}

// A tree payload with an empty marked list, so no id is stored.
function createUnmarked(node: SerovalNode): { t: SerovalNode; f: number; m: number[] } {
  return { t: node, f: 127, m: [] };
}

function* seq(n: number): Generator<number> {
  for (let i = 0; i < n; i++) {
    yield i;
  }
}

async function* count(n: number): AsyncGenerator<number> {
  for (let i = 0; i < n; i++) {
    yield await Promise.resolve(i);
  }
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
    expectMalformed(() =>
      fromJSON(createUnmarked(createArrayNode(0, [], [createIndexedValueNode(99)]))),
    );
  });

  it('rejects a reference to a sequence that the marked list left out', () => {
    const sequence = createSequenceNode(5, [], -1, -1);
    expectMalformed(() =>
      fromJSON(createUnmarked(createArrayNode(0, [], [sequence, createIndexedValueNode(5)]))),
    );
  });

  it('rejects a reference to a factory that the marked list left out', () => {
    const factory = createSerovalNode(
      SerovalNodeType.IteratorFactory,
      5,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      createWKSymbolNode(6, Symbol.iterator),
    );
    expectMalformed(() =>
      fromJSON(createUnmarked(createArrayNode(0, [], [factory, createIndexedValueNode(5)]))),
    );
  });

  it('decodes a reference after its definition', () => {
    const result = fromJSON<object[]>(toJSON([shared, shared]));
    expect(result[0]).toBe(result[1]);
  });

  it('decodes a cycle', () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const result = fromJSON<Record<string, unknown>>(toJSON(cycle));
    expect(result.self).toBe(result);
  });

  it('decodes two iterables that share a factory', () => {
    const [first, second] = fromJSON<Iterable<number>[]>(toJSON([seq(2), seq(1)]));
    expect([...first]).toEqual([0, 1]);
    expect([...second]).toEqual([0]);
    const [third, fourth] = fromCrossJSON<Iterable<number>[]>(toCrossJSON([seq(2), seq(1)]), {});
    expect([...third]).toEqual([0, 1]);
    expect([...fourth]).toEqual([0]);
  });

  it('decodes two async iterables that share a factory', async () => {
    const [first, second] = fromJSON<AsyncIterable<number>[]>(
      await toJSONAsync([count(2), count(1)]),
    );
    const items: number[] = [];
    for await (const item of first) {
      items.push(item);
    }
    for await (const item of second) {
      items.push(item);
    }
    expect(items).toEqual([0, 1, 0]);
  });
});
