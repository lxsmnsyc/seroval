import { createReference, createStream, isStream } from 'seroval';
import type { AsyncValues } from '../../../seroval/test/properties/async-values';
import type { FindDifference } from '../../../seroval/test/properties/compare';
import { type Generators, createGenerators } from '../../../seroval/test/properties/generators';

// The generators build their references and streams with the built `seroval`,
// the copy that the transport and the decoders under test use.
const generators: Generators = createGenerators({ createReference, createStream, isStream });

export const { REFERENCE_IDS, REFERENCES, valueArb, createValueArbWith, registerLeaf } = generators;

export const asyncRootArb: AsyncValues['asyncRootArb'] = generators.asyncRootArb;
export const buildAsyncValue: AsyncValues['buildAsyncValue'] = generators.buildAsyncValue;
export const findAsyncDifference: AsyncValues['findAsyncDifference'] =
  generators.findAsyncDifference;
export const findDifference: FindDifference = generators.findDifference;
