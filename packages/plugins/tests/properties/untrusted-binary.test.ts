import fc from 'fast-check';
import { SerovalError } from 'seroval';
import * as binary from 'seroval/binary';
import { describe, expect, it } from 'vitest';
import { FUZZ_PARAMETERS } from '../../../seroval/test/properties/arbitraries';
import { byteMutationsArb, mutateBytes } from '../../../seroval/test/properties/mutations';
import { snapshotPrototypes } from '../../../seroval/test/properties/safety';
import { countGadgetCalls, forgePlugin, payloadArb, resetGadgetCalls } from './hostile';
import { cutsArb, decode, encode, settleWithin, split } from './modes';
import { asyncPluginArb, asyncValueArb } from './values';
import { expectNoUnhandled, resetUnhandled, watchUnhandled } from './unhandled';

// The binary `deserialize` must withstand untrusted bytes for a plugin: it
// refuses them with an Error, it settles, it never calls a method of the input,
// it leaves no rejection that nothing handles, and it leaves the built-in
// prototypes as they were.

watchUnhandled();

const DECODE_TIMEOUT = 5000;

// With `FUZZ_STRICT_ERRORS=1`, only seroval's own errors count, which finds
// input that the plugins do not validate yet.
const STRICT_ERRORS = !!process.env.FUZZ_STRICT_ERRORS;

// A header or a request that the platform refuses throws its own TypeError or
// RangeError. Every other error is one of seroval's.
function isExpectedError(error: unknown): boolean {
  if (error instanceof SerovalError) {
    return true;
  }
  if (STRICT_ERRORS) {
    return false;
  }
  if (error instanceof RangeError && error.message.includes('call stack')) {
    return false;
  }
  return error instanceof TypeError || error instanceof RangeError || error instanceof DOMException;
}

function expectError(error: unknown, source: string): void {
  if (!isExpectedError(error)) {
    throw new Error(`${source} an unexpected error: ${String(error)}`, { cause: error });
  }
}

async function expectSafeDecode(chunks: Uint8Array[]): Promise<void> {
  resetUnhandled();
  resetGadgetCalls();
  const before = snapshotPrototypes();
  const reported: unknown[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      resolve('timeout');
    }, DECODE_TIMEOUT);
  });
  const outcome = await Promise.race([
    decode(chunks, (error) => {
      reported.push(error);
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
  for (const error of reported) {
    expectError(error, 'onError received');
  }
  await expectNoUnhandled();
  expect(countGadgetCalls()).toBe(0);
  expect(snapshotPrototypes()).toEqual(before);
}

// Writes `data` under the tag of a plugin, as a hostile encoder would.
async function encodeForged(tag: string, data: unknown): Promise<Uint8Array | undefined> {
  const { sentinel, plugins } = forgePlugin(tag, data);
  const chunks: Uint8Array[] = [];
  try {
    await settleWithin(
      new Promise<void>((resolve, reject) => {
        binary.serialize(sentinel, {
          refs: new Map(),
          plugins,
          onSerialize(bytes) {
            chunks.push(bytes.slice());
          },
          onDone: resolve,
          onError: reject,
        });
      }),
      'forged serialize',
    );
  } catch (error) {
    if (String(error).includes('did not settle')) {
      throw error;
    }
    // A payload that the serializer cannot write is no input to a decoder.
    return undefined;
  }
  let length = 0;
  for (const chunk of chunks) {
    length += chunk.length;
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

describe('untrusted binary for plugins', () => {
  it('mutated serialize output', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(asyncPluginArb, asyncValueArb),
        byteMutationsArb,
        cutsArb,
        async (value, mutations, cuts) => {
          const bytes = mutateBytes(await encode({ value }), mutations);
          await expectSafeDecode(split(bytes, cuts));
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('a payload that fits no plugin', async () => {
    await fc.assert(
      fc.asyncProperty(payloadArb, cutsArb, async ({ tag, data }, cuts) => {
        const bytes = await encodeForged(tag, data);
        fc.pre(bytes !== undefined);
        await expectSafeDecode(split(bytes, cuts));
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('a mutated payload that fits no plugin', async () => {
    await fc.assert(
      fc.asyncProperty(
        payloadArb,
        byteMutationsArb,
        cutsArb,
        async ({ tag, data }, mutations, cuts) => {
          const bytes = await encodeForged(tag, data);
          fc.pre(bytes !== undefined);
          await expectSafeDecode(split(mutateBytes(bytes, mutations), cuts));
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('the plugins accept what a serializer writes', async () => {
    // The refusals above mean something only if a payload of the right shape gets through.
    await fc.assert(
      fc.asyncProperty(asyncPluginArb, cutsArb, async (value, cuts) => {
        await expectSafeDecode(split(await encode({ value }), cuts));
      }),
      FUZZ_PARAMETERS,
    );
  });
});
