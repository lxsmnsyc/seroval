import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { isValidIdentifier } from '../../src/core/utils/is-valid-identifier';
import { FUZZ_PARAMETERS } from './arbitraries';

// The serializer writes a key without quotes only when this says it is safe.
// A digit may continue an identifier, but never start one.
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const textArb = fc.oneof(
  { weight: 1, arbitrary: fc.string({ unit: 'binary', maxLength: 8 }) },
  // Mostly characters that an identifier may hold, so long runs of valid text are common.
  { weight: 3, arbitrary: fc.stringMatching(/^[0-9A-Za-z_$ %-]{0,8}$/) },
);

describe('isValidIdentifier', () => {
  it('accepts exactly the names an identifier may have', () => {
    fc.assert(
      fc.property(textArb, (text) => {
        expect(isValidIdentifier(text)).toBe(IDENTIFIER.test(text));
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('refuses a name that starts with a digit', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 9 }),
        fc.stringMatching(/^[0-9A-Za-z_$]{0,6}$/),
        (digit, rest) => {
          expect(isValidIdentifier(`${digit}${rest}`)).toBe(false);
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});
