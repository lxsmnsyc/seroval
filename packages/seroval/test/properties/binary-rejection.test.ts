import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SerovalError, SerovalUnsupportedTypeError, createReference } from '../../src';
import { FUZZ_PARAMETERS } from './arbitraries';
import { decode, encode } from './binary';
import { settleWithin } from './helpers';
import { valueArb } from './source';

// Values that binary mode must refuse, and payloads that name a reference the
// receiver does not have.

let unhandled: unknown[] = [];

function recordUnhandled(reason: unknown): void {
  unhandled.push(reason);
}

beforeAll(() => {
  process.on('unhandledRejection', recordUnhandled);
});

afterAll(() => {
  process.off('unhandledRejection', recordUnhandled);
});

// A symbol that is not well-known: the receiver could not tell which one it is.
const symbolArb = fc.oneof(
  fc.string({ maxLength: 8 }).map((description) => Symbol(description)),
  fc.string({ maxLength: 8 }).map((description) => Symbol.for(description)),
);

// Puts the value inside an array, an object, a Map, a Set or a promise.
const holderArb = fc.constantFrom<(value: unknown) => unknown>(
  (value) => value,
  (value) => [1, value],
  (value) => ({ key: value }),
  (value) => new Map([['key', value]]),
  (value) => new Map([[value, 'value']]),
  (value) => new Set([value]),
  (value) => ({ promise: Promise.resolve(value) }),
);

describe('binary unsupported symbols', () => {
  it('refuses a symbol that is not well-known, anywhere in a value', async () => {
    await fc.assert(
      fc.asyncProperty(symbolArb, holderArb, valueArb, async (symbol, hold, rest) => {
        const failure = await encode([hold(symbol), rest]).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(SerovalUnsupportedTypeError);
      }),
      FUZZ_PARAMETERS,
    );
  });
});

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array): number {
  for (let i = 0; i + needle.length <= haystack.length; i++) {
    let match = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        match = false;
        break;
      }
    }
    if (match) {
      return i;
    }
  }
  return -1;
}

describe('binary references', () => {
  it('refuses a key that the receiver has not registered', async () => {
    unhandled = [];
    let count = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[a-z0-9]{1,12}$/),
        valueArb,
        holderArb,
        async (name, rest, hold) => {
          // Every run registers its own key, so none is reused.
          const key = `rejection:${count++}:${name}`;
          const reference = createReference(key, { name });
          const bytes = await encode([hold(reference), rest]);
          // Change the last character, so the same-length key is unknown.
          const original = new TextEncoder().encode(key);
          const at = indexOfBytes(bytes, original);
          expect(at).toBeGreaterThanOrEqual(0);
          const changed = bytes.slice();
          changed[at + original.length - 1] ^= 1;
          const errors: unknown[] = [];
          await expect(
            settleWithin(
              decode([changed], {
                onError(error) {
                  errors.push(error);
                },
              }),
              'decode',
            ),
          ).rejects.toBeInstanceOf(SerovalError);
          expect(errors).toHaveLength(1);
          expect(errors[0]).toBeInstanceOf(SerovalError);
          // Let rejections that nothing handles reach `unhandledRejection`.
          await new Promise((resolve) => {
            setTimeout(resolve, 0);
          });
          expect(unhandled).toHaveLength(0);
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});

describe('binary array properties', () => {
  // A key the encoder never sends on an array: an index would fill a slot, and
  // `length` would resize the array. It replaces a key of the same length.
  const keyArb = fc.oneof(
    fc.constant('length'),
    fc.nat({ max: 999_999 }).map((index) => String(index).padStart(6, '1')),
  );

  it('refuses an array property that is an index or length', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(valueArb, { maxLength: 3 }),
        valueArb,
        keyArb,
        async (items, rest, key) => {
          // The array comes first, so its key is the first string with these bytes.
          const placeholder = 'qQ_kz_';
          const bytes = await encode([Object.assign(items, { [placeholder]: 1 }), rest]);
          const at = indexOfBytes(bytes, new TextEncoder().encode(placeholder));
          expect(at).toBeGreaterThanOrEqual(0);
          const changed = bytes.slice();
          changed.set(new TextEncoder().encode(key), at);
          await expect(
            settleWithin(decode([changed], { onError() {} }), 'decode'),
          ).rejects.toBeInstanceOf(SerovalError);
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});
