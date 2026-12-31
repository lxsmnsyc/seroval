// oxlint-disable no-unsafe-type-assertion -- The fuzzer hands malformed input to the decoders on purpose.
import fc from 'fast-check';
import { ID_RANGE_FLOOR } from '../../src/core/id-range';
import { describe, expect, it } from 'vitest';
import {
  SerovalAbortedError,
  SerovalConflictedNodeIdError,
  SerovalDepthLimitError,
  SerovalError,
  type SerovalJSON,
  SerovalMalformedNodeError,
  SerovalMissingInstanceError,
  SerovalMissingPluginError,
  SerovalMissingReferenceForIdError,
  type SerovalNode,
  SerovalUnknownTypedArrayError,
  SerovalUnsupportedNodeError,
  SerovalUnsupportedTypeError,
  fromCrossJSON,
  fromJSON,
  toCrossJSON,
  toCrossJSONAsync,
  toCrossJSONStream,
  toJSON,
  toJSONAsync,
} from '../../src';
import { FUZZ_PARAMETERS } from './arbitraries';
import { SerovalNodeType, Symbols } from '../../src/core/constants';
import {
  createArrayNode,
  createIndexedValueNode,
  createStringNode,
} from '../../src/core/base-primitives';
import { mutate, mutationArb, mutationsArb } from './mutations';
import { settleWithin } from './helpers';
import type { AsyncRoot } from './async-values';
import { createSettlementForgeryArb, forgeSettlement } from './forgeries';
import { isExpectedError, snapshotPrototypes } from './safety';
import {
  REFERENCES,
  REFERENCE_IDS,
  asyncRootArb,
  buildAsyncValue,
  countReferenceCalls,
  findDifference,
  valueArb,
} from './source';

// `fromJSON` and `fromCrossJSON` must withstand untrusted input. See
// `safety.ts` for what that means.
const EXPECTED_ERRORS = [
  SerovalError,
  SerovalAbortedError,
  SerovalConflictedNodeIdError,
  SerovalDepthLimitError,
  SerovalMalformedNodeError,
  SerovalMissingInstanceError,
  SerovalMissingPluginError,
  SerovalMissingReferenceForIdError,
  SerovalUnknownTypedArrayError,
  SerovalUnsupportedNodeError,
  SerovalUnsupportedTypeError,
];

function decodeSafely(decode: () => unknown): void {
  const before = snapshotPrototypes();
  try {
    decode();
  } catch (error) {
    if (!isExpectedError(error, EXPECTED_ERRORS)) {
      throw new Error(`decoding threw an unexpected error: ${String(error)}`, { cause: error });
    }
  }
  expect(snapshotPrototypes()).toEqual(before);
}

// A decoder settles promises, and so runs `then` methods, on later
// microtasks. The registered function is checked after those have run.
async function expectNoReferenceCall(callsBefore: number): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  expect(countReferenceCalls(), 'decoding called a registered function').toBe(callsBefore);
}

async function expectSafeDecode(decode: () => unknown): Promise<void> {
  const calls = countReferenceCalls();
  decodeSafely(decode);
  await expectNoReferenceCall(calls);
}

function findFunctionReferenceIds(): string[] {
  const ids: string[] = [];
  for (const [value, id] of REFERENCE_IDS) {
    if (typeof value === 'function') {
      ids.push(id);
    }
  }
  return ids;
}

const settlementForgeryArb = createSettlementForgeryArb(findFunctionReferenceIds());

