// oxlint-disable no-unsafe-type-assertion, no-unsafe-return -- The Temporal polyfill and Object.create give `any`.
import 'temporal-polyfill/global';
import { describe, expect, it } from 'vitest';
import { Feature, compileJSON, createReference, crossSerialize, serialize, toJSON } from '../src';

// The round trip properties in `test/properties` check that every mode gives
// the value back. They do not check what the output looks like, so this file
// pins the output text for one example of each kind of value. The output is
// not a stable format across versions: update the snapshot when a change to it
// is intended, and read the diff to see that the output did not grow or lose
// its escaping.

function createCycle(): unknown[] {
  const array: unknown[] = [];
  array.push(array, 1);
  return array;
}

function createMutualCycle(): object {
  const first: Record<string, unknown> = { name: 'first' };
  const second: Record<string, unknown> = { name: 'second', first };
  first.second = second;
  return first;
}

function createSparse(): unknown[] {
  const array: unknown[] = [];
  array[3] = 'tail';
  array.length = 6;
  return array;
}

function createError(): Error {
  const error = new TypeError('bad', { cause: 'why' });
  delete error.stack;
  return error;
}

function createAggregateError(): Error {
  const error = new AggregateError([new RangeError('inner')], 'many');
  delete error.stack;
  for (const inner of error.errors as Error[]) {
    delete inner.stack;
  }
  return error;
}

function createNullPrototype(): object {
  const value = Object.create(null) as Record<string, unknown>;
  value.key = 'value';
  value['quoted-key'] = 1;
  return value;
}

function createIterable(): object {
  return {
    *[Symbol.iterator](): Generator<number> {
      yield 1;
      yield 2;
    },
  };
}

const REFERENCE = createReference('output:reference', { name: 'registered' });
const SHARED = { shared: true };

const WELL_KNOWN_SYMBOLS = [
  'asyncIterator',
  'hasInstance',
  'isConcatSpreadable',
  'iterator',
  'match',
  'matchAll',
  'replace',
  'search',
  'species',
  'split',
  'toPrimitive',
  'toStringTag',
  'unscopables',
] as const;

