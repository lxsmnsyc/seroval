import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  Feature,
  SerovalError,
  compileJSON,
  crossSerialize,
  crossSerializeAsync,
  deserialize,
  fromCrossJSON,
  fromJSON,
  serialize,
  serializeAsync,
  toCrossJSON,
  toCrossJSONAsync,
  toJSON,
  toJSONAsync,
} from '../../src';
import { FUZZ_PARAMETERS, createSharedEntryMap, isAdoptedValue } from './arbitraries';
import { findDifference, valueArb } from './source';

const SHARED_ENTRY_PARAMETERS = { ...FUZZ_PARAMETERS, examples: [[createSharedEntryMap()]] };

const promisedValueArb = valueArb.filter((value) => !isAdoptedValue(value));

// Runs cross-reference output the way a page would: `$R` holds the references.
function evaluateCross(source: string, refs: unknown[] = []): unknown {
  // oxlint-disable-next-line no-new-func, no-implied-eval, no-unsafe-call -- The fuzzer runs the output it just produced.
  return new Function('$R', `return ${source}`)(refs) as unknown;
}

// Writes the JSON node tree out as text and reads it back, as a transport would.
function sendJSON<T>(value: T): T {
  // oxlint-disable-next-line no-unsafe-type-assertion -- The text came from a T.
  return JSON.parse(JSON.stringify(value)) as T;
}

function expectSame(actual: unknown, expected: unknown, options?: { ignoreStack?: boolean }): void {
  const difference = findDifference(actual, expected, options);
  if (difference) {
    throw new Error(`the decoded value differs at ${difference}`);
  }
}

function expectScriptSafe(output: string): void {
  expect(output).not.toMatch(/<\/script|<!--/i);
  expect(output).not.toMatch(/[\u2028\u2029]/);
}

