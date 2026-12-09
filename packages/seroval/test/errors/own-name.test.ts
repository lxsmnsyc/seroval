import { describe, expect, it } from 'vitest';
import {
  crossSerialize,
  crossSerializeAsync,
  fromCrossJSON,
  fromJSON,
  serialize,
  serializeAsync,
  toCrossJSON,
  toCrossJSONAsync,
  toJSON,
  toJSONAsync,
} from '../../src';
import { Feature } from '../../src/shared';
import { roundtrip } from '../binary/utils';

type ErrorFactory = [string, () => Error];

function withName<T extends Error>(error: T, name: string): T {
  Object.defineProperty(error, 'name', { value: name, configurable: true, writable: true });
  return error;
}

class Custom extends Error {}
class CustomAggregate extends AggregateError {}

const CASES: ErrorFactory[] = [
  ['Error', () => new Error('a')],
  ['Error named Error', () => withName(new Error('a'), 'Error')],
  ['Error named TypeError', () => withName(new Error('a'), 'TypeError')],
  ['Error named Custom', () => withName(new Error('a'), 'Custom')],
  ['TypeError', () => new TypeError('a')],
  ['TypeError named Error', () => withName(new TypeError('a'), 'Error')],
  ['TypeError named RangeError', () => withName(new TypeError('a'), 'RangeError')],
  ['RangeError named Error', () => withName(new RangeError('a'), 'Error')],
  ['Error subclass named Error', () => withName(new Custom('a'), 'Error')],
  ['AggregateError subclass named Error', () => withName(new CustomAggregate([], 'a'), 'Error')],
  ['AggregateError', () => new AggregateError([], 'a')],
  ['AggregateError named Error', () => withName(new AggregateError([], 'a'), 'Error')],
  ['AggregateError named TypeError', () => withName(new AggregateError([], 'a'), 'TypeError')],
  ['AggregateError named Custom', () => withName(new AggregateError([], 'a'), 'Custom')],
];

function evaluate(code: string): Error {
  // oxlint-disable-next-line no-eval -- evaluates the library's own trusted output.
  const value: unknown = (0, eval)(code);
  if (!(value instanceof Error)) {
    throw new TypeError('the output is not an Error');
  }
  return value;
}

function evaluateCross(code: string): Error {
  return evaluate('(()=>{var $R=[];return ' + code + '})()');
}

type Run = (source: Error) => Error | Promise<Error>;

function createModes(options: { disabledFeatures?: number }): [string, Run][] {
  return [
    ['serialize', (source) => evaluate(serialize(source, options))],
    ['serializeAsync', async (source) => evaluate(await serializeAsync(source, options))],
    ['toJSON', (source) => fromJSON<Error>(toJSON(source, options))],
    ['toJSONAsync', async (source) => fromJSON<Error>(await toJSONAsync(source, options))],
    ['crossSerialize', (source) => evaluateCross(crossSerialize(source, options))],
    [
      'crossSerializeAsync',
      async (source) => evaluateCross(await crossSerializeAsync(source, options)),
    ],
    [
      'toCrossJSON',
      (source) => fromCrossJSON<Error>(toCrossJSON(source, options), { refs: new Map() }),
    ],
    [
      'toCrossJSONAsync',
      async (source) =>
        fromCrossJSON<Error>(await toCrossJSONAsync(source, options), { refs: new Map() }),
    ],
    ['binary', async (source) => (await roundtrip<Error>(source, { serialize: options })).value],
  ];
}

const MODES = createModes({});
const MODES_WITHOUT_AGGREGATE = createModes({ disabledFeatures: Feature.AggregateError });

describe('error own name', () => {
  for (const [mode, run] of MODES) {
    describe(mode, () => {
      for (const [label, create] of CASES) {
        it(`keeps the name of ${label}`, async () => {
          const source = create();
          const result = await run(source);
          expect(result.name).toBe(source.name);
          // A subclass decodes as its built-in base, so only the name is compared.
          if (!(source instanceof Custom || source instanceof CustomAggregate)) {
            expect(Object.getPrototypeOf(result)).toBe(Object.getPrototypeOf(source));
          }
          expect(result.message).toBe('a');
        });
      }

      // A subclass without its own name decodes with its class name, as an
      // Error subclass always has.
      it('names a subclass without an own name after its class', async () => {
        expect((await run(new Custom('a'))).name).toBe('Custom');
        expect((await run(new CustomAggregate([], 'a'))).name).toBe('CustomAggregate');
      });
    });
  }

  // Without the feature an AggregateError is sent as a plain Error, so its
  // name is the only thing that tells the decoder what it was.
  for (const [mode, run] of MODES_WITHOUT_AGGREGATE) {
    describe(`${mode} without AggregateError`, () => {
      for (const [label, create] of CASES.filter(([name]) => name.startsWith('AggregateError'))) {
        it(`keeps the name of ${label}`, async () => {
          const source = create();
          const result = await run(source);
          expect(result.name).toBe(source.name);
          expect(result.message).toBe('a');
        });
      }
    });
  }

  it('sends no name for an AggregateError with its default name', () => {
    const source = new AggregateError([], 'a');
    expect(JSON.stringify(toJSON(source))).not.toContain('"name"');
    expect(JSON.stringify(toCrossJSON(source))).not.toContain('"name"');
  });
});
