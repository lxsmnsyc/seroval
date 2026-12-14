import fc from 'fast-check';
import { SerovalError, createReference } from 'seroval';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FUZZ_PARAMETERS, isAdoptedValue } from '../../../seroval/test/properties/arbitraries';
import type { AsyncRoot } from '../../../seroval/test/properties/async-values';
import {
  asyncRootArb,
  buildAsyncValue,
  findAsyncDifference,
  findDifference,
  valueArb,
} from './generators';
import { SHAREABLE, carrierArb, connect, formatArb } from './pipelines';
import type { Message } from '../../src/message';
import { createBinaryReader, createBinaryWriter } from '../../src/binary';
import { createJSONReader, createJSONWriter } from '../../src';
import { SerovalTransportError } from '../../src/message';
import { toResponse } from '../../src/web';
import { settleWithin } from './support';

// The messages of the JS format declare `$R` on `self`, which Node does not define.
beforeAll(() => {
  (globalThis as { self?: unknown }).self = globalThis;
});
afterAll(() => {
  delete (globalThis as { self?: unknown }).self;
});

// A thenable cannot be the root: the reader refuses it, as a promise would adopt it.
const rootArb = fc.oneof(
  valueArb.filter((value) => !isAdoptedValue(value)),
  valueArb.map((value) => ({ value })),
);

const optionsArb = fc.record({
  cuts: fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { maxLength: 6 }),
  sharedRefs: fc.boolean(),
  highWaterMark: fc.constantFrom(1, 16, 1024, undefined),
});

async function expectSameAsync(actual: unknown, root: AsyncRoot): Promise<void> {
  const difference = await settleWithin(findAsyncDifference(actual, root), 'the decoded value');
  if (difference) {
    throw new Error(`the decoded value differs at ${difference}`);
  }
}

