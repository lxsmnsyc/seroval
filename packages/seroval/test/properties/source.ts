import { createReference, createStream, isStream } from '../../src';
import { createGenerators } from './generators';

// The generators of the core tests run on the sources of seroval.
export const {
  REFERENCE_IDS,
  REFERENCES,
  valueArb,
  createValueArbWith,
  registerLeaf,
  asyncRootArb,
  buildAsyncValue,
  findAsyncDifference,
  findDifference,
} = createGenerators({ createReference, createStream, isStream });