const EXAMPLES: [string, () => unknown][] = [
  ...WELL_KNOWN_SYMBOLS.map((name): [string, () => unknown] => [
    `Symbol.${name}`,
    () => Symbol[name],
  ]),
  ['integer', () => 0xdeadbeef],
  ['float', () => 1.5],
  ['NaN', () => Number.NaN],
  ['Infinity', () => Number.POSITIVE_INFINITY],
  ['negative Infinity', () => Number.NEGATIVE_INFINITY],
  ['negative zero', () => -0],
  ['bigint', () => 123456789012345678901234567890n],
  ['negative bigint', () => -1n],
  ['true', () => true],
  ['false', () => false],
  ['null', () => null],
  ['undefined', () => undefined],
  ['string', () => 'hello'],
  ['string with quotes and backslash', () => '"\'\\'],
  ['string with a script end', () => '</script><!--'],
  ['string with line separators', () => String.fromCharCode(0x2028, 0x2029)],
  ['string with a lone surrogate', () => '\ud800'],
  ['string with a newline', () => 'a\nb\tc'],
  ['date', () => new Date(1_700_000_000_123)],
  ['invalid date', () => new Date(Number.NaN)],
  ['regexp', () => /ab+c/gi],
  ['regexp with a slash and a script end', () => /<\/script>\//],
  ['array', () => [1, 'two', null]],
  ['empty array', () => []],
  ['sparse array', createSparse],
  ['self-referencing array', createCycle],
  ['shared item', () => [SHARED, SHARED]],
  ['frozen array', () => Object.freeze([1, 2])],
  ['object', () => ({ a: 1, 'b-c': 2, 3: 'three' })],
  ['object with special keys', () => ({ constructor: 1, toString: 2, ['__proto__']: 3 })],
  ['empty object', () => ({})],
  ['null-prototype object', createNullPrototype],
  ['mutual cycle', createMutualCycle],
  ['frozen object', () => Object.freeze({ a: 1 })],
  ['sealed object', () => Object.seal({ a: 1 })],
  ['non-extensible object', () => Object.preventExtensions({ a: 1 })],
  ['object with Symbol.toStringTag', () => ({ [Symbol.toStringTag]: 'Tagged', a: 1 })],
  [
    'object with Symbol.isConcatSpreadable',
    () => ({ [Symbol.isConcatSpreadable]: true, length: 0 }),
  ],
  [
    'map',
    () =>
      new Map<unknown, unknown>([
        ['a', 1],
        [{ k: 1 }, new Set([1])],
      ]),
  ],
  ['empty map', () => new Map()],
  ['set', () => new Set([1, 'two', [3]])],
  ['empty set', () => new Set()],
  ['boxed string', () => Object('boxed')],
  ['boxed number', () => Object(1.5)],
  ['boxed boolean', () => Object(true)],
  ['boxed bigint', () => Object(10n)],
  ['Uint8Array', () => new Uint8Array([1, 2, 255])],
  ['Float64Array', () => new Float64Array([1.5, Number.NaN])],
  [
    'typed array view over a buffer',
    () => new Uint8Array(new Uint8Array([1, 2, 3, 4]).buffer, 1, 2),
  ],
  ['BigInt64Array', () => new BigInt64Array([1n, -1n])],
  ['ArrayBuffer', () => new Uint8Array([1, 2, 3]).buffer],
  ['DataView', () => new DataView(new Uint8Array([1, 2, 3, 4]).buffer, 1, 2)],
  ['error', createError],
  ['aggregate error', createAggregateError],
  ['well-known symbols in an array', () => [Symbol.asyncIterator, Symbol.toPrimitive]],
  ['iterable', createIterable],
  ['registered reference', () => REFERENCE],
  ['Temporal.Instant', () => Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000)],
  ['Temporal.PlainDate', () => Temporal.PlainDate.from('2024-02-29')],
  ['Temporal.PlainTime', () => Temporal.PlainTime.from('12:34:56.789')],
  ['Temporal.PlainDateTime', () => Temporal.PlainDateTime.from('2024-02-29T12:34:56')],
  ['Temporal.PlainYearMonth', () => Temporal.PlainYearMonth.from('2024-02')],
  ['Temporal.PlainMonthDay', () => Temporal.PlainMonthDay.from('02-29')],
  ['Temporal.Duration', () => Temporal.Duration.from('PT1H30M')],
  [
    'Temporal.ZonedDateTime',
    () => Temporal.ZonedDateTime.from('2024-02-29T12:34:56+08:00[Asia/Manila]'),
  ],
];

// A snapshot file cannot hold a lone surrogate, so the output shows it as an escape.
function show(output: string): string {
  return output.replace(/[\ud800-\udfff]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16)}`);
}

describe('output', () => {
  for (const [name, create] of EXAMPLES) {
    describe(name, () => {
      it('serialize', () => {
        expect(show(serialize(create()))).toMatchSnapshot();
      });

      it('crossSerialize', () => {
        expect(show(crossSerialize(create()))).toMatchSnapshot();
      });

      it('crossSerialize with a scope', () => {
        expect(show(crossSerialize(create(), { scopeId: 'example' }))).toMatchSnapshot();
      });
    });
  }

  describe('without Object.assign', () => {
    const disabledFeatures = Feature.ObjectAssign;
    const objects: [string, () => unknown][] = [
      ['object', () => ({ example: 'valid identifier', '%example': 'invalid identifier', 1: 2 })],
      ['null-prototype object', createNullPrototype],
    ];
    for (const [name, create] of objects) {
      it(`serialize ${name}`, () => {
        expect(serialize(create(), { disabledFeatures })).toMatchSnapshot();
      });

      it(`compileJSON ${name}`, () => {
        expect(compileJSON(toJSON(create(), { disabledFeatures }))).toMatchSnapshot();
      });
    }
  });
});
