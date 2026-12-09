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

const MODES: [string, Run][] = [
  ['serialize', (source) => evaluate(serialize(source))],
  ['serializeAsync', async (source) => evaluate(await serializeAsync(source))],
  ['toJSON', (source) => fromJSON<Error>(toJSON(source))],
  ['toJSONAsync', async (source) => fromJSON<Error>(await toJSONAsync(source))],
  ['crossSerialize', (source) => evaluateCross(crossSerialize(source))],
  ['crossSerializeAsync', async (source) => evaluateCross(await crossSerializeAsync(source))],
  ['toCrossJSON', (source) => fromCrossJSON<Error>(toCrossJSON(source), { refs: new Map() })],
  [
    'toCrossJSONAsync',
    async (source) => fromCrossJSON<Error>(await toCrossJSONAsync(source), { refs: new Map() }),
  ],
  ['binary', async (source) => (await roundtrip<Error>(source)).value],
];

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
    });
  }

  it('sends no name for an AggregateError with its default name', () => {
    const source = new AggregateError([], 'a');
    expect(JSON.stringify(toJSON(source))).not.toContain('"name"');
    expect(JSON.stringify(toCrossJSON(source))).not.toContain('"name"');
  });
});
