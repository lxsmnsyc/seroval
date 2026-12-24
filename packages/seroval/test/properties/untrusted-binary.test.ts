import fc from 'fast-check';
import { ID_RANGE_FLOOR } from '../../src/core/id-range';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SerovalAbortedError,
  SerovalConflictedNodeIdError,
  SerovalDepthLimitError,
  SerovalError,
  SerovalMalformedBinarySourceError,
  SerovalMalformedBinaryTypeError,
  SerovalMalformedNodeError,
  SerovalMissingBinaryRefError,
  SerovalMissingInstanceError,
  SerovalMissingPluginError,
  SerovalUnexpectedBinaryTypeError,
  SerovalUnknownBinaryTypeError,
  SerovalUnknownTypedArrayError,
  SerovalUnsupportedNodeError,
  SerovalUnsupportedTypeError,
} from '../../src';
import { FUZZ_PARAMETERS, isAdoptedValue } from './arbitraries';
import { decode, encode } from './binary';
import { cutsArb, split } from './helpers';
import { byteMutationsArb, join, mutateBytes } from './mutations';
import { isExpectedError, snapshotPrototypes } from './safety';
import { valueArb } from './source';

// The binary `deserialize` must withstand untrusted bytes. See `safety.ts` for
// what that means. It must also settle, and leave no unhandled rejection.
const EXPECTED_ERRORS = [
  SerovalError,
  SerovalAbortedError,
  SerovalConflictedNodeIdError,
  SerovalDepthLimitError,
  SerovalMalformedBinarySourceError,
  SerovalMalformedBinaryTypeError,
  SerovalMalformedNodeError,
  SerovalMissingBinaryRefError,
  SerovalMissingInstanceError,
  SerovalMissingPluginError,
  SerovalUnexpectedBinaryTypeError,
  SerovalUnknownBinaryTypeError,
  SerovalUnknownTypedArrayError,
  SerovalUnsupportedNodeError,
  SerovalUnsupportedTypeError,
];

const DECODE_TIMEOUT = 5000;

const promisedValueArb = valueArb.filter((value) => !isAdoptedValue(value));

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

function expectError(error: unknown, source: string): void {
  if (!isExpectedError(error, EXPECTED_ERRORS)) {
    throw new Error(`${source} an unexpected error: ${String(error)}`, { cause: error });
  }
}

async function expectSafeDecode(chunks: Uint8Array[]): Promise<void> {
  unhandled = [];
  const before = snapshotPrototypes();
  const reported: unknown[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      resolve('timeout');
    }, DECODE_TIMEOUT);
  });
  const outcome = await Promise.race([
    decode(chunks, {
      onError(error) {
        reported.push(error);
      },
    }).then(
      () => 'resolved' as const,
      (error: unknown) => {
        expectError(error, 'decoding rejected with');
        return 'rejected' as const;
      },
    ),
    timeout,
  ]);
  clearTimeout(timer);
  if (outcome === 'timeout') {
    throw new Error('decoding did not settle');
  }
  // Let rejections that nothing handles reach `unhandledRejection`.
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  for (const error of reported) {
    expectError(error, 'onError received');
  }
  if (unhandled.length > 0) {
    throw new Error(`decoding left an unhandled rejection: ${String(unhandled[0])}`, {
      cause: unhandled[0],
    });
  }
  expect(snapshotPrototypes()).toEqual(before);
}

