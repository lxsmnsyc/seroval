// oxlint-disable no-unsafe-type-assertion -- The decoded messages are read as the messages that were sent.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Message } from '../../src/frame';
import { SerovalTransportError, createFrameDecoder, encodeFrame } from '../../src/frame';
import { FUZZ_PARAMETERS, byteMutationsArb, concat, cutsArb, mutateBytes, split } from './support';

const keyArb = fc.oneof(fc.string({ maxLength: 12 }), fc.string({ unit: 'binary', maxLength: 12 }));

// A message whose data is JSON, or bytes, which a frame carries without JSON.
const messageArb: fc.Arbitrary<Message> = fc.oneof(
  fc.tuple(fc.constant(0 as const), keyArb, fc.jsonValue({ maxDepth: 3 })),
  fc.tuple(fc.constant(0 as const), keyArb, fc.uint8Array({ maxLength: 64 })),
  fc.tuple(fc.constant(1 as const), keyArb),
  fc.tuple(fc.constant(2 as const), keyArb),
);

function encode(messages: Message[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const message of messages) {
    parts.push(...encodeFrame(message));
  }
  return concat(parts);
}

/** Feeds the chunks to a decoder, then ends it, and returns the messages and the error. */
function decodeAll(
  chunks: Uint8Array[],
  maxFrameSize?: number,
): { messages: unknown[]; error: unknown } {
  const messages: unknown[] = [];
  const decoder = createFrameDecoder({
    onMessage(message) {
      messages.push(message);
    },
    maxFrameSize,
  });
  try {
    for (const chunk of chunks) {
      decoder.push(chunk);
    }
    decoder.end();
  } catch (error) {
    return { messages, error };
  }
  return { messages, error: undefined };
}

function sameMessage(actual: unknown, expected: Message): boolean {
  const message = actual as Message;
  if (
    message[0] !== expected[0] ||
    message[1] !== expected[1] ||
    message.length !== expected.length
  ) {
    return false;
  }
  if (expected[0] === 0 && expected[2] instanceof Uint8Array) {
    const data = message[2] as Uint8Array;
    return data instanceof Uint8Array && Buffer.from(data).equals(Buffer.from(expected[2]));
  }
  return JSON.stringify(message) === JSON.stringify(expected);
}

