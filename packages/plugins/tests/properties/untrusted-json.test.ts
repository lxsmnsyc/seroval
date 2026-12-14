// oxlint-disable no-unsafe-type-assertion -- The fuzzer hands malformed input to the decoders on purpose.
import fc from 'fast-check';
import {
  SerovalError,
  type SerovalJSON,
  type SerovalNode,
  fromCrossJSON,
  fromJSON,
  toCrossJSON,
  toCrossJSONAsync,
  toCrossJSONStream,
  toJSON,
  toJSONAsync,
} from 'seroval';
import { describe, expect, it } from 'vitest';
import { FUZZ_PARAMETERS } from '../../../seroval/test/properties/arbitraries';
import { settleWithin } from '../../../seroval/test/properties/helpers';
import { hostileArb, mutate, mutationsArb } from '../../../seroval/test/properties/mutations';
import { snapshotPrototypes } from '../../../seroval/test/properties/safety';
import {
  PLUGIN_FIELDS,
  PLUGIN_TAGS,
  countGadgetCalls,
  forgePlugin,
  getTag,
  payloadArb,
  resetGadgetCalls,
} from './hostile';
import { PLUGINS } from './plugins';
import { expectNoUnhandled, resetUnhandled, watchUnhandled } from './unhandled';
import { asyncValueArb, streamValueArb, syncPluginArb, syncValueArb } from './values';

// `fromJSON` and `fromCrossJSON` must withstand untrusted input to a plugin:
// they refuse it with a Seroval error, they never call a method of the input,
// and they leave the built-in prototypes as they were.

watchUnhandled();

const PLUGIN_NODE = 25;

const decodeOptions = { plugins: PLUGINS };

function expectSafeDecode(decode: () => unknown): void {
  const before = snapshotPrototypes();
  resetGadgetCalls();
  try {
    decode();
  } catch (error) {
    expect(error).toBeInstanceOf(SerovalError);
    expect(error instanceof RangeError && error.message.includes('call stack')).toBe(false);
  }
  expect(countGadgetCalls()).toBe(0);
  expect(snapshotPrototypes()).toEqual(before);
}

function sendJSON<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

interface Node {
  t?: number;
  c?: string;
  s?: unknown;
}

function collectPluginNodes(value: unknown, result: Node[], seen: Set<object>): void {
  if (typeof value !== 'object' || value === null || seen.has(value)) {
    return;
  }
  seen.add(value);
  const node = value as Node;
  if (node.t === PLUGIN_NODE && typeof node.c === 'string') {
    result.push(node);
  }
  for (const key of Object.keys(value)) {
    collectPluginNodes((value as Record<string, unknown>)[key], result, seen);
  }
}

function collectObjects(value: unknown, result: object[], seen: Set<object>): void {
  if (typeof value !== 'object' || value === null || seen.has(value)) {
    return;
  }
  seen.add(value);
  result.push(value);
  for (const key of Object.keys(value)) {
    collectObjects((value as Record<string, unknown>)[key], result, seen);
  }
}

// What an attacker may put in the field of a plugin node: a value of any type,
// another node of the tree, or nothing.
type FieldChange =
  | { kind: 'hostile'; value: unknown }
  | { kind: 'reuse'; index: number }
  | { kind: 'delete' }
  | { kind: 'rename'; to: string };

const fieldChangeArb: fc.Arbitrary<{ target: number; field: number; change: FieldChange }> =
  fc.record({
    target: fc.nat(),
    field: fc.nat(),
    change: fc.oneof(
      { weight: 3, arbitrary: hostileArb.map((value) => ({ kind: 'hostile' as const, value })) },
      { weight: 3, arbitrary: fc.nat().map((index) => ({ kind: 'reuse' as const, index })) },
      { weight: 1, arbitrary: fc.constant({ kind: 'delete' as const }) },
      {
        weight: 1,
        arbitrary: fc
          .constantFrom('then', '__proto__', 'constructor', 'length', 'toString')
          .map((to) => ({ kind: 'rename' as const, to })),
      },
    ),
  });

