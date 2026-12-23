import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  crossSerializeAsync,
  crossSerializeStream,
  deserialize,
  fromCrossJSON,
  fromJSON,
  serializeAsync,
  toCrossJSONAsync,
  toCrossJSONStream,
  toJSONAsync,
} from '../../src';
import { streamCross as readStream } from '../utils/cross';
import { FUZZ_PARAMETERS } from './arbitraries';
import type { AsyncRoot } from './async-values';
import { decode, encode } from './binary';
import { cutsArb, settleWithin, split } from './helpers';
import { asyncRootArb, buildAsyncValue, findAsyncDifference } from './source';

// Promises, streams and async iterables, settled before or while each mode
// serializes them, must decode to values that settle the same way.

async function expectSameAsync(actual: unknown, root: AsyncRoot): Promise<void> {
  const difference = await settleWithin(findAsyncDifference(actual, root), 'the decoded value');
  if (difference) {
    throw new Error(`the decoded value differs at ${difference}`);
  }
}

function sendJSON<T>(value: T): T {
  // oxlint-disable-next-line no-unsafe-type-assertion -- The text came from a T.
  return JSON.parse(JSON.stringify(value)) as T;
}

function evaluateCross(source: string, refs: unknown[]): unknown {
  // oxlint-disable-next-line no-new-func, no-implied-eval, no-unsafe-call -- The test runs the output it just produced.
  return new Function('$R', `return ${source}`)(refs) as unknown;
}

function ignoreRejection(): void {}

function rethrow(error: unknown): never {
  throw error;
}

// Runs each streamed chunk as it arrives, the way a page runs streamed
// scripts, and hands over the root as soon as the first chunk is in.
async function streamCross(value: unknown): Promise<unknown> {
  const refs: unknown[] = [];
  return await new Promise((resolve, reject) => {
    let first = true;
    crossSerializeStream(value, {
      onSerialize(data) {
        const result = evaluateCross(data, refs);
        // The checker reads each promise only after the last chunk. A page
        // would attach its handlers when the value arrives, so mark the
        // promises this chunk made as handled now.
        for (const ref of refs) {
          if (ref instanceof Promise) {
            ref.catch(ignoreRejection);
          }
        }
        if (first) {
          first = false;
          resolve(result);
        }
      },
      onError: reject,
    });
  });
}

async function streamCrossJSON(value: unknown): Promise<unknown> {
  const refs = new Map<number, unknown>();
  return await new Promise((resolve, reject) => {
    toCrossJSONStream(value, {
      onParse(node, initial) {
        const result = fromCrossJSON(sendJSON(node), { refs });
        if (initial) {
          resolve(result);
        }
      },
      onError: reject,
    });
  });
}

const MODES: [string, (value: unknown) => Promise<unknown>][] = [
  ['serializeAsync', async (value) => deserialize(await serializeAsync(value))],
  ['toJSONAsync and fromJSON', async (value) => fromJSON(sendJSON(await toJSONAsync(value)))],
  ['crossSerializeAsync', async (value) => evaluateCross(await crossSerializeAsync(value), [])],
  [
    'toCrossJSONAsync and fromCrossJSON',
    async (value) => fromCrossJSON(sendJSON(await toCrossJSONAsync(value)), { refs: new Map() }),
  ],
  ['crossSerializeStream', streamCross],
  ['toCrossJSONStream and fromCrossJSON', streamCrossJSON],
];

describe('async round trip', () => {
  for (const [name, roundTrip] of MODES) {
    it(name, async () => {
      await fc.assert(
        fc.asyncProperty(asyncRootArb, async (root) => {
          const decoded = await settleWithin(roundTrip(buildAsyncValue(root)), name);
          await expectSameAsync(decoded, root);
        }),
        FUZZ_PARAMETERS,
      );
    });
  }

  it('lets a later chunk refer to a mapped array, a row and a nested object', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 64, max: 120 }),
        fc.nat(),
        fc.boolean(),
        async (length, pick, scoped) => {
          const rows = Array.from({ length }, (_, id) => ({ id, child: { id } }));
          const index = pick % length;
          const row = rows[index];
          const source = { rows, later: Promise.resolve({ rows, row, child: row.child }) };
          const copy = await readStream<typeof source>(source, {
            scopeId: scoped ? 'app' : undefined,
          });
          const later = await copy.later;
          expect(later.rows).toBe(copy.rows);
          expect(later.row).toBe(copy.rows[index]);
          expect(later.child).toBe(copy.rows[index].child);
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('binary serialize and deserialize', async () => {
    await fc.assert(
      fc.asyncProperty(asyncRootArb, cutsArb, async (root, cuts) => {
        const bytes = await encode(buildAsyncValue(root));
        const result = await settleWithin(
          decode(split(bytes, cuts), { onError: rethrow }),
          'deserialize',
        );
        await expectSameAsync(result.value, root);
      }),
      FUZZ_PARAMETERS,
    );
  });
});
