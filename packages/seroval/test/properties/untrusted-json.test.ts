// oxlint-disable no-unsafe-type-assertion -- The fuzzer hands malformed input to the decoders on purpose.
import fc from 'fast-check';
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
  toCrossJSONStream,
  toJSON,
} from '../../src';
import { FUZZ_PARAMETERS, REFERENCES, valueArb } from './arbitraries';
import { SerovalNodeType } from '../../src/core/constants';
import { createArrayNode, createIndexedValueNode } from '../../src/core/base-primitives';
import { mutate, mutationsArb } from './mutations';
import { asyncRootArb, buildAsyncValue } from './async-values';
import { settleWithin } from './binary';
import { isExpectedError, snapshotPrototypes } from './safety';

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

function expectSafeDecode(decode: () => unknown): void {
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

describe('untrusted JSON', () => {
  it('fromJSON', () => {
    fc.assert(
      fc.property(valueArb, mutationsArb, (value, mutations) => {
        const json = JSON.parse(JSON.stringify(toJSON(value))) as SerovalJSON;
        mutate(json, mutations);
        expectSafeDecode(() => fromJSON(json));
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('fromCrossJSON', () => {
    fc.assert(
      fc.property(valueArb, mutationsArb, (value, mutations) => {
        const node = JSON.parse(JSON.stringify(toCrossJSON(value))) as SerovalNode;
        mutate(node, mutations);
        expectSafeDecode(() => fromCrossJSON(node, { refs: new Map() }));
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('fromJSON with arbitrary JSON', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (json) => {
        expectSafeDecode(() => fromJSON(json as unknown as SerovalJSON));
      }),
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
function decodeStreamNodes(nodes: SerovalNode[]): void {
  const refs = new Map<number, unknown>();
  try {
    for (const node of nodes) {
      expectSafeDecode(() => fromCrossJSON(node, { refs }));
    }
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
        decodeStreamNodes(nodes);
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
        decodeStreamNodes(nodes);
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
