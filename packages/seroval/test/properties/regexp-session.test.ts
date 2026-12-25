import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { type SerovalNode, createCrossDeserializer, fromCrossJSON, toCrossJSON } from '../../src';
import * as binary from '../../src/binary';
import { FUZZ_PARAMETERS } from './arbitraries';
import { encode } from './binary';

// The engine builds each Unicode property escape of a RegExp eagerly, so the
// records of one session together may only hold `maxSessionRegExpEscapes`.
const LIMIT = 100;

/** The escapes one record holds. An emoji sequence property counts as 16. */
interface RecordShape {
  letters: number;
  emoji: number;
}

// At most 32 per record, which is the limit of a single call.
const recordArb = fc.record({
  letters: fc.integer({ min: 0, max: 16 }),
  emoji: fc.constantFrom(0, 0, 1),
});

const recordsArb = fc.array(recordArb, { minLength: 1, maxLength: 24, size: 'max' });

function countEscapes(shape: RecordShape): number {
  return shape.letters + shape.emoji * 16;
}

function createPattern(index: number, shape: RecordShape): RegExp {
  const source =
    `r${index}` + '\\p{L}'.repeat(shape.letters) + '\\p{RGI_Emoji}'.repeat(shape.emoji);
  return new RegExp(source, 'v');
}

/** Decodes one record, and returns the RegExp or throws. */
type DecodeRecord = (pattern: RegExp) => Promise<unknown>;

function createJSONNodes(): (pattern: RegExp) => SerovalNode {
  const refs = new Map<unknown, number>();
  return (pattern) => toCrossJSON(pattern, { refs });
}

const SESSIONS: Record<string, () => DecodeRecord> = {
  createCrossDeserializer() {
    const toNode = createJSONNodes();
    const session = createCrossDeserializer({ maxSessionRegExpEscapes: LIMIT });
    return async (pattern) => await Promise.resolve(session.deserialize(toNode(pattern)));
  },
  'fromCrossJSON with shared refs'() {
    const toNode = createJSONNodes();
    const refs = new Map<number, unknown>();
    return async (pattern) =>
      await Promise.resolve(
        fromCrossJSON(toNode(pattern), { refs, maxSessionRegExpEscapes: LIMIT }),
      );
  },
  'binary createDeserializer'() {
    const encoderRefs = new Map<unknown, number>();
    const session = binary.createDeserializer({ maxSessionRegExpEscapes: LIMIT });
    return async (pattern) => {
      const payload = session.open<RegExp>();
      payload.push(await encode(pattern, { refs: encoderRefs }));
      payload.end();
      return (await payload.result).value;
    };
  },
  'binary deserialize with shared refs'() {
    const encoderRefs = new Map<unknown, number>();
    const refs = binary.createReferenceMap();
    return async (pattern) => {
      let bytes: Uint8Array | undefined = await encode(pattern, { refs: encoderRefs });
      const result = await binary.deserialize<RegExp>({
        refs,
        maxSessionRegExpEscapes: LIMIT,
        onError() {},
        async read() {
          const chunk = bytes;
          bytes = undefined;
          return await Promise.resolve(chunk);
        },
      });
      return result.value;
    };
  },
};

describe('RegExp property escapes of a session', () => {
  for (const [name, createSession] of Object.entries(SESSIONS)) {
    it(`accepts records up to the limit and rejects the next: ${name}`, async () => {
      await fc.assert(
        fc.asyncProperty(recordsArb, async (shapes) => {
          const decodeRecord = createSession();
          let used = 0;
          for (let i = 0; i < shapes.length; i++) {
            const pattern = createPattern(i, shapes[i]);
            used += countEscapes(shapes[i]);
            if (used > LIMIT) {
              await expect(decodeRecord(pattern)).rejects.toThrow();
              return;
            }
            const decoded = await decodeRecord(pattern);
            expect(decoded).toBeInstanceOf(RegExp);
            expect(String(decoded)).toBe(String(pattern));
          }
        }),
        FUZZ_PARAMETERS,
      );
    });

    it(`rejects records past the limit: ${name}`, async () => {
      const decodeRecord = createSession();
      const shape = { letters: 25, emoji: 0 };
      for (let i = 0; i < 4; i++) {
        await decodeRecord(createPattern(i, shape));
      }
      await expect(decodeRecord(createPattern(4, { letters: 1, emoji: 0 }))).rejects.toThrow();
      // A RegExp without property escapes costs nothing.
      if (name.includes('Cross')) {
        await expect(decodeRecord(/plain/)).resolves.toBeInstanceOf(RegExp);
      }
    });
  }
});