describe('round trip', () => {
  it('serialize', () => {
    fc.assert(
      fc.property(valueArb, (value) => {
        const output = serialize(value);
        expectScriptSafe(output);
        expectSame(deserialize(output), value);
      }),
      SHARED_ENTRY_PARAMETERS,
    );
  });

  it('toJSON and fromJSON', () => {
    fc.assert(
      fc.property(valueArb, (value) => {
        expectSame(fromJSON(sendJSON(toJSON(value))), value);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('toJSON and compileJSON', () => {
    fc.assert(
      fc.property(valueArb, (value) => {
        const output = compileJSON(sendJSON(toJSON(value)));
        expectScriptSafe(output);
        expectSame(deserialize(output), value);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('crossSerialize', () => {
    fc.assert(
      fc.property(valueArb, (value) => {
        const output = crossSerialize(value);
        expectScriptSafe(output);
        expectSame(evaluateCross(output), value);
      }),
      SHARED_ENTRY_PARAMETERS,
    );
  });

  it('keeps rows and their nested objects addressable across records with shared refs', () => {
    const batch = fc.record({
      length: fc.integer({ min: 64, max: 100 }),
      children: fc.integer({ min: 0, max: 3 }),
      pick: fc.nat(),
      frozen: fc.boolean(),
    });
    fc.assert(
      fc.property(fc.array(batch, { minLength: 1, maxLength: 4 }), (batches) => {
        const refs = new Map<unknown, number>();
        const received: unknown[] = [];
        const records: unknown[] = [];
        const copies: unknown[] = [];
        const selections: unknown[] = [];
        for (const { length, children, pick, frozen } of batches) {
          const rows = Array.from({ length }, (_, id) => {
            const row: Record<string, unknown> = { id };
            for (let j = 0; j < children; j++) {
              row[j] = { id, j };
            }
            return frozen ? Object.freeze(row) : row;
          });
          const selected = rows[pick % length];
          selections.push(rows, selected, selected[0]);
          const output = crossSerialize(rows, { refs });
          expect(output).toContain('.map(');
          records.push(rows);
          copies.push(evaluateCross(output, received));
        }
        records.push(selections);
        copies.push(evaluateCross(crossSerialize(selections, { refs }), received));
        expectSame(copies, records);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('keeps individual assignments when a row is shared or the spacing changes', () => {
    const rows = Array.from({ length: 64 }, (_, id) => ({ id }));
    const shared = { rows, selected: rows[40] };
    const uneven = rows.slice();
    uneven[40] = Object.assign({}, rows[40], { extra: {} });
    const sparse = rows.slice();
    sparse.length++;
    for (const input of [shared, uneven, sparse, rows.slice(1), [rows[0], ...rows]]) {
      const output = crossSerialize(input);
      expect(output).not.toContain('.map(');
      expectSame(evaluateCross(output), input);
    }
    expect(crossSerialize(rows, { assignSharedRefsOnly: true })).not.toContain('.map(');
    expect(serialize(rows)).not.toContain('.map(');
  });

  it('toCrossJSON and fromCrossJSON', () => {
    fc.assert(
      fc.property(valueArb, (value) => {
        const node = sendJSON(toCrossJSON(value));
        expectSame(fromCrossJSON(node, { refs: new Map() }), value);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('serializeAsync', async () => {
    await fc.assert(
      fc.asyncProperty(valueArb, async (value) => {
        const output = await serializeAsync(value);
        expectScriptSafe(output);
        // The decoded value is never awaited: `await` would adopt a thenable.
        expectSame(deserialize(output), value);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('toJSONAsync and fromJSON', async () => {
    await fc.assert(
      fc.asyncProperty(valueArb, async (value) => {
        expectSame(fromJSON(sendJSON(await toJSONAsync(value))), value);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('crossSerializeAsync', async () => {
    await fc.assert(
      fc.asyncProperty(valueArb, async (value) => {
        const output = await crossSerializeAsync(value);
        expectScriptSafe(output);
        expectSame(evaluateCross(output), value);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('toCrossJSONAsync and fromCrossJSON', async () => {
    await fc.assert(
      fc.asyncProperty(valueArb, async (value) => {
        const node = sendJSON(await toCrossJSONAsync(value));
        expectSame(fromCrossJSON(node, { refs: new Map() }), value);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('a promise of the value survives the async modes', async () => {
    await fc.assert(
      // `resolve` adopts a thenable, so a promise never holds one.
      fc.asyncProperty(promisedValueArb, async (value) => {
        const source = { value: Promise.resolve(value) };
        const vanilla = deserialize<typeof source>(await serializeAsync(source));
        expectSame(await vanilla.value, value);
        const json = fromJSON<typeof source>(sendJSON(await toJSONAsync(source)));
        expectSame(await json.value, value);
      }),
      FUZZ_PARAMETERS,
    );
  });
});

// Switching off a feature changes the syntax of the output, for a target that
// lacks the feature. The features that only change how a value is built never
// change the value that comes back.
const SYNTAX_FEATURES = [Feature.ErrorPrototypeStack, Feature.ObjectAssign];

const FEATURES = [
  ...SYNTAX_FEATURES,
  Feature.AggregateError,
  Feature.BigIntTypedArray,
  Feature.RegExp,
  Feature.Temporal,
];

function combine(features: number[]): number {
  let mask = 0;
  for (const feature of features) {
    mask |= feature;
  }
  return mask;
}

const syntaxFeaturesArb = fc.subarray(SYNTAX_FEATURES).map(combine);
const anyFeaturesArb = fc.subarray(FEATURES).map(combine);

// Without the feature, the stack of an error is not sent.
function noStack(disabledFeatures: number): { ignoreStack: boolean } {
  return { ignoreStack: !!(disabledFeatures & Feature.ErrorPrototypeStack) };
}

describe('disabled features', () => {
  it('serialize', () => {
    fc.assert(
      fc.property(valueArb, syntaxFeaturesArb, (value, disabledFeatures) => {
        expectSame(
          deserialize(serialize(value, { disabledFeatures })),
          value,
          noStack(disabledFeatures),
        );
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('toJSON and compileJSON', () => {
    fc.assert(
      fc.property(valueArb, syntaxFeaturesArb, (value, disabledFeatures) => {
        const json = sendJSON(toJSON(value, { disabledFeatures }));
        expectSame(fromJSON(json), value, noStack(disabledFeatures));
        expectSame(deserialize(compileJSON(json)), value, noStack(disabledFeatures));
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('crossSerialize', () => {
    fc.assert(
      fc.property(valueArb, syntaxFeaturesArb, (value, disabledFeatures) => {
        expectSame(
          evaluateCross(crossSerialize(value, { disabledFeatures })),
          value,
          noStack(disabledFeatures),
        );
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('refuses a value only with a Seroval error', () => {
    fc.assert(
      fc.property(valueArb, anyFeaturesArb, (value, disabledFeatures) => {
        for (const run of [
          () => serialize(value, { disabledFeatures }),
          () => crossSerialize(value, { disabledFeatures }),
          () => toJSON(value, { disabledFeatures }),
        ]) {
          try {
            run();
          } catch (error) {
            expect(error).toBeInstanceOf(SerovalError);
          }
        }
      }),
      FUZZ_PARAMETERS,
    );
  });
});
