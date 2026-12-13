import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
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
import { evaluateCross, streamCross, streamCrossJSON } from './utils/cross';

// A subclass of a typed array or DataView, such as Node's Buffer, is sent with
// only the bytes it covers. Small Buffers share one pool of memory, so sending
// the whole backing buffer would send other Buffers' contents.

type ViewConstructor = new (
  buffer: ArrayBuffer,
  byteOffset: number,
  length: number,
) => ArrayBufferView;

const BASES: [ViewConstructor, number][] = [
  [Int8Array, 1],
  [Uint8Array, 1],
  [Uint8ClampedArray, 1],
  [Int16Array, 2],
  [Uint16Array, 2],
  [Int32Array, 4],
  [Uint32Array, 4],
  [Float32Array, 4],
  [Float64Array, 8],
  [BigInt64Array, 8],
  [BigUint64Array, 8],
  [DataView, 1],
];

function createSubclass(base: ViewConstructor): ViewConstructor {
  return class extends base {};
}

interface Shape {
  base: number;
  buffer: boolean;
  before: number;
  length: number;
  after: number;
}

const shapeArb = fc.record({
  base: fc.nat({ max: BASES.length - 1 }),
  buffer: fc.boolean(),
  before: fc.nat({ max: 16 }),
  length: fc.nat({ max: 16 }),
  after: fc.integer({ min: 1, max: 16 }),
});

// A view in the middle of a larger buffer. Every byte outside the view is
// 0xEE, every byte inside it is its index.
function createView(shape: Shape): ArrayBufferView {
  const [base, size] = BASES[shape.base];
  const buffer = new ArrayBuffer((shape.before + shape.length + shape.after) * size);
  const bytes = new Uint8Array(buffer);
  bytes.fill(0xee);
  for (let index = 0; index < shape.length * size; index++) {
    bytes[shape.before * size + index] = index;
  }
  // Buffer is the subclass that shares memory in practice. It exists only for
  // Uint8Array.
  if (shape.buffer && base === Uint8Array) {
    return Buffer.from(buffer, shape.before, shape.length);
  }
  const View = createSubclass(base);
  return new View(
    buffer,
    shape.before * size,
    base === DataView ? shape.length * size : shape.length,
  );
}

function expectOwnBytes(view: ArrayBufferView, back: unknown): void {
  if (!ArrayBuffer.isView(back)) {
    throw new TypeError('expected a view');
  }
  const result = back;
  expect(result.byteOffset).toBe(0);
  expect(result.buffer.byteLength).toBe(view.byteLength);
  expect([...new Uint8Array(result.buffer)]).toEqual([
    ...new Uint8Array(view.buffer, view.byteOffset, view.byteLength),
  ]);
}

const MODES: [string, (value: ArrayBufferView) => unknown][] = [
  ['serialize', (value) => deserialize(serialize(value))],
  ['serializeAsync', async (value) => deserialize(await serializeAsync(value))],
  ['toJSON', (value) => fromJSON(toJSON(value))],
  ['toJSONAsync', async (value) => fromJSON(await toJSONAsync(value))],
  ['crossSerialize', (value) => evaluateCross(crossSerialize(value))],
  ['crossSerializeAsync', async (value) => evaluateCross(await crossSerializeAsync(value))],
  ['crossSerializeStream', async (value) => await streamCross(value)],
  ['toCrossJSON', (value) => fromCrossJSON(toCrossJSON(value), { refs: new Map() })],
  [
    'toCrossJSONAsync',
    async (value) => fromCrossJSON(await toCrossJSONAsync(value), { refs: new Map() }),
  ],
  ['toCrossJSONStream', async (value) => await streamCrossJSON(value)],
];

describe('view subclasses carry only their own bytes', () => {
  it.each(MODES)('%s', async (_, roundTrip) => {
    await fc.assert(
      fc.asyncProperty(shapeArb, async (shape) => {
        const view = createView(shape);
        expectOwnBytes(view, await roundTrip(view));
      }),
    );
  });

  it('sends a pooled Buffer without its neighbours', () => {
    // Small Buffers come from Node's pool. A new pool starts when the old one
    // is full, so allocate again until both are in the same one.
    let neighbour = Buffer.from('neighbour bytes');
    let value = Buffer.from('ok');
    while (value.buffer !== neighbour.buffer) {
      neighbour = Buffer.from('neighbour bytes');
      value = Buffer.from('ok');
    }
    const back = deserialize<Uint8Array>(serialize(value));
    expect(back.buffer.byteLength).toBe(2);
    expect(Buffer.from(back).toString()).toBe('ok');
  });

  it('still sends a plain view with its whole buffer', () => {
    const buffer = new ArrayBuffer(8);
    const back = fromJSON<Uint8Array>(toJSON(new Uint8Array(buffer, 2, 3)));
    expect(back.byteOffset).toBe(2);
    expect(back.buffer.byteLength).toBe(8);
  });
});
