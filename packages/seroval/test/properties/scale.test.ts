import fc from 'fast-check';
import { describe, it } from 'vitest';
import {
  compileJSON,
  crossSerialize,
  deserialize,
  fromCrossJSON,
  fromJSON,
  serialize,
  toCrossJSON,
  toJSON,
} from '../../src';
import { FUZZ_PARAMETERS, NUM_RUNS } from './arbitraries';
import { decode, encode } from './binary';
import { cutsArb, settleWithin, split } from './helpers';
import { findDifference } from './source';

// Payloads that are large rather than deep: more shared references than the
// short identifiers cover, more cycle assignments than one chain holds, and
// byte buffers that outgrow the binary writer's retained capacity.

const SCALE_PARAMETERS = { ...FUZZ_PARAMETERS, numRuns: Math.max(10, Math.ceil(NUM_RUNS / 10)) };

function buildWide(count: number): unknown {
  const items: object[] = [];
  for (let i = 0; i < count; i++) {
    items.push({ i });
  }
  // Each item appears twice, so each one gets its own reference.
  return [...items, ...items];
}

function buildSelfCycles(kind: number, count: number): unknown {
  const array: unknown[] = [];
  const object: Record<string, unknown> = {};
  const map = new Map<string, unknown>();
  for (let i = 0; i < count; i++) {
    array.push(array);
    object[`key${i}`] = object;
    map.set(`key${i}`, map);
  }
  return [array, object, map][kind % 3];
}

function buildLarge(unit: string, count: number, tail: number): unknown {
  return [unit.repeat(count), tail, new Uint8Array(count)];
}

const scaleArb = fc.oneof(
  fc.integer({ min: 30, max: 90 }).map(buildWide),
  fc
    .tuple(fc.nat(2), fc.integer({ min: 95, max: 130 }))
    .map(([kind, count]) => buildSelfCycles(kind, count)),
  fc
    .tuple(
      fc.constantFrom('x', 'é', '\u{1F600}', '\ud800'),
      fc.integer({ min: 40_000, max: 90_000 }),
      fc.integer(),
    )
    .map(([unit, count, tail]) => buildLarge(unit, count, tail)),
);

function expectSame(actual: unknown, expected: unknown): void {
  const difference = findDifference(actual, expected);
  if (difference) {
    throw new Error(`the decoded value differs at ${difference}`);
  }
}

function sendJSON<T>(value: T): T {
  // oxlint-disable-next-line no-unsafe-type-assertion -- The text came from a T.
  return JSON.parse(JSON.stringify(value)) as T;
}

function evaluateCross(source: string): unknown {
  // oxlint-disable-next-line no-new-func, no-implied-eval, no-unsafe-call -- The test runs the output it just produced.
  return new Function('$R', `return ${source}`)([]) as unknown;
}

function rethrow(error: unknown): never {
  throw error;
}

describe('large payloads', () => {
  it('serialize', () => {
    fc.assert(
      fc.property(scaleArb, (value) => {
        expectSame(deserialize(serialize(value)), value);
      }),
      SCALE_PARAMETERS,
    );
  });

  it('toJSON and fromJSON', () => {
    fc.assert(
      fc.property(scaleArb, (value) => {
        expectSame(fromJSON(sendJSON(toJSON(value))), value);
      }),
      SCALE_PARAMETERS,
    );
  });

  it('toJSON and compileJSON', () => {
    fc.assert(
      fc.property(scaleArb, (value) => {
        expectSame(deserialize(compileJSON(sendJSON(toJSON(value)))), value);
      }),
      SCALE_PARAMETERS,
    );
  });

  it('crossSerialize', () => {
    fc.assert(
      fc.property(scaleArb, (value) => {
        expectSame(evaluateCross(crossSerialize(value)), value);
      }),
      SCALE_PARAMETERS,
    );
  });

  it('toCrossJSON and fromCrossJSON', () => {
    fc.assert(
      fc.property(scaleArb, (value) => {
        expectSame(fromCrossJSON(sendJSON(toCrossJSON(value)), { refs: new Map() }), value);
      }),
      SCALE_PARAMETERS,
    );
  });

  it('binary serialize and deserialize', async () => {
    await fc.assert(
      fc.asyncProperty(scaleArb, cutsArb, async (value, cuts) => {
        const bytes = await encode(value);
        const result = await settleWithin(
          decode(split(bytes, cuts), { onError: rethrow }),
          'deserialize',
        );
        expectSame(result.value, value);
      }),
      SCALE_PARAMETERS,
    );
  });
});
