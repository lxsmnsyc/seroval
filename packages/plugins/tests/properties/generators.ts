import { createReference, createStream, isStream } from 'seroval';
import type { FindDifference } from '../../../seroval/test/properties/compare';
import { type Generators, createGenerators } from '../../../seroval/test/properties/generators';

// The generators build their references and streams with the built `seroval`,
// the copy that the plugins and the decoders under test use.
const generators: Generators = createGenerators({ createReference, createStream, isStream });

export const { createValueArbWith, registerLeaf } = generators;
export const findDifference: FindDifference = generators.findDifference;
