import { type Arbitraries, type ArbitrariesOptions, createArbitraries } from './arbitraries';
import { type AsyncValues, type AsyncValuesOptions, createAsyncValues } from './async-values';
import { type FindDifference, createComparison } from './compare';

export type GeneratorsOptions = ArbitrariesOptions &
  Pick<AsyncValuesOptions, 'createStream' | 'isStream'>;

export interface Generators extends Arbitraries, AsyncValues {
  findDifference: FindDifference;
}

/**
 * Creates every generator that depends on a copy of `seroval`. The values it
 * makes (references, streams) must come from the same copy as the serializer
 * and the decoder under test, so each package passes the copy it tests: the
 * sources in `packages/seroval`, the built package in the others.
 */
export function createGenerators(options: GeneratorsOptions): Generators {
  const arbitraries = createArbitraries(options);
  const findDifference = createComparison(arbitraries.REFERENCES);
  const asyncValues = createAsyncValues({
    createStream: options.createStream,
    isStream: options.isStream,
    valueArb: arbitraries.valueArb,
    findDifference,
  });
  return { ...arbitraries, ...asyncValues, findDifference };
}
