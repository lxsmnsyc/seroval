import assert from 'node:assert';
import { describe, expect, it } from 'vitest';
import {
  SerovalDeserializationError,
  SerovalMalformedNodeError,
  createCrossDeserializer,
  fromCrossJSON,
  fromJSON,
  toCrossJSON,
  toJSON,
  toJSONAsync,
} from '../src';
import { SerovalNodeType } from '../src/core/constants';
import type { SerovalBoxedNode, SerovalIndexedValueNode, SerovalNode } from '../src/core/types';

function wrapInBoxed(id: number, inner: SerovalNode): SerovalBoxedNode {
  const node = toJSON(Object(1)).t;
  assert(node.t === SerovalNodeType.Boxed);
  node.i = id;
  node.f = inner;
  return node;
}

function makeIndexedRef(id: number): SerovalIndexedValueNode {
  const shared = {};
  const node = toJSON([shared, shared]).t;
  assert(node.t === SerovalNodeType.Array);
  const ref = node.a[1];
  assert(ref !== 0 && ref.t === SerovalNodeType.IndexedValue);
  ref.i = id;
  return ref;
}

function buildSyncIteratorNode(): SerovalNode {
  const json = toJSON({
    *[Symbol.iterator](): Generator<number> {
      yield 1;
    },
  });
  assert(json.t.t === SerovalNodeType.Object);
  const val = json.t.p.v[0];
  assert(val.t === SerovalNodeType.IteratorFactoryInstance);
  return val;
}

function buildObjectWithValue(key: string, value: SerovalNode): ReturnType<typeof toJSON> {
  const base = toJSON({ placeholder: 1 });
  assert(base.t.t === SerovalNodeType.Object);
  base.t.p.k[0] = key;
  base.t.p.v[0] = value;
  return base;
}

function expectMalformed(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(SerovalDeserializationError);
  assert(caught instanceof SerovalDeserializationError);
  expect(caught.cause).toBeInstanceOf(SerovalMalformedNodeError);
}

describe('boxed node primitive validation', () => {
  it('preserves valid boxed primitives and rejects direct iterator under then', () => {
    const primitives: unknown[] = [true, false, 42, Number.NaN, 'hello', 123n];
    for (const primitive of primitives) {
      const item: unknown = Object(primitive);
      expect(fromJSON<object>(toJSON(item)).valueOf()).toBe(primitive);
      expect(fromCrossJSON<object>(toCrossJSON(item), { refs: new Map() }).valueOf()).toBe(
        primitive,
      );
    }
    expectMalformed(() => fromJSON(buildObjectWithValue('then', buildSyncIteratorNode())));
  });

  it('rejects Boxed(IteratorFactoryInstance) under "then" in fromJSON', () => {
    const payload = buildObjectWithValue('then', wrapInBoxed(999, buildSyncIteratorNode()));
    expectMalformed(() => fromJSON(payload));
  });

  it('rejects Boxed(AsyncIteratorFactoryInstance) under "then" in fromJSON', async () => {
    const json = await toJSONAsync({
      async *[Symbol.asyncIterator](): AsyncGenerator<number> {
        yield await Promise.resolve(1);
      },
    });
    assert(json.t.t === SerovalNodeType.Object);
    json.t.p.k[0] = 'then';
    json.t.p.v[0] = wrapInBoxed(998, json.t.p.v[0]);
    expectMalformed(() => fromJSON(json));
  });

  it('rejects Boxed and IndexedValue-to-Boxed in fromCrossJSON and createCrossDeserializer', () => {
    const crossPayload = toCrossJSON({ a: 1, b: 2 });
    assert(crossPayload.t === SerovalNodeType.Object);
    crossPayload.p.k[0] = 'ok';
    crossPayload.p.v[0] = wrapInBoxed(900, buildSyncIteratorNode());
    crossPayload.p.k[1] = 'then';
    crossPayload.p.v[1] = makeIndexedRef(900);

    expectMalformed(() => fromCrossJSON(crossPayload, { refs: new Map() }));
    const deserializer = createCrossDeserializer({ refs: new Map() });
    expectMalformed(() => deserializer.deserialize(crossPayload));
  });

  it('rejects Boxed(IteratorFactoryInstance) under "toJSON" or "hasOwnProperty"', () => {
    const toJsonPayload = toJSON({ role: 'admin', toJSON: 1 });
    assert(toJsonPayload.t.t === SerovalNodeType.Object);
    toJsonPayload.t.p.v[1] = wrapInBoxed(901, buildSyncIteratorNode());
    expectMalformed(() => fromJSON(toJsonPayload));

    const hasOwnPayload = buildObjectWithValue(
      'hasOwnProperty',
      wrapInBoxed(902, buildSyncIteratorNode()),
    );
    expectMalformed(() => fromJSON(hasOwnPayload));
  });

  it('rejects Boxed wrapping a non-primitive object node', () => {
    const innerObj = toJSON({ nested: 1 }).t;
    const payload = toJSON(Object(1));
    assert(payload.t.t === SerovalNodeType.Boxed);
    payload.t.f = innerObj;
    expectMalformed(() => fromJSON(payload));
  });
});
