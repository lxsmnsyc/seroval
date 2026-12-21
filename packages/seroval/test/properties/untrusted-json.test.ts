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
import { SerovalNodeType } from '../../src/core/constants';
import { createArrayNode, createIndexedValueNode } from '../../src/core/base-primitives';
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
        const node = createArrayNode(0, [], [createIndexedValueNode(id + 1)]);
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