describe('frames', () => {
  it('decodes the messages that were encoded, whatever the chunks', () => {
    fc.assert(
      fc.property(
        fc.array(messageArb, { maxLength: 6 }),
        cutsArb,
        fc.boolean(),
        (messages, cuts, empties) => {
          const result = decodeAll(split(encode(messages), cuts, empties));
          expect(result.error).toBeUndefined();
          expect(result.messages).toHaveLength(messages.length);
          for (let i = 0; i < messages.length; i++) {
            expect(sameMessage(result.messages[i], messages[i])).toBe(true);
          }
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('decodes the same messages at every boundary', () => {
    fc.assert(
      fc.property(fc.array(messageArb, { maxLength: 3 }), (messages) => {
        const bytes = encode(messages);
        const whole = decodeAll([bytes]);
        for (let at = 0; at <= bytes.length; at++) {
          const result = decodeAll([bytes.slice(0, at), bytes.slice(at)]);
          expect(result.error).toBeUndefined();
          expect(JSON.stringify(result.messages)).toBe(JSON.stringify(whole.messages));
        }
        // One byte at a time.
        const singles: Uint8Array[] = [];
        for (let i = 0; i < bytes.length; i++) {
          singles.push(bytes.slice(i, i + 1));
        }
        const result = decodeAll(singles);
        expect(JSON.stringify(result.messages)).toBe(JSON.stringify(whole.messages));
      }),
      { ...FUZZ_PARAMETERS, numRuns: Math.max(20, Math.floor(FUZZ_PARAMETERS.numRuns! / 5)) },
    );
  });

  it('throws when the bytes end inside a frame, at every cut', () => {
    fc.assert(
      fc.property(messageArb, fc.double({ min: 0, max: 1, noNaN: true }), (message, at) => {
        const bytes = encode([message]);
        const cut = Math.min(bytes.length - 1, 1 + Math.floor(at * bytes.length));
        const result = decodeAll([bytes.slice(0, cut)]);
        expect(result.error).toBeInstanceOf(SerovalTransportError);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('refuses a frame larger than the limit before it buffers its data', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 64 }),
        fc.integer({ min: 1, max: 0xffffffff }),
        (limit, extra) => {
          const size = Math.min(0xffffffff, limit + extra);
          const header = new TextEncoder().encode(`;0x${size.toString(16).padStart(8, '0')};`);
          // Only the header arrives. A decoder that waited for the data would not throw.
          const result = decodeAll([header], limit);
          expect(result.error).toBeInstanceOf(SerovalTransportError);
          expect(result.messages).toEqual([]);
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});

describe('the size limit', () => {
  // The size of the data of a frame, from its header.
  function dataSize(message: Message): number {
    const [header, data] = encodeFrame(message);
    return header.length - 12 + data.length;
  }

  it('takes a frame of exactly the limit and refuses one byte more, as its header arrives', () => {
    fc.assert(
      fc.property(messageArb, cutsArb, (message, cuts) => {
        const size = dataSize(message);
        const bytes = encode([message]);
        expect(decodeAll(split(bytes, cuts), size).error).toBeUndefined();
        // The header alone is enough to refuse: `push` throws, not `end`.
        const decoder = createFrameDecoder({ onMessage() {}, maxFrameSize: size - 1 });
        expect(() => {
          decoder.push(bytes.subarray(0, 12));
        }).toThrow(SerovalTransportError);
      }),
      FUZZ_PARAMETERS,
    );
  });
});

describe('frames in many chunks', () => {
  // The decoder drops consumed chunks in bulk once a frame has more than a
  // thousand of them. The 200,000 chunk timing check stays in `test/frame.test.ts`.
  // It also joins small ones, by their sizes.
  it('decodes large frames sent in chunks of any sizes', () => {
    // Repeated until the bytes run out.
    const sizesArb = fc.oneof(
      fc.constant([1]),
      fc.array(
        fc.oneof(
          fc.integer({ min: 1, max: 8 }),
          fc.integer({ min: 1, max: 600 }),
          fc.integer({ min: 1020, max: 1030 }),
        ),
        { minLength: 1, maxLength: 12 },
      ),
    );
    const dataArb = fc.uint8Array({ minLength: 2500, maxLength: 4000 });
    fc.assert(
      fc.property(dataArb, dataArb, keyArb, sizesArb, (first, second, key, sizes) => {
        const sent: Message[] = [
          [0, key, first],
          [0, key, second],
        ];
        const bytes = encode(sent);
        const chunks: Uint8Array[] = [];
        for (let i = 0, at = 0; at < bytes.length; i++) {
          const size = sizes[i % sizes.length];
          chunks.push(bytes.slice(at, at + size));
          at += size;
        }
        // The messages are compared at the end, so a buffer that the decoder
        // wrote to after it handed out a view of it would show.
        const result = decodeAll(chunks);
        expect(result.error).toBeUndefined();
        expect(result.messages).toHaveLength(2);
        expect(sameMessage(result.messages[0], sent[0])).toBe(true);
        expect(sameMessage(result.messages[1], sent[1])).toBe(true);
      }),
      { ...FUZZ_PARAMETERS, numRuns: Math.max(10, Math.floor(FUZZ_PARAMETERS.numRuns! / 10)) },
    );
  });
});

describe('a malformed header', () => {
  it('is refused as soon as its bytes arrive, when its fixed bytes are wrong', () => {
    fc.assert(
      fc.property(
        messageArb,
        fc.constantFrom(0, 1, 2, 11),
        fc.integer({ min: 0, max: 255 }),
        (message, index, byte) => {
          const bytes = encode([message]).slice();
          fc.pre(bytes[index] !== byte);
          bytes[index] = byte;
          const decoder = createFrameDecoder({ onMessage() {} });
          expect(() => {
            decoder.push(bytes);
          }).toThrow(SerovalTransportError);
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});

describe('untrusted frames', () => {
  it('refuses a byte frame whose key is not UTF-8', () => {
    fc.assert(
      fc.property(
        // Bytes that never start a valid sequence, or that cut one short.
        fc.array(fc.constantFrom(0x80, 0xbf, 0xc0, 0xc1, 0xf5, 0xff, 0xe2, 0xc3), {
          minLength: 1,
          maxLength: 6,
        }),
        fc.uint8Array({ maxLength: 8 }),
        cutsArb,
        (keyBytes, data, cuts) => {
          const frame = concat([
            new Uint8Array([0, 0, 0, 0, keyBytes.length]),
            new Uint8Array(keyBytes),
            data,
          ]);
          const header = new TextEncoder().encode(
            `;0x${frame.length.toString(16).padStart(8, '0')};`,
          );
          const result = decodeAll(split(concat([header, frame]), cuts));
          // A lone lead byte followed by data may still be valid UTF-8 with the data. Only the end must hold.
          if (result.error === undefined) {
            expect(() =>
              new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(keyBytes)),
            ).not.toThrow();
          } else {
            expect(result.error).toBeInstanceOf(SerovalTransportError);
          }
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('fails with a transport error on random bytes', () => {
    fc.assert(
      fc.property(fc.array(fc.uint8Array({ maxLength: 48 }), { maxLength: 4 }), (chunks) => {
        const { error } = decodeAll(chunks);
        if (error !== undefined) {
          expect(error).toBeInstanceOf(SerovalTransportError);
        }
      }),
      FUZZ_PARAMETERS,
    );
  });

  // Random bytes almost never form a header, so build frames that have one.
  it('fails with a transport error on a valid header over any data', () => {
    fc.assert(
      fc.property(
        // Some data starts with the tag of a byte frame, and may be too short for its prefix.
        fc.oneof(
          fc.uint8Array({ maxLength: 48 }),
          fc.uint8Array({ maxLength: 8 }).map((bytes) => concat([new Uint8Array([0]), bytes])),
        ),
        fc.integer({ min: -3, max: 3 }),
        cutsArb,
        (data, offset, cuts) => {
          const size = Math.max(0, data.length + offset);
          const header = new TextEncoder().encode(`;0x${size.toString(16).padStart(8, '0')};`);
          const { error } = decodeAll(split(concat([header, data]), cuts));
          if (error !== undefined) {
            expect(error).toBeInstanceOf(SerovalTransportError);
          }
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('fails with a transport error on mutated frames, in any chunks', () => {
    fc.assert(
      fc.property(
        fc.array(messageArb, { minLength: 1, maxLength: 4 }),
        byteMutationsArb,
        cutsArb,
        (messages, mutations, cuts) => {
          const bytes = mutateBytes(encode(messages), mutations);
          const { error } = decodeAll(split(bytes, cuts));
          if (error !== undefined) {
            expect(error).toBeInstanceOf(SerovalTransportError);
          }
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('refuses a byte frame whose key size or key is broken', () => {
    fc.assert(
      fc.property(
        keyArb,
        fc.uint8Array({ maxLength: 16 }),
        fc.oneof(
          fc.integer({ min: 0, max: 0xffffffff }),
          // Sizes at the edge of the data: the key may not run one byte past it.
          fc.integer({ min: -2, max: 2 }).map((delta) => ({ delta })),
        ),
        (key, data, size) => {
          const [head, body] = encodeFrame([0, key, data]);
          const frame = concat([head, body]);
          const keyBytes = new TextEncoder().encode(key).length;
          const keySize =
            typeof size === 'number' ? size : Math.max(0, keyBytes + data.length + size.delta);
          // Overwrite the key size, which sits right after the tag.
          new DataView(frame.buffer).setUint32(13, keySize);
          const { error, messages } = decodeAll([frame]);
          if (keySize === keyBytes) {
            expect(error).toBeUndefined();
          } else if (keySize > keyBytes + data.length) {
            expect(error).toBeInstanceOf(SerovalTransportError);
            expect(messages).toEqual([]);
          } else if (error !== undefined) {
            expect(error).toBeInstanceOf(SerovalTransportError);
          }
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});