// Changes the fields of the plugin nodes, which the generic mutation reaches
// only by chance.
function mutatePluginNodes(
  root: unknown,
  changes: { target: number; field: number; change: FieldChange }[],
): void {
  const nodes: Node[] = [];
  collectPluginNodes(root, nodes, new Set());
  const objects: object[] = [];
  collectObjects(root, objects, new Set());
  for (const { target, field, change } of changes) {
    if (nodes.length === 0) {
      return;
    }
    const node = nodes[target % nodes.length];
    // An earlier change may have replaced the fields with a value that is not an object.
    if (typeof node.s !== 'object' || node.s === null) {
      node.s = {};
    }
    // The fields of an array have no length to rename to.
    if (Array.isArray(node.s)) {
      continue;
    }
    const fields = node.s as Record<string, unknown>;
    const known = Object.keys(fields);
    const key = known.length > 0 ? known[field % known.length] : 'value';
    if (change.kind === 'delete') {
      Reflect.deleteProperty(fields, key);
    } else if (change.kind === 'rename') {
      const value = fields[key];
      Reflect.deleteProperty(fields, key);
      Object.defineProperty(fields, change.to, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    } else {
      const value =
        change.kind === 'reuse'
          ? objects[change.index % objects.length]
          : structuredClone(change.value);
      Object.defineProperty(fields, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
}

const anyValueArb = fc.oneof(syncPluginArb, syncValueArb);

const pluginChangesArb = fc.array(fieldChangeArb, { minLength: 1, maxLength: 4 });

describe('untrusted JSON for plugins', () => {
  it('fromJSON with mutated output', () => {
    fc.assert(
      fc.property(anyValueArb, mutationsArb, pluginChangesArb, (value, mutations, changes) => {
        const json = sendJSON(toJSON(value, decodeOptions));
        // The generic mutation lists the objects before it forges a cycle.
        mutate(json, mutations);
        mutatePluginNodes(json, changes);
        expectSafeDecode(() => fromJSON(json, decodeOptions));
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('fromCrossJSON with mutated output', () => {
    fc.assert(
      fc.property(anyValueArb, mutationsArb, pluginChangesArb, (value, mutations, changes) => {
        const node = sendJSON(toCrossJSON(value, decodeOptions));
        mutate(node, mutations);
        mutatePluginNodes(node, changes);
        expectSafeDecode(() => fromCrossJSON(node, { ...decodeOptions, refs: new Map() }));
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('fromJSON with mutated async output', async () => {
    await fc.assert(
      fc.asyncProperty(asyncValueArb, pluginChangesArb, async (value, changes) => {
        const json = sendJSON(await toJSONAsync(value, decodeOptions));
        mutatePluginNodes(json, changes);
        expectSafeDecode(() => fromJSON(json, decodeOptions));
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('fromCrossJSON with mutated async output', async () => {
    await fc.assert(
      fc.asyncProperty(asyncValueArb, pluginChangesArb, async (value, changes) => {
        const node = sendJSON(await toCrossJSONAsync(value, decodeOptions));
        mutatePluginNodes(node, changes);
        expectSafeDecode(() => fromCrossJSON(node, { ...decodeOptions, refs: new Map() }));
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('fromJSON and fromCrossJSON with a payload that fits no plugin', () => {
    fc.assert(
      fc.property(payloadArb, ({ tag, data }) => {
        const { sentinel, plugins } = forgePlugin(tag, data);
        let json: SerovalJSON;
        let node: SerovalNode;
        try {
          json = sendJSON(toJSON(sentinel, { plugins }));
          node = sendJSON(toCrossJSON(sentinel, { plugins }));
        } catch {
          // A payload with a promise cannot be written by a synchronous mode.
          fc.pre(false);
          return;
        }
        expectSafeDecode(() => fromJSON(json, decodeOptions));
        expectSafeDecode(() => fromCrossJSON(node, { ...decodeOptions, refs: new Map() }));
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('fromJSON and fromCrossJSON with arbitrary fields in a plugin node', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...PLUGIN_TAGS),
        fc.oneof(
          fc.jsonValue({ maxDepth: 3 }),
          fc.dictionary(
            fc.constantFrom('then', 'type', 'value', 'options', 'buffer', 'stream', 'factory'),
            fc.jsonValue({ maxDepth: 2 }),
          ),
        ),
        (tag, fields) => {
          const node = { t: PLUGIN_NODE, i: 0, c: tag, s: fields } as unknown as SerovalNode;
          expectSafeDecode(() => fromJSON({ t: node, f: 127, m: [] }, decodeOptions));
          expectSafeDecode(() => fromCrossJSON(node, { ...decodeOptions, refs: new Map() }));
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('every plugin tag has a payload to forge', () => {
    for (const plugin of PLUGINS) {
      expect(Object.keys(PLUGIN_FIELDS)).toContain(getTag(plugin));
    }
  });
});

// The nodes that `toCrossJSONStream` emits, as a page would receive them.
async function collectStreamNodes(value: unknown): Promise<SerovalNode[]> {
  const nodes: SerovalNode[] = [];
  await settleWithin(
    new Promise<void>((resolve, reject) => {
      toCrossJSONStream(value, {
        ...decodeOptions,
        onParse(node) {
          nodes.push(sendJSON(node));
        },
        onDone: resolve,
        onError: reject,
      });
    }),
    'toCrossJSONStream',
  );
  return nodes;
}

// Decodes the nodes in order. The promises and streams that come out may fail,
// as the payload says they do, so they are marked handled.
function decodeStreamNodes(nodes: SerovalNode[]): void {
  const refs = new Map<number, unknown>();
  try {
    for (const node of nodes) {
      expectSafeDecode(() => fromCrossJSON(node, { ...decodeOptions, refs }));
    }
  } finally {
    for (const value of refs.values()) {
      if (value instanceof Promise) {
        value.catch(() => undefined);
      }
    }
  }
}

describe('untrusted JSON streams for plugins', () => {
  it('fromCrossJSON with mutated plugin and stream nodes', async () => {
    resetUnhandled();
    await fc.assert(
      fc.asyncProperty(
        streamValueArb,
        pluginChangesArb,
        mutationsArb,
        async (value, changes, mutations) => {
          const nodes = await collectStreamNodes(value);
          mutate(nodes, mutations);
          mutatePluginNodes(nodes, changes);
          decodeStreamNodes(nodes);
          await expectNoUnhandled();
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});
