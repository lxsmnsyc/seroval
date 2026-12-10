import { type Arbitraries, type ArbitrariesOptions } from './arbitraries';
import { type AsyncValues, type AsyncValuesOptions } from './async-values';
import { type FindDifference } from './compare';
export type GeneratorsOptions = ArbitrariesOptions & Pick<AsyncValuesOptions, 'createStream' | 'isStream'>;
export interface Generators extends Arbitraries, AsyncValues {
    findDifference: FindDifference;
}
/**
 * Creates every generator that depends on a copy of `seroval`. The values it
 * makes (references, streams) must come from the same copy as the serializer
 * and the decoder under test, so each package passes the copy it tests: the
 * sources in `packages/seroval`, the built package in the others.
 */
export declare function createGenerators(options: GeneratorsOptions): Generators;