describe('untrusted JSON', () => {
  it('fromJSON', async () => {
    await fc.assert(
      fc.asyncProperty(valueArb, mutationsArb, async (value, mutations) => {
        const json = JSON.parse(JSON.stringify(toJSON(value))) as SerovalJSON;
        mutate(json, mutations);
        await expectSafeDecode(() => fromJSON(json));
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('fromCrossJSON', async () => {
    await fc.assert(
      fc.asyncProperty(valueArb, mutationsArb, async (value, mutations) => {
        const node = JSON.parse(JSON.stringify(toCrossJSON(value))) as SerovalNode;
        mutate(node, mutations);
        await expectSafeDecode(() => fromCrossJSON(node, { refs: new Map() }));
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('fromJSON with arbitrary JSON', async () => {
    await fc.assert(
      fc.asyncProperty(fc.jsonValue(), async (json) => {
        await expectSafeDecode(() => fromJSON(json as unknown as SerovalJSON));
      }),
      FUZZ_PARAMETERS,
    );
  });
});

// The sync serializers refuse promises, so these payloads come from the async
// ones and hold promise nodes.
async function serializeAsyncJSON(root: AsyncRoot): Promise<SerovalJSON> {
  const json = await settleWithin(toJSONAsync(buildAsyncValue(root)), 'toJSONAsync');
  return JSON.parse(JSON.stringify(json)) as SerovalJSON;
}

async function serializeAsyncCrossJSON(root: AsyncRoot): Promise<SerovalNode> {
  const node = await settleWithin(toCrossJSONAsync(buildAsyncValue(root)), 'toCrossJSONAsync');
  return JSON.parse(JSON.stringify(node)) as SerovalNode;
}

const extraMutationsArb = fc.array(mutationArb, { maxLength: 2 });

describe('untrusted async JSON', () => {
  it('fromJSON with mutated promise nodes', async () => {
    await fc.assert(
      fc.asyncProperty(asyncRootArb, mutationsArb, async (root, mutations) => {
        const json = await serializeAsyncJSON(root);
        mutate(json, mutations);
        await expectSafeDecode(() => fromJSON(json));
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('fromCrossJSON with mutated promise nodes', async () => {
    await fc.assert(
      fc.asyncProperty(asyncRootArb, mutationsArb, async (root, mutations) => {
        const node = await serializeAsyncCrossJSON(root);
        mutate(node, mutations);
        await expectSafeDecode(() => fromCrossJSON(node, { refs: new Map() }));
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('fromJSON settles no promise with an object that a later key makes a thenable', async () => {
    await fc.assert(
      fc.asyncProperty(
        asyncRootArb,
        settlementForgeryArb,
        extraMutationsArb,
        async (root, forgery, mutations) => {
          const json = await serializeAsyncJSON(root);
          fc.pre(forgeSettlement(json.t, forgery, json.m));
          mutate(json, mutations);
          await expectSafeDecode(() => fromJSON(json));
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('fromCrossJSON settles no promise with an object that a later key makes a thenable', async () => {
    await fc.assert(
      fc.asyncProperty(
        asyncRootArb,
        settlementForgeryArb,
        extraMutationsArb,
        async (root, forgery, mutations) => {
          const node = await serializeAsyncCrossJSON(root);
          fc.pre(forgeSettlement(node, forgery));
          mutate(node, mutations);
          await expectSafeDecode(() => fromCrossJSON(node, { refs: new Map() }));
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});

// The nodes that `toCrossJSONStream` emits, as a page would receive them.
async function collectStreamNodes(value: unknown): Promise<SerovalNode[]> {
  const nodes: SerovalNode[] = [];
  await settleWithin(
    new Promise<void>((resolve, reject) => {
      toCrossJSONStream(value, {
        onParse(node) {
          nodes.push(JSON.parse(JSON.stringify(node)) as SerovalNode);
        },
        onDone: resolve,
        onError: reject,
      });
    }),
    'toCrossJSONStream',
  );
  return nodes;
}

// Decodes the nodes in order. The promises that come out may reject, as the
// payload says they do, so they are marked handled.
async function decodeStreamNodes(nodes: SerovalNode[]): Promise<void> {
  const refs = new Map<number, unknown>();
  const calls = countReferenceCalls();
  try {
    for (const node of nodes) {
      decodeSafely(() => fromCrossJSON(node, { refs }));
    }
    await expectNoReferenceCall(calls);
  } finally {
    for (const value of refs.values()) {
      if (value instanceof Promise) {
        value.catch(() => undefined);
      }
    }
  }
}

describe('untrusted JSON streams', () => {
  it('fromCrossJSON with mutated promise and stream nodes', async () => {
    await fc.assert(
      fc.asyncProperty(asyncRootArb, mutationsArb, async (root, mutations) => {
        const nodes = await collectStreamNodes(buildAsyncValue(root));
        mutate(nodes, mutations);
        await decodeStreamNodes(nodes);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('fromCrossJSON with events that miss the node that declares them', async () => {
    await fc.assert(
      fc.asyncProperty(asyncRootArb, fc.nat(), async (root, skip) => {
        const nodes = await collectStreamNodes(buildAsyncValue(root));
        // Dropping nodes leaves events that name a stream or promise that was never declared.
        nodes.splice(skip % nodes.length, 1 + (skip % 2));
        await decodeStreamNodes(nodes);
      }),
      FUZZ_PARAMETERS,
    );
  });
});

function expectRefused(decode: () => unknown): void {
  expect(decode).toThrow(SerovalError);
}

// A value that the payload shares by reference: the second use is the reference.
const sharedArb = valueArb.filter(
  (value) => typeof value === 'object' && value !== null && !REFERENCES.has(value),
);

// A key that an array node may not carry as a property: an index would fill a
// slot, and `length` would resize the array.
const arrayItemKeyArb = fc.oneof(fc.constant('length'), fc.nat({ max: 2 ** 32 - 2 }).map(String));

describe('untrusted JSON array properties', () => {
  it('refuses an array property that is an index or length', () => {
    fc.assert(
      fc.property(
        fc.array(valueArb, { maxLength: 3 }),
        valueArb,
        arrayItemKeyArb,
        fc.boolean(),
        (items, value, key, asNode) => {
          const array = Object.assign(items, { extra: value });
          const json = toJSON(array);
          const cross = toCrossJSON(array);
          for (const node of [json.t, cross]) {
            if (node.t !== SerovalNodeType.Array || !node.p) {
              return;
            }
            // A key can also be a String node, which decodes to the same key.
            node.p.k[0] = asNode ? createStringNode(key) : key;
          }
          expectRefused(() => fromJSON(json));
          expectRefused(() => fromCrossJSON(cross, { refs: new Map() }));
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});

describe('untrusted JSON array symbol keys', () => {
  it('refuses a symbol key on an array', () => {
    fc.assert(
      fc.property(fc.array(valueArb, { maxLength: 3 }), valueArb, (items, value) => {
        // The encoder sends symbol keys only on objects. Moved onto an array,
        // they would make it iterate other values than its items. Both come
        // from one payload, so their ids do not clash.
        const symbols = {
          [Symbol.isConcatSpreadable]: false,
          *[Symbol.iterator]() {
            yield value;
          },
        };
        const json = toJSON([Object.assign(items, { extra: 1 }), symbols]);
        const [array, object] = json.t.t === SerovalNodeType.Array ? json.t.a : [];
        if (
          !array ||
          !object ||
          array.t !== SerovalNodeType.Array ||
          object.t !== SerovalNodeType.Object
        ) {
          return;
        }
        const own = array.p;
        array.p = object.p;
        object.p = { k: [], v: [] };
        expectRefused(() => fromJSON(json));
        // The same payload with the keys back in place decodes.
        object.p = array.p;
        array.p = own;
        expect(() => fromJSON(json)).not.toThrow();
      }),
      FUZZ_PARAMETERS,
    );
  });
});

describe('untrusted JSON iterator keys', () => {
  // A loop over an object calls what it holds under `Symbol.iterator`, and
  // `for await` calls what is under `Symbol.asyncIterator`. The encoder
  // writes only its own iterator node there. Any other node, such as a
  // reference to a registered function, is refused.
  function forgeIteratorKey(
    root: SerovalNode,
    symbol: Symbols,
  ): { record: { k: unknown[]; v: SerovalNode[] }; index: number } | undefined {
    const [value, object] = root.t === SerovalNodeType.Array ? root.a : [];
    if (!value || !object || object.t !== SerovalNodeType.Object) {
      return undefined;
    }
    const record = object.p as { k: unknown[]; v: SerovalNode[] };
    for (let index = 0; index < record.k.length; index++) {
      const key = record.k[index] as SerovalNode | string;
      if (typeof key !== 'string' && key.t === SerovalNodeType.WKSymbol) {
        (key as { s: Symbols }).s = symbol;
        // The value moves, so no id is defined twice.
        record.v[index] = value;
        (root as { a: unknown[] }).a[0] = createStringNode('moved');
        return { record, index };
      }
    }
    return undefined;
  }

  const symbolArb = fc.constantFrom(Symbols.Iterator, Symbols.AsyncIterator);

  function createSource(value: unknown): unknown[] {
    return [
      value,
      {
        *[Symbol.iterator]() {
          yield 1;
        },
      },
    ];
  }

  it('fromJSON refuses any other node under an iterator symbol', async () => {
    await fc.assert(
      fc.asyncProperty(valueArb, symbolArb, async (value, symbol) => {
        const json = toJSON(createSource(value));
        expect(() => fromJSON(json)).not.toThrow();
        fc.pre(forgeIteratorKey(json.t, symbol) !== undefined);
        const calls = countReferenceCalls();
        expectRefused(() => fromJSON(json));
        await expectNoReferenceCall(calls);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('fromCrossJSON refuses any other node under an iterator symbol', async () => {
    await fc.assert(
      fc.asyncProperty(valueArb, symbolArb, async (value, symbol) => {
        const node = toCrossJSON(createSource(value));
        expect(() => fromCrossJSON(node, { refs: new Map() })).not.toThrow();
        fc.pre(forgeIteratorKey(node, symbol) !== undefined);
        const calls = countReferenceCalls();
        expectRefused(() => fromCrossJSON(node, { refs: new Map() }));
        await expectNoReferenceCall(calls);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('refuses a registered function under an iterator symbol', () => {
    for (const id of findFunctionReferenceIds()) {
      for (const symbol of [Symbols.Iterator, Symbols.AsyncIterator]) {
        const json = toJSON(createSource(0));
        const forged = forgeIteratorKey(json.t, symbol);
        expect(forged).toBeDefined();
        forged!.record.v[forged!.index] = {
          t: SerovalNodeType.Reference,
          i: 90,
          s: id,
        } as unknown as SerovalNode;
        expectRefused(() => fromJSON(json));
      }
    }
  });
});

describe('untrusted JSON references', () => {
  it('refuses a reference that comes before its definition', () => {
    fc.assert(
      fc.property(sharedArb, (value) => {
        const json = toJSON([value, value]);
        if (json.t.t !== SerovalNodeType.Array) {
          return;
        }
        json.t.a = [json.t.a[1], json.t.a[0]];
        expectRefused(() => fromJSON(json));
        const cross = toCrossJSON([value, value]);
        if (cross.t !== SerovalNodeType.Array) {
          return;
        }
        cross.a = [cross.a[1], cross.a[0]];
        expectRefused(() => fromCrossJSON(cross, { refs: new Map() }));
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('refuses a reference to an id that nothing defines', () => {
    fc.assert(
      fc.property(fc.nat({ max: 1000 }), (id) => {
        // No id is marked, so no id is stored.
        const node = createArrayNode(0, [], [createIndexedValueNode(id + 1)], undefined);
        expectRefused(() => fromJSON({ t: node, f: 127, m: [] }));
        expectRefused(() => fromCrossJSON(node, { refs: new Map() }));
      }),
      FUZZ_PARAMETERS,
    );
  });
});

/** Adds `offset` to every id in a payload: node ids, references and marks. */
function shiftIds<T>(payload: T, offset: number): T {
  const copy = structuredClone(payload);
  const stack: unknown[] = [copy];
  while (stack.length > 0) {
    const item = stack.pop();
    if (typeof item !== 'object' || item === null) {
      continue;
    }
    const record = item as Record<string, unknown>;
    if (typeof record.t === 'number' && typeof record.i === 'number') {
      record.i += offset;
    }
    for (const key of Object.keys(record)) {
      stack.push(record[key]);
    }
  }
  const json = copy as { m?: unknown };
  if (Array.isArray(json.m)) {
    json.m = (json.m as number[]).map((id) => id + offset);
  }
  return copy;
}

// Every id from this one on is too far for a payload that declares no other id.
const FIRST_FAR_ID = ID_RANGE_FLOOR;

describe('untrusted JSON ids', () => {
  it('reads ids that stay close to the ids declared before them', () => {
    fc.assert(
      fc.property(valueArb, fc.nat({ max: 1000 }), (value, offset) => {
        expect(findDifference(fromJSON(shiftIds(toJSON(value), offset)), value)).toBeUndefined();
        const cross = fromCrossJSON(shiftIds(toCrossJSON(value), offset), { refs: new Map() });
        expect(findDifference(cross, value)).toBeUndefined();
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('refuses ids far past the ids declared before them', () => {
    fc.assert(
      fc.property(
        valueArb.filter((value) => toJSON(value).t.i !== undefined),
        fc.integer({ min: FIRST_FAR_ID, max: 2 ** 40 }),
        (value, offset) => {
          expectRefused(() => fromJSON(shiftIds(toJSON(value), offset)));
          expectRefused(() =>
            fromCrossJSON(shiftIds(toCrossJSON(value), offset), { refs: new Map() }),
          );
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});