describe('untrusted binary', () => {
  it('mutated serialize output', async () => {
    await fc.assert(
      fc.asyncProperty(valueArb, byteMutationsArb, cutsArb, async (value, mutations, cuts) => {
        const bytes = mutateBytes(await encode(value), mutations);
        await expectSafeDecode(split(bytes, cuts));
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('mutated serialize output with a promise', async () => {
    await fc.assert(
      // `resolve` adopts a thenable, so a promise never holds one.
      fc.asyncProperty(
        promisedValueArb,
        byteMutationsArb,
        cutsArb,
        async (value, mutations, cuts) => {
          const bytes = mutateBytes(await encode({ value: Promise.resolve(value) }), mutations);
          await expectSafeDecode(split(bytes, cuts));
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('arbitrary bytes after a valid preamble', async () => {
    // The preamble (type and endianness) comes first, so arbitrary bytes
    // behind a valid one reach the node decoder.
    const preamble = (await encode(undefined)).subarray(0, 2);
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ maxLength: 256 }), cutsArb, async (body, cuts) => {
        await expectSafeDecode(split(join(preamble, body), cuts));
      }),
      FUZZ_PARAMETERS,
    );
  });
});

/** A payload of one `Date` under the given id, then the root that names it. */
function buildDatePayload(id: number): Uint8Array {
  const bytes = new Uint8Array(2 + 13 + 5);
  const view = new DataView(bytes.buffer);
  // Preamble: little endian.
  bytes[0] = 0;
  bytes[1] = 1;
  // Date
  bytes[2] = 20;
  view.setUint32(3, id, true);
  view.setFloat64(7, 0, true);
  // Root
  bytes[15] = 1;
  view.setUint32(16, id, true);
  return bytes;
}

// Every id from this one on is too far for a payload that declares no other id.
const FIRST_FAR_ID = ID_RANGE_FLOOR;

describe('untrusted binary ids', () => {
  it('reads an id close to the ids declared before it', async () => {
    await fc.assert(
      fc.asyncProperty(fc.nat({ max: FIRST_FAR_ID - 1 }), async (id) => {
        const { value } = await decode<Date>([buildDatePayload(id)], { onError() {} });
        expect(value).toEqual(new Date(0));
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('refuses an id far past the ids declared before it', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: FIRST_FAR_ID, max: 2 ** 32 - 1 }), async (id) => {
        await expect(decode([buildDatePayload(id)], { onError() {} })).rejects.toThrow(
          SerovalError,
        );
      }),
      FUZZ_PARAMETERS,
    );
  });
});

/** One node, as its type byte and the fields that follow it. */
function writeNode(type: number, ...fields: (number | Uint8Array)[]): Uint8Array {
  let bytes: Uint8Array = Uint8Array.of(type);
  for (const field of fields) {
    if (typeof field === 'number') {
      const id = new Uint8Array(4);
      new DataView(id.buffer).setUint32(0, field, true);
      bytes = join(bytes, id);
    } else {
      bytes = join(bytes, field);
    }
  }
  return bytes;
}

const NO_INDEX = 2 ** 32 - 1;

// Each node that carries the id of a value, after the nodes it needs. The
// value's id is the argument, and the ids 1 to 4 are free for the others.
const VALUE_CARRIERS: Record<string, (id: number) => Uint8Array[]> = {
  ObjectAssign: (id) => [
    writeNode(18, 1),
    writeNode(4, 2, 1, Uint8Array.of(107)),
    writeNode(7, 1, 2, id),
    writeNode(38, 1, 1),
  ],
  ArrayAssign: (id) => [writeNode(10, 1, 1), writeNode(8, 1, 0, id), writeNode(38, 1, 1)],
  SequencePush: (id) => [
    writeNode(15, 1, NO_INDEX, NO_INDEX),
    writeNode(16, 1, id),
    writeNode(38, 1, 1),
  ],
  MapSetKey: (id) => [
    writeNode(27, 1),
    writeNode(2, 2, Uint8Array.of(1)),
    writeNode(28, 1, id, 2),
    writeNode(38, 1, 1),
  ],
  MapSetValue: (id) => [
    writeNode(27, 1),
    writeNode(2, 2, Uint8Array.of(1)),
    writeNode(28, 1, 2, id),
    writeNode(38, 1, 1),
  ],
  SetAdd: (id) => [writeNode(29, 1), writeNode(30, 1, id), writeNode(38, 1, 1)],
  Boxed: (id) => [writeNode(22, 1, id)],
  Plugin: (id) => [writeNode(4, 2, 1, Uint8Array.of(107)), writeNode(17, 1, 2, id)],
  StreamNext: (id) => [writeNode(11, 1, Uint8Array.of(0)), writeNode(12, 1, id)],
  StreamThrow: (id) => [writeNode(11, 1, Uint8Array.of(0)), writeNode(13, 1, id)],
  StreamReturn: (id) => [writeNode(11, 1, Uint8Array.of(0)), writeNode(14, 1, id)],
  PromiseSuccess: (id) => [writeNode(31, 1), writeNode(32, 1, id)],
  PromiseFailure: (id) => [writeNode(31, 1), writeNode(33, 1, id)],
};

describe('untrusted binary references', () => {
  for (const carrier of Object.keys(VALUE_CARRIERS)) {
    it(`refuses a ${carrier} id far past the ids declared before it`, async () => {
      await fc.assert(
        fc.asyncProperty(
          // At most 2 ids are declared before the reference.
          fc.integer({ min: FIRST_FAR_ID + 8, max: 2 ** 32 - 1 }),
          async (id) => {
            const bytes = join(
              Uint8Array.of(0, 1),
              ...VALUE_CARRIERS[carrier](id),
              writeNode(1, 1),
            );
            // The whole payload is refused, not only the one value.
            await expect(decode([bytes], { onError() {} })).rejects.toThrow(
              SerovalMalformedBinaryTypeError,
            );
          },
        ),
        FUZZ_PARAMETERS,
      );
    });
  }
});
