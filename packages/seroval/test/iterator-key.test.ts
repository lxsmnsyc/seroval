import { describe, expect, it } from 'vitest';
import {
  SerovalDeserializationError,
  SerovalMalformedNodeError,
  createReference,
  fromCrossJSON,
  fromJSON,
  toCrossJSON,
  toJSON,
} from '../src';
import { SerovalNodeType, Symbols } from '../src/core/constants';
import type { SerovalNode } from '../src/core/types';

// A loop over an object calls what it holds under `Symbol.iterator`, and
// `for await` calls what is under `Symbol.asyncIterator`. The encoder writes
// only its own iterator node there. Any other node, such as a reference to a
// registered function, is refused.

let calls = 0;
const registered = createReference('iterator-key:function', () => {
  calls++;
  return [][Symbol.iterator]();
});

const VALUES: Record<string, unknown> = {
  reference: registered,
  boxed: Object('text'),
  number: 1,
  string: 'text',
  array: [1, 2],
  object: { a: 1 },
};

function createSource(value: unknown): unknown[] {
  return [
    value,
    {
      *[Symbol.iterator]() {
        yield 1;
      },
    },
  ];
}

// Moves the first item under the symbol key of the second one.
function forgeIteratorKey(root: SerovalNode, symbol: Symbols): void {
  if (root.t !== SerovalNodeType.Array) {
    throw new Error('expected an array node');
  }
  const [value, object] = root.a;
  if (!value || !object || object.t !== SerovalNodeType.Object) {
    throw new Error('expected a value and an object node');
  }
  const record = object.p;
  for (let index = 0; index < record.k.length; index++) {
    const key = record.k[index];
    if (typeof key !== 'string' && key.t === SerovalNodeType.WKSymbol) {
      (key as { s: Symbols }).s = symbol;
      record.v[index] = value;
      root.a[0] = toJSON('moved').t;
      return;
    }
  }
  throw new Error('expected a symbol key');
}

// The decoders wrap the error that refused the node.
function expectRefused(decode: () => unknown): void {
  let caught: unknown;
  try {
    decode();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(SerovalDeserializationError);
  expect((caught as Error).cause).toBeInstanceOf(SerovalMalformedNodeError);
}

function defineCases(symbol: Symbols, name: string, kind: string, value: unknown): void {
  it(`fromJSON refuses a ${kind} under ${name}`, () => {
    const json = toJSON(createSource(value));
    forgeIteratorKey(json.t, symbol);
    expectRefused(() => fromJSON(json));
    expect(calls).toBe(0);
  });

  it(`fromCrossJSON refuses a ${kind} under ${name}`, () => {
    const node = toCrossJSON(createSource(value));
    forgeIteratorKey(node, symbol);
    expectRefused(() => fromCrossJSON(node, { refs: new Map() }));
    expect(calls).toBe(0);
  });
}

describe('iterator keys', () => {
  for (const symbol of [Symbols.Iterator, Symbols.AsyncIterator]) {
    const name = symbol === Symbols.Iterator ? 'Symbol.iterator' : 'Symbol.asyncIterator';
    for (const [kind, value] of Object.entries(VALUES)) {
      defineCases(symbol, name, kind, value);
    }
  }

  it('keeps the iterator that the encoder wrote', () => {
    const [, iterable] = fromJSON<[number, Iterable<number>]>(toJSON(createSource(0)));
    expect([...iterable]).toEqual([1]);
  });
});
