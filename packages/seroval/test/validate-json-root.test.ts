import { describe, expect, it } from 'vitest';
import {
  SerovalError,
  type SerovalJSON,
  type SerovalNode,
  compileJSON,
  fromCrossJSON,
  fromJSON,
  toJSON,
} from '../src';

// The root of a JSON payload comes from outside, so every shape must end in a
// Seroval error and never in a bare TypeError.
function expectSerovalError(run: () => unknown, code?: string): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(SerovalError);
  if (code !== undefined) {
    expect(caught).toHaveProperty('code', code);
  }
}

// A value of any shape, passed where the decoders expect a payload.
function asPayload(value: unknown): SerovalJSON {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the payload is malformed on purpose.
  return value as SerovalJSON;
}

function asNode(value: unknown): SerovalNode {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the node is malformed on purpose.
  return value as SerovalNode;
}

// A payload whose `f` or `m` is replaced. `undefined` leaves the field out.
function withRoot(field: 'f' | 'm', value: unknown): SerovalJSON {
  const { t, f, m } = toJSON({ a: 1 });
  const json: Record<string, unknown> = { t };
  if (field === 'f') {
    json.m = m;
  } else {
    json.f = f;
  }
  if (value !== undefined) {
    json[field] = value;
  }
  return asPayload(json);
}

const NOT_OBJECTS: [string, unknown][] = [
  ['null', null],
  ['undefined', undefined],
  ['number', 0],
  ['string', 'abc'],
  ['boolean', true],
  ['array', []],
  ['array with a payload', [toJSON(1)]],
];

const BAD_FEATURES: [string, unknown][] = [
  ['missing', undefined],
  ['null', null],
  ['string', '1'],
  ['object', {}],
  ['array', []],
  ['float', 1.5],
  ['NaN', Number.NaN],
];

const BAD_MARKED: [string, unknown][] = [
  ['missing', undefined],
  ['null', null],
  ['number', 0],
  ['string', '12'],
  ['object', { length: 1 }],
  ['hostile object', { kind: 'hostile', value: 0 }],
  ['float id', [1.5]],
  ['negative id', [-1]],
  ['string id', ['1']],
  ['NaN id', [Number.NaN]],
  ['nested array id', [[1]]],
  ['null id', [null]],
];

describe('JSON payload root validation', () => {
  describe.each([
    ['fromJSON', (value: unknown) => fromJSON(asPayload(value))],
    ['compileJSON', (value: unknown) => compileJSON(asPayload(value))],
  ])('%s', (_name, decode) => {
    it.each(NOT_OBJECTS)('rejects a payload that is %s', (_label, value) => {
      expectSerovalError(() => decode(value), 'SRV008');
    });

    it.each(BAD_FEATURES)('rejects features that are %s', (_label, value) => {
      expectSerovalError(() => decode(withRoot('f', value)), 'SRV008');
    });

    it.each(BAD_MARKED)('rejects marked ids that are %s', (_label, value) => {
      expectSerovalError(() => decode(withRoot('m', value)), 'SRV008');
    });
  });

  it('still decodes a genuine payload', () => {
    expect(fromJSON(toJSON({ a: [1, 2] }))).toEqual({ a: [1, 2] });
    expect(typeof compileJSON(toJSON({ a: 1 }))).toBe('string');
  });

  describe('fromCrossJSON', () => {
    it.each(NOT_OBJECTS)('rejects a node that is %s', (_label, value) => {
      expectSerovalError(() => fromCrossJSON(asNode(value), { refs: new Map() }));
    });

    it('rejects an object with no node type', () => {
      expectSerovalError(() => fromCrossJSON(asNode({}), { refs: new Map() }));
    });
  });
});