describe('round trip over every format and carrier', () => {
  it('sends any value, and settles', async () => {
    await fc.assert(
      fc.asyncProperty(
        formatArb,
        carrierArb,
        rootArb,
        optionsArb,
        async (format, carrier, root, options) => {
          const connection = connect(format, carrier, root, {
            ...options,
            sharedRefs: SHAREABLE.includes(format) && options.sharedRefs,
          });
          const decoded = await settleWithin(connection.reader.value, 'the value');
          const difference = findDifference(decoded, root);
          if (difference) {
            throw new Error(`the decoded value differs at ${difference}`);
          }
          await settleWithin(connection.reader.settled, 'the stream');
          await settleWithin(connection.done, 'the carrier');
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('sends promises, streams and async iterables', async () => {
    await fc.assert(
      fc.asyncProperty(
        formatArb,
        carrierArb,
        asyncRootArb,
        optionsArb,
        async (format, carrier, root, options) => {
          const connection = connect(format, carrier, buildAsyncValue(root), {
            ...options,
            sharedRefs: SHAREABLE.includes(format) && options.sharedRefs,
          });
          const decoded = await settleWithin(connection.reader.value, 'the value');
          await expectSameAsync(decoded, root);
          await settleWithin(connection.reader.settled, 'the stream');
          await settleWithin(connection.done, 'the carrier');
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});

describe('shared references', () => {
  it('are shared across values only with sharedRefs', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('json', 'binary'),
        fc.boolean(),
        valueArb.filter((value) => !isAdoptedValue(value)),
        async (format, sharedRefs, inner) => {
          const reader =
            format === 'json'
              ? createJSONReader({ sharedRefs })
              : createBinaryReader({ sharedRefs });
          const options = {
            sharedRefs,
            send: (message: Message) => {
              reader.push(structuredClone(message));
            },
          };
          const writer =
            format === 'json' ? createJSONWriter(options) : createBinaryWriter(options);
          const shared = { inner };
          writer.write('a', { shared });
          writer.write('b', { shared });
          const a = await settleWithin(reader.get<{ shared: unknown }>('a'), 'the first value');
          const b = await settleWithin(reader.get<{ shared: unknown }>('b'), 'the second value');
          for (const decoded of [a, b]) {
            const difference = findDifference(decoded, { shared });
            if (difference) {
              throw new Error(`the decoded value differs at ${difference}`);
            }
          }
          if ((a.shared === b.shared) !== sharedRefs) {
            throw new Error(
              sharedRefs ? 'the reference was copied' : 'the reference crossed values',
            );
          }
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  // A value that fails before its first message adds references the reader
  // never saw. A later value must send its own copy of each.
  it('survive a value that failed before it sent anything', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('json', 'binary'),
        valueArb.filter((value) => !isAdoptedValue(value)),
        fc.boolean(),
        async (format, inner, late) => {
          const reader =
            format === 'json'
              ? createJSONReader({ sharedRefs: true })
              : createBinaryReader({ sharedRefs: true });
          const errors: unknown[] = [];
          const options = {
            sharedRefs: true,
            send: (message: Message) => {
              reader.push(structuredClone(message));
            },
            onError: (error: unknown) => {
              errors.push(error);
            },
          };
          const writer =
            format === 'json' ? createJSONWriter(options) : createBinaryWriter(options);
          const shared = { inner };
          // A function that is not a reference cannot be serialized.
          // The value fails after it sent its first message, or before.
          writer.write(
            'bad',
            late
              ? { later: Promise.resolve({ shared, fails: () => 1 }) }
              : { shared, fails: () => 1 },
          );
          writer.write('good', { shared, again: shared });
          const decoded = await settleWithin(reader.get<unknown>('good'), 'the value');
          const difference = findDifference(decoded, { shared, again: shared });
          if (difference) {
            throw new Error(`the decoded value differs at ${difference}`);
          }
          if (errors.length !== 1) {
            throw new Error('the writer must report the value it could not serialize once');
          }
          writer.flush();
          await settleWithin(reader.settled('good'), 'the stream');
          await settleWithin(
            reader.settled('bad').catch(() => {}),
            'the failed value',
          );
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});

describe('responses', () => {
  it('keep the init of the response, and default the content type', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(200, 201, 202, 203, 206, 400, 404, 500),
        fc.string({ maxLength: 8 }).filter((text) => /^[\x20-\x7e]*$/.test(text)),
        fc.option(fc.constantFrom('text/plain', 'application/x-seroval'), { nil: undefined }),
        (status, statusText, contentType) => {
          const headers = contentType ? { 'content-type': contentType } : undefined;
          const response = toResponse((sink) => createJSONWriter(sink), {
            status,
            statusText,
            headers,
          });
          expect(response.status).toBe(status);
          expect(response.statusText).toBe(statusText);
          expect(response.headers.get('content-type')).toBe(
            contentType ?? 'application/octet-stream',
          );
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});

let thenables = 0;

// seroval refuses a thenable as it decodes, and the reader refuses one that
// gets past it.
function isThenableRefusal(error: unknown): boolean {
  return error instanceof SerovalTransportError || error instanceof SerovalError;
}

describe('thenable values', () => {
  it('still read a promise as the value', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('json', 'binary'),
        carrierArb,
        fc.boolean(),
        valueArb.filter((value) => !isAdoptedValue(value)),
        async (format, carrier, sharedRefs, value) => {
          const connection = connect(format, carrier, Promise.resolve(value), { sharedRefs });
          const decoded = await settleWithin(connection.reader.value, 'the value');
          // The value is a promise, so awaiting it gives what the promise holds.
          const difference = findDifference(decoded, value);
          if (difference) {
            throw new Error(`the decoded value differs at ${difference}`);
          }
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('are refused by every reader, and their then is never called', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('json', 'binary'),
        carrierArb,
        fc.boolean(),
        async (format, carrier, sharedRefs) => {
          let called = 0;
          const thenable = createReference(`properties-then-${thenables++}`, {
            // oxlint-disable-next-line unicorn/no-thenable -- A hostile value that the reader must not call.
            then() {
              called++;
            },
          });
          let value: Promise<unknown> | undefined;
          try {
            value = connect(format, carrier, thenable, { sharedRefs }).reader.value;
          } catch (error) {
            // A carrier that hands over each message at once throws it to the writer.
            expect(error).toSatisfy(isThenableRefusal);
          }
          if (value) {
            await expect(settleWithin(value, 'the value')).rejects.toSatisfy(isThenableRefusal);
          }
          expect(called).toBe(0);
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});
