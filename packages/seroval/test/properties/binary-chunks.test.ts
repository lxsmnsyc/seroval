import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  type DeserializerContext,
  abortDeserialize,
  createDeserializerContext,
  pumpDeserialize,
  pushDeserializeChunk,
} from '../../src/binary/deserializer';
import { FUZZ_PARAMETERS } from './arbitraries';
import { decode, encode } from './binary';

// A transport picks the chunk sizes, so the reader may hold a number of
// chunks that grows with the bytes received, not with the number of chunks.
const FREE_CHUNKS = 64;
const BYTES_PER_CHUNK = 1024;

function createContext(): DeserializerContext {
  const ctx = createDeserializerContext({
    // The tests push the chunks, so nothing is read.
    read: async () => await Promise.resolve<Uint8Array | undefined>(undefined),
    onError() {},
  });
  ctx.root.resolver.p.catch(() => {});
  return ctx;
}

/** Cuts the bytes into chunks, taking the sizes in turn. */
function cutInTurn(bytes: Uint8Array, sizes: number[]): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  let start = 0;
  while (start < bytes.length) {
    const size = sizes[chunks.length % sizes.length];
    chunks.push(bytes.slice(start, start + size));
    start += size;
  }
  return chunks;
}

// Mostly tiny chunks, with a few large ones between them.
const sizesArb = fc.array(
  fc.oneof(
    { weight: 9, arbitrary: fc.integer({ min: 1, max: 4 }) },
    { weight: 1, arbitrary: fc.integer({ min: 1, max: 3000 }) },
  ),
  { minLength: 10, maxLength: 60, size: 'max' },
);

const CONTENTS: Record<string, unknown> = {
  string: 'seroval '.repeat(2500),
  'non-ASCII string': 'é✓'.repeat(4000),
  bigint: -(2n ** 100_000n) - 12345n,
  ArrayBuffer: Uint8Array.from({ length: 20_000 }, (_, i) => (i * 7) % 251).buffer,
};

describe('binary chunks', () => {
  for (const [name, value] of Object.entries(CONTENTS)) {
    it(`holds few chunks while it waits for a node: ${name}`, async () => {
      const bytes = await encode(value);
      fc.assert(
        fc.property(sizesArb, (sizes) => {
          const ctx = createContext();
          let received = 0;
          let most = 0;
          for (const chunk of cutInTurn(bytes, sizes)) {
            received += chunk.length;
            pushDeserializeChunk(ctx, chunk);
            pumpDeserialize(ctx);
            most = Math.max(most, ctx.chunks.length - received / BYTES_PER_CHUNK);
            expect(ctx.staged.length).toBeLessThanOrEqual(received * 2);
          }
          expect(most).toBeLessThanOrEqual(FREE_CHUNKS);
        }),
        FUZZ_PARAMETERS,
      );
    });

    it(`decodes the same value from chunks of any size: ${name}`, async () => {
      const bytes = await encode(value);
      await fc.assert(
        fc.asyncProperty(sizesArb, async (sizes) => {
          const errors: unknown[] = [];
          const result = await decode(cutInTurn(bytes, sizes), {
            onError(error) {
              errors.push(error);
            },
          });
          expect(errors).toEqual([]);
          expect(result.value).toEqual(value);
        }),
        FUZZ_PARAMETERS,
      );
    });
  }

  it('drops the chunks of an aborted payload', async () => {
    const bytes = await encode('x'.repeat(5000));
    const ctx = createContext();
    for (const chunk of cutInTurn(bytes.subarray(0, 4000), [1])) {
      pushDeserializeChunk(ctx, chunk);
      pumpDeserialize(ctx);
    }
    abortDeserialize(ctx, new Error('stop'));
    expect(ctx.chunks).toHaveLength(0);
    expect(ctx.staged).toHaveLength(0);
  });
});
