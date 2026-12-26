// oxlint-disable no-unsafe-type-assertion -- The decoded values are read as the values that were sent.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createPlugin, createStream } from '../../src';
import * as binary from '../../src/binary';
import { SerovalBinaryType as Type } from '../../src/binary/nodes';
import type { Stream } from '../../src/core/stream';
import { FUZZ_PARAMETERS } from './arbitraries';
import { decode, encode } from './binary';

// A value that the decoder hands over, to the application or to a plugin, is
// finished: nodes that arrive later never change it.

const PARAMETERS = {
  ...FUZZ_PARAMETERS,
  numRuns: Math.min(FUZZ_PARAMETERS.numRuns ?? 100, 1000),
};

function u32(value: number): number[] {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, value >>> 24];
}

function node(type: Type, ...fields: number[]): number[] {
  const bytes: number[] = [type];
  for (const field of fields) {
    bytes.push(...u32(field));
  }
  return bytes;
}

function stringNode(id: number, value: string): number[] {
  const bytes = new TextEncoder().encode(value);
  return [...node(Type.String, id, bytes.length), ...bytes];
}

const TARGET = 1;
const SINK = 2;
const OUTER = 3;
const GATE = 4;
const SLOW = 5;
const SLOW_PAYLOAD = 6;
const OWNER = 7;
const SLOW_TAG = 8;
const PROBE_TAG = 9;
const MESSAGE = 10;
const GATE_KEY = 11;
const LATER = 12;
const DONE = 13;
const STEP = 14;
// Keys and values start here. `name` is one that an Error inherits.
const KEYS = 20;
const VALUES = 40;
const NAMES = ['name', 'message', 'type', 'a', 'b', 'c', 'd', 'e'];

const PRELUDE = [
  [Type.Preamble, 1],
  stringNode(SLOW_TAG, 'slow'),
  stringNode(PROBE_TAG, 'probe'),
  stringNode(MESSAGE, 'text'),
  stringNode(GATE_KEY, 'gate'),
  ...NAMES.map((name, index) => stringNode(KEYS + index, name)),
  ...NAMES.map((name, index) => stringNode(VALUES + index, `value of ${name}`)),
];

// A plugin value that is not built until the `GATE` promise settles.
const SLOW_NODES = [
  node(Type.Promise, GATE),
  node(Type.Object, SLOW_PAYLOAD),
  node(Type.ObjectAssign, SLOW_PAYLOAD, GATE_KEY, GATE),
  node(Type.Pending, SLOW_PAYLOAD, 1),
  node(Type.Plugin, SLOW, SLOW_TAG, SLOW_PAYLOAD),
];
const OPEN_GATE = node(Type.PromiseSuccess, GATE, MESSAGE);

type Kind = 'object' | 'null' | 'error' | 'aggregate' | 'array' | 'map' | 'set' | 'sequence';
const kindArb = fc.constantFrom<Kind>(
  'object',
  'null',
  'error',
  'aggregate',
  'array',
  'map',
  'set',
  'sequence',
);

function declare(kind: Kind, id: number, size: number): number[] {
  switch (kind) {
    case 'object':
      return node(Type.Object, id);
    case 'null':
      return node(Type.NullConstructor, id);
    case 'error':
      return [Type.Error, ...u32(id), 0, ...u32(MESSAGE)];
    case 'aggregate':
      return node(Type.AggregateError, id, MESSAGE);
    case 'array':
      return node(Type.Array, id, size);
    case 'map':
      return node(Type.Map, id);
    case 'set':
      return node(Type.Set, id);
    default:
      return node(Type.Sequence, id, -1 >>> 0, size - 1);
  }
}

function write(kind: Kind, id: number, index: number, value: number): number[] {
  switch (kind) {
    case 'array':
      return node(Type.ArrayAssign, id, index, value);
    case 'map':
      return node(Type.MapSet, id, KEYS + index, value);
    case 'set':
      return node(Type.SetAdd, id, value);
    case 'sequence':
      return node(Type.SequencePush, id, value);
    default:
      return node(Type.ObjectAssign, id, KEYS + index, value);
  }
}

/** Describes everything that a later write or flag could change in a value. */
function describeValue(value: unknown, seen: Set<unknown> = new Set()): string {
  if (typeof value !== 'object' || value === null) {
    return String(value);
  }
  if (seen.has(value) || value instanceof Promise) {
    return '[seen]';
  }
  seen.add(value);
  const parts = [Object.isFrozen(value) ? 'frozen' : 'open'];
  if (value instanceof Map || value instanceof Set) {
    for (const [key, item] of value.entries()) {
      parts.push(`${describeValue(key, seen)}=>${describeValue(item, seen)}`);
    }
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (key !== 'stack') {
      parts.push(`${key}:${describeValue(Reflect.get(value, key), seen)}`);
    }
  }
  return `{${parts.join()}}`;
}

/** Lets every reaction to the bytes pushed so far run. */
async function flush(): Promise<void> {
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
}

interface Observation {
  before: string;
  after: string | undefined;
}

interface Plugins {
  probes: Observation[];
  release: () => void;
  list: ReturnType<typeof createPlugin<any, any, any>>[];
}

/** `probe` describes its payload, waits for `release`, and describes it again. */
function createPlugins(): Plugins {
  const probes: Observation[] = [];
  let release = (): void => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const base = {
    test: () => false,
    parse: {},
    serialize: () => '',
    deserialize: () => undefined,
  };
  return {
    probes,
    release: () => {
      release();
    },
    list: [
      createPlugin<any, any, any>({
        ...base,
        tag: 'slow',
        binary: {
          serialize: () => undefined,
          async deserialize(data: { gate: Promise<unknown> }) {
            await data.gate;
            return 'slow';
          },
        },
      }),
      createPlugin<any, any, any>({
        ...base,
        tag: 'probe',
        binary: {
          serialize: () => undefined,
          async deserialize(data: unknown) {
            const probe: Observation = { before: describeValue(data), after: undefined };
            probes.push(probe);
            await released;
            probe.after = describeValue(data);
            return 'probe';
          },
        },
      }),
    ],
  };
}

/** Joins the nodes into chunks, with a cut before each node whose cut is set. */
function cutNodes(nodes: number[][], cuts: boolean[]): Uint8Array[] {
  const chunks: number[][] = [[]];
  for (let i = 0; i < nodes.length; i++) {
    if (cuts[i % cuts.length]) {
      chunks.push([]);
    }
    chunks[chunks.length - 1].push(...nodes[i]);
  }
  return chunks.map((chunk) => Uint8Array.from(chunk));
}

const cutsArb = fc.array(fc.boolean(), { minLength: 1, maxLength: 12 });

type Sink = 'root' | 'success' | 'failure' | 'next' | 'throw' | 'return';
const sinkArb = fc.constantFrom<Sink>('root', 'success', 'failure', 'next', 'throw', 'return');

const HAND_OVER = {
  root: Type.Root,
  success: Type.PromiseSuccess,
  failure: Type.PromiseFailure,
  next: Type.StreamNext,
  throw: Type.StreamThrow,
  return: Type.StreamReturn,
} as const;

describe('a value handed to the application', () => {
  it('is complete and never changes, whatever hands it over and when', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          kind: kindArb,
          // Which writes hold the plugin value that is built late.
          writes: fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }),
          sink: sinkArb,
          // How many of the nodes after the declaration come before the value
          // is handed over.
          at: fc.nat({ max: 8 }),
          wrapped: fc.boolean(),
          freeze: fc.boolean(),
          live: fc.boolean(),
          // An event after the first, which must arrive after it.
          followed: fc.boolean(),
          cuts: cutsArb,
        }),
        async ({ kind, writes, sink, at, wrapped, freeze, live, followed, cuts }) => {
          const value = wrapped ? OUTER : TARGET;
          const body: number[][] = [];
          for (let i = 0; i < writes.length; i++) {
            body.push(write(kind, TARGET, i, writes[i] ? SLOW : VALUES + i));
          }
          body.push(node(Type.Pending, TARGET, writes.length));
          const flagged = freeze && !['error', 'aggregate', 'sequence'].includes(kind);
          if (flagged) {
            body[body.length - 1].push(Type.ObjectFlag, ...u32(TARGET), 3);
          }
          const isRoot = sink === 'root';
          const isPromise = sink === 'success' || sink === 'failure';
          const hand = isRoot ? node(Type.Root, value) : node(HAND_OVER[sink], SINK, value);
          const extra = sink === 'next' && followed ? node(Type.StreamNext, SINK, STEP) : [];
          body.splice(Math.min(at, body.length), 0, [...hand, ...extra]);
          const nodes = [
            ...PRELUDE,
            stringNode(STEP, 'step'),
            ...SLOW_NODES,
            declare(kind, TARGET, writes.length),
          ];
          if (wrapped) {
            nodes.push(
              node(Type.Map, OUTER),
              node(Type.MapSet, OUTER, MESSAGE, TARGET),
              node(Type.Pending, OUTER, 1),
            );
          }
          if (!isRoot) {
            nodes.push(
              isPromise ? node(Type.Promise, SINK) : [Type.Stream, ...u32(SINK), live ? 1 : 0],
              node(Type.Root, SINK),
            );
          }
          nodes.push(...body, OPEN_GATE);
          if (sink === 'next') {
            nodes.push(node(Type.StreamReturn, SINK, STEP));
          }

          const errors: unknown[] = [];
          const events: string[] = [];
          const received: { value: unknown; first: string }[] = [];
          function recordError(error: unknown): void {
            errors.push(error);
          }
          function receive(item: unknown): void {
            if (item === 'step') {
              events.push('step');
            } else {
              events.push('value');
              received.push({ value: item, first: describeValue(item) });
            }
          }
          const { list } = createPlugins();
          const payload = binary
            .createDeserializer({ plugins: list, onError: recordError })
            .open<unknown>();
          payload.result.then((result) => {
            if (isRoot) {
              receive(result.value);
            } else if (isPromise) {
              (result.value as Promise<unknown>).then(receive, receive);
            } else {
              (result.value as Stream<unknown>).on({
                next: receive,
                throw: receive,
                return: receive,
              });
            }
          }, recordError);
          for (const chunk of cutNodes(nodes, cuts)) {
            payload.push(chunk);
            await flush();
          }
          payload.end();
          await flush();
          await flush();

          expect(errors).toEqual([]);
          expect(received).toHaveLength(1);
          expect(received[0].first).toBe(describeValue(received[0].value));
          if (sink === 'next') {
            expect(events).toEqual(followed ? ['value', 'step', 'step'] : ['value', 'step']);
          }
          for (let i = 0; i < writes.length; i++) {
            expect(received[0].first).toContain(writes[i] ? 'slow' : `value of ${NAMES[i]}`);
          }
        },
      ),
      PARAMETERS,
    );
  });
});

describe('the payload of a plugin', () => {
  const selfHoldingArb = fc.record({
    kind: kindArb,
    writes: fc.array(fc.constantFrom('plain', 'slow', 'self'), { minLength: 1, maxLength: 6 }),
    wrapped: fc.boolean(),
    cuts: cutsArb,
  });

  function buildNodes(
    kind: Kind,
    writes: ('plain' | 'slow' | 'self')[],
    wrapped: boolean,
  ): number[][] {
    const nodes = [...PRELUDE, ...SLOW_NODES, declare(kind, TARGET, writes.length)];
    for (let i = 0; i < writes.length; i++) {
      const value = { plain: VALUES + i, slow: SLOW, self: OWNER }[writes[i]];
      nodes.push(write(kind, TARGET, i, value));
    }
    nodes.push(node(Type.Pending, TARGET, writes.length));
    if (wrapped) {
      nodes.push(
        node(Type.Map, OUTER),
        node(Type.MapSet, OUTER, MESSAGE, TARGET),
        node(Type.Pending, OUTER, 1),
      );
    }
    nodes.push(
      node(Type.Plugin, OWNER, PROBE_TAG, wrapped ? OUTER : TARGET),
      node(Type.Root, OWNER),
    );
    return nodes;
  }

  // A payload can hold the plugin's own value, which only exists once the
  // plugin is done. The writes before that one must be in place first.
  it('never changes while the plugin builds its value, even when it holds that value', async () => {
    await fc.assert(
      fc.asyncProperty(selfHoldingArb, async ({ kind, writes, wrapped, cuts }) => {
        const { probes, release, list } = createPlugins();
        const chunks = [...cutNodes(buildNodes(kind, writes, wrapped), cuts)];
        chunks.push(Uint8Array.from(OPEN_GATE));
        let result: unknown;
        const decoded = binary.deserialize({
          plugins: list,
          async read() {
            await flush();
            return chunks.shift();
          },
          // A write of the plugin's own value fails when nothing holds it
          // back until that value is declared.
          onError() {},
        });
        decoded.then(
          ({ value }) => {
            result = value;
          },
          () => {
            result = 'failed';
          },
        );
        while (chunks.length > 0) {
          await flush();
        }
        for (let i = 0; i < 4; i++) {
          await flush();
        }
        release();
        await flush();
        await flush();
        expect(result).toBe('probe');
        expect(probes).toHaveLength(1);
        expect(probes[0].after).toBe(probes[0].before);
      }),
      PARAMETERS,
    );
  });

  it('is complete once the plugin returns it as its value', async () => {
    await fc.assert(
      fc.asyncProperty(
        selfHoldingArb,
        fc.constantFrom('root', 'success', 'next'),
        async ({ kind, writes, wrapped, cuts }, sink) => {
          const nodes = buildNodes(kind, ['slow', ...writes.slice(0, 5)], wrapped);
          if (sink !== 'root') {
            // The value goes out through a promise or a stream instead.
            nodes.pop();
            nodes.push(
              sink === 'success' ? node(Type.Promise, SINK) : [Type.Stream, ...u32(SINK), 0],
              node(Type.Root, SINK),
              node(sink === 'success' ? Type.PromiseSuccess : Type.StreamNext, SINK, OWNER),
            );
          }
          const received: Observation[] = [];
          const values: unknown[] = [];
          function receive(value: unknown): void {
            values.push(value);
            received.push({ before: describeValue(value), after: undefined });
          }
          const { list } = createPlugins();
          const [slow] = list;
          const echo = createPlugin<any, any, any>({
            tag: 'probe',
            test: () => false,
            parse: {},
            serialize: () => '',
            deserialize: () => undefined,
            binary: { serialize: () => undefined, deserialize: (data: unknown) => data },
          });
          const payload = binary.createDeserializer({ plugins: [slow, echo] }).open<unknown>();
          payload.result.then(
            ({ value }) => {
              if (sink === 'root') {
                receive(value);
              } else if (sink === 'success') {
                (value as Promise<unknown>).then(receive, () => {});
              } else {
                (value as Stream<unknown>).on({ next: receive, throw() {}, return() {} });
              }
            },
            () => {},
          );
          for (const chunk of cutNodes(nodes, cuts)) {
            payload.push(chunk);
            await flush();
          }
          payload.push(Uint8Array.from(OPEN_GATE));
          await flush();
          await flush();
          expect(received).toHaveLength(1);
          expect(received[0].before).toBe(describeValue(values[0]));
          payload.abort(new Error('done'));
        },
      ),
      PARAMETERS,
    );
  });

  it('fails the plugin value when the input stops, so nothing waits on it forever', async () => {
    await fc.assert(
      fc.asyncProperty(selfHoldingArb, async ({ kind, writes, wrapped, cuts }) => {
        const { list } = createPlugins();
        const session = binary.createDeserializer({ plugins: list });
        const payload = session.open<unknown>();
        payload.result.catch(() => {});
        // The gate never opens, so the first write never finishes.
        for (const chunk of cutNodes(buildNodes(kind, ['slow', ...writes], wrapped), cuts)) {
          payload.push(chunk);
          await flush();
        }
        payload.abort(new Error('stop'));
        const next = session.open<unknown>();
        let settled = false;
        const settle = (): void => {
          settled = true;
        };
        next.result.then(settle, settle);
        try {
          next.push(Uint8Array.from([Type.Preamble, 1, ...node(Type.Root, OWNER)]));
        } catch {
          // The value may have failed already.
        }
        await flush();
        await flush();
        expect(settled).toBe(true);
      }),
      PARAMETERS,
    );
  });

  it('is refused while a container it reaches is open', async () => {
    await fc.assert(
      fc.asyncProperty(
        kindArb,
        kindArb,
        // Closed containers between the first payload and the later one.
        fc.array(kindArb, { maxLength: 3 }),
        fc.nat(),
        cutsArb,
        async (kind, laterKind, links, choice, cuts) => {
          // Each container holds the next one, which is declared after it, and
          // the last one is declared only once a plugin has used the first.
          const ids = [TARGET];
          for (let i = 0; i < links.length; i++) {
            ids.push(60 + i);
          }
          const kinds = [kind, ...links];
          const nodes = [...PRELUDE, ...SLOW_NODES];
          for (let i = 0; i < ids.length; i++) {
            nodes.push(
              declare(kinds[i], ids[i], 2),
              write(kinds[i], ids[i], 0, SLOW),
              write(kinds[i], ids[i], 1, ids[i + 1] ?? LATER),
              node(Type.Pending, ids[i], 2),
            );
          }
          nodes.push(
            node(Type.Plugin, OWNER, PROBE_TAG, TARGET),
            declare(laterKind, LATER, 1),
            write(laterKind, LATER, 0, VALUES),
          );
          const { list } = createPlugins();
          const payload = binary.createDeserializer({ plugins: list }).open<unknown>();
          payload.result.catch(() => {});
          for (const chunk of cutNodes(nodes, cuts)) {
            payload.push(chunk);
            await flush();
          }
          const options = [...ids, LATER][choice % (ids.length + 1)];
          expect(() => {
            payload.push(Uint8Array.from(node(Type.Plugin, DONE, PROBE_TAG, options)));
          }).toThrow();
          await flush();
        },
      ),
      PARAMETERS,
    );
  });
});

// A random graph of containers, built out of order. Ids are declared late,
// writes name ids that do not exist yet, and values are handed over at any
// point, so most interleavings of a few nodes come up.
describe('any graph of values', () => {
  const IDS = 7;
  const GATES = 3;
  const FIRST_GATE = 60;
  const FIRST_SLOW = 70;
  const FIRST_PAYLOAD = 80;
  const FIRST_OWNER = 90;
  const FIRST_PROMISE = 100;
  const STREAM = 130;
  const ECHO_TAG = 131;
  const FIRST_KEY = 200;
  const KEY_COUNT = 40;

  interface Graph {
    open: Map<number, number>;
    closed: Set<number>;
    children: Map<number, number[]>;
    owners: number;
    promises: number;
    writes: number;
    gates: Set<number>;
    nodes: number[][];
  }

  function closeContainer(graph: Graph, id: number): void {
    graph.nodes.push(node(Type.Pending, id, graph.open.get(id)!));
    graph.open.delete(id);
    graph.closed.add(id);
  }

  // The decoder refuses a plugin payload that reaches an open container.
  function reachesOpen(graph: Graph, id: number): boolean {
    const seen = new Set([id]);
    for (const current of seen) {
      if (graph.open.has(current)) {
        return true;
      }
      for (const child of graph.children.get(current) ?? []) {
        seen.add(child);
      }
    }
    return false;
  }

  function addOp(graph: Graph, kind: number, a: number, b: number): void {
    const { nodes, open, closed, children } = graph;
    const id = 1 + (a % IDS);
    const opened = [...open.keys()];
    const declared = [...opened, ...closed];
    switch (kind) {
      case 0:
      case 1:
        if (!open.has(id) && !closed.has(id)) {
          nodes.push(node(kind === 0 ? Type.Object : Type.NullConstructor, id));
          open.set(id, 0);
        }
        break;
      case 2:
      case 3:
      case 4: {
        if (opened.length === 0 || graph.writes === KEY_COUNT) {
          break;
        }
        const target = opened[a % opened.length];
        // Any container, declared or not, a late plugin value, or the value of
        // a plugin that may only come later.
        const values = [1 + (b % IDS), FIRST_SLOW + (b % GATES), FIRST_OWNER + (b % 4)];
        const value = values[kind - 2];
        nodes.push(node(Type.ObjectAssign, target, FIRST_KEY + graph.writes++, value));
        open.set(target, open.get(target)! + 1);
        children.set(target, [...(children.get(target) ?? []), value]);
        break;
      }
      case 5:
        if (opened.length > 0) {
          closeContainer(graph, opened[a % opened.length]);
        }
        break;
      case 6:
        if (closed.size > 0 && graph.owners < 4) {
          const payload = [...closed][a % closed.size];
          if (!reachesOpen(graph, payload)) {
            const owner = FIRST_OWNER + graph.owners++;
            nodes.push(node(Type.Plugin, owner, ECHO_TAG, payload));
            children.set(owner, [payload]);
          }
        }
        break;
      case 7:
        if (!graph.gates.has(a % GATES)) {
          graph.gates.add(a % GATES);
          nodes.push(node(Type.PromiseSuccess, FIRST_GATE + (a % GATES), MESSAGE));
        }
        break;
      default: {
        const values = [...declared];
        for (let i = 0; i < graph.owners; i++) {
          values.push(FIRST_OWNER + i);
        }
        if (values.length === 0) {
          break;
        }
        const value = values[a % values.length];
        if (kind === 8) {
          nodes.push(node(Type.StreamNext, STREAM, value));
        } else {
          const promise = FIRST_PROMISE + graph.promises++;
          nodes.push(
            node(Type.Promise, promise),
            node(Type.StreamNext, STREAM, promise),
            node(b % 2 === 0 ? Type.PromiseSuccess : Type.PromiseFailure, promise, value),
          );
        }
      }
    }
  }

  // A plugin value per gate, not built until that gate's promise settles.
  function createGates(): number[][] {
    const nodes: number[][] = [];
    for (let i = 0; i < GATES; i++) {
      nodes.push(
        node(Type.Promise, FIRST_GATE + i),
        node(Type.Object, FIRST_PAYLOAD + i),
        node(Type.ObjectAssign, FIRST_PAYLOAD + i, GATE_KEY, FIRST_GATE + i),
        node(Type.Pending, FIRST_PAYLOAD + i, 1),
        node(Type.Plugin, FIRST_SLOW + i, SLOW_TAG, FIRST_PAYLOAD + i),
      );
    }
    return nodes;
  }

  const opArb = fc.tuple(
    // Declarations, writes and closes are the most common.
    fc.constantFrom(0, 1, 2, 2, 2, 3, 4, 5, 5, 6, 7, 8, 9),
    fc.nat({ max: 200 }),
    fc.nat({ max: 200 }),
  );

  it('hands over only values that never change', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(opArb, { minLength: 8, maxLength: 40, size: 'max' }),
        // Hands over one of the values as the root too.
        fc.nat({ max: 200 }),
        cutsArb,
        async (ops, rootChoice, cuts) => {
          const graph: Graph = {
            open: new Map(),
            closed: new Set(),
            children: new Map(),
            owners: 0,
            promises: 0,
            writes: 0,
            gates: new Set(),
            nodes: [],
          };
          for (const [kind, a, b] of ops) {
            addOp(graph, kind, a, b);
          }
          for (const id of [...graph.open.keys()]) {
            closeContainer(graph, id);
          }
          for (let i = 0; i < GATES; i++) {
            addOp(graph, 7, i, 0);
          }
          const roots = [...graph.closed];
          for (let i = 0; i < graph.owners; i++) {
            roots.push(FIRST_OWNER + i);
          }
          const prelude = [...PRELUDE, stringNode(ECHO_TAG, 'echo')];
          for (let i = 0; i < KEY_COUNT; i++) {
            prelude.push(stringNode(FIRST_KEY + i, `k${i}`));
          }
          prelude.push(...createGates());

          const received: { value: unknown; first: string }[] = [];
          function receive(value: unknown): void {
            received.push({ value, first: describeValue(value) });
            if (value instanceof Promise) {
              value.then(receive, receive);
            }
          }
          const probes: Observation[] = [];
          const { list } = createPlugins();
          // Gives its payload back as its value, after a while.
          const echo = createPlugin<any, any, any>({
            tag: 'echo',
            test: () => false,
            parse: {},
            serialize: () => '',
            deserialize: () => undefined,
            binary: {
              serialize: () => undefined,
              async deserialize(data: unknown) {
                const probe: Observation = { before: describeValue(data), after: undefined };
                probes.push(probe);
                for (let i = 0; i < 3; i++) {
                  await flush();
                }
                probe.after = describeValue(data);
                return data;
              },
            },
          });
          // Two payloads of one id space: the first has the stream as its
          // root, the second a value of the first.
          const refs = binary.createReferenceMap();
          async function run(chunks: Uint8Array[]): Promise<unknown> {
            const { value } = await binary.deserialize({
              refs,
              plugins: [...list, echo],
              async read() {
                await flush();
                return chunks.shift();
              },
              onError() {},
            });
            return value;
          }
          const stream = run([
            Uint8Array.from(
              [...prelude, [Type.Stream, ...u32(STREAM), 0], node(Type.Root, STREAM)].flat(),
            ),
            ...cutNodes([...graph.nodes, node(Type.StreamReturn, STREAM, MESSAGE)], cuts),
          ]);
          ((await stream) as Stream<unknown>).on({ next: receive, throw() {}, return() {} });
          if (roots.length > 0) {
            // Some of these are declared by now and some are not.
            const root = node(Type.Root, roots[rootChoice % roots.length]);
            for (let i = 0; i < 3; i++) {
              run([Uint8Array.from([Type.Preamble, 1, ...root])]).then(receive, () => {});
              await flush();
              await flush();
            }
          }
          for (let i = 0; i < ops.length + 30; i++) {
            await flush();
          }
          for (const { value, first } of received) {
            expect(describeValue(value)).toBe(first);
          }
          for (const { before, after } of probes) {
            if (after !== undefined) {
              expect(after).toBe(before);
            }
          }
        },
      ),
      PARAMETERS,
    );
  });

  it('waits for everything a value reaches, through any cycles', async () => {
    const size = 5;
    await fc.assert(
      fc.asyncProperty(
        // Which containers each container holds, and the gate it waits for.
        fc.array(
          fc.record({
            holds: fc.array(fc.nat({ max: size - 1 }), { maxLength: 3 }),
            gate: fc.option(fc.nat({ max: GATES - 1 })),
            // Whether the late value comes before the containers.
            early: fc.boolean(),
          }),
          { minLength: size, maxLength: size },
        ),
        fc.shuffledSubarray([0, 1, 2], { minLength: GATES }),
        async (containers, order) => {
          const nodes = [...PRELUDE, ...createGates()];
          for (let i = 0; i < size; i++) {
            nodes.push(node(Type.Set, 1 + i), node(Type.Promise, FIRST_PROMISE + i));
          }
          for (let i = 0; i < size; i++) {
            const { holds, gate, early } = containers[i];
            const values = holds.map((index) => 1 + index);
            if (gate !== null) {
              values.splice(early ? 0 : values.length, 0, FIRST_SLOW + gate);
            }
            for (const value of values) {
              nodes.push(node(Type.SetAdd, 1 + i, value));
            }
            nodes.push(node(Type.Pending, 1 + i, values.length));
          }
          nodes.push(node(Type.Array, STREAM, size));
          for (let i = 0; i < size; i++) {
            nodes.push(node(Type.ArrayAssign, STREAM, i, FIRST_PROMISE + i));
          }
          nodes.push(node(Type.Pending, STREAM, size), node(Type.Root, STREAM));
          for (let i = 0; i < size; i++) {
            nodes.push(node(Type.PromiseSuccess, FIRST_PROMISE + i, 1 + i));
          }
          const { list } = createPlugins();
          const payload = binary.createDeserializer({ plugins: list }).open<Promise<unknown>[]>();
          payload.push(Uint8Array.from(nodes.flat()));
          const received: { value: unknown; first: string }[] = [];
          function receive(value: unknown): void {
            received.push({ value, first: describeValue(value) });
          }
          for (const promise of (await payload.result).value) {
            promise.then(receive, () => {});
          }
          for (const gate of order) {
            await flush();
            payload.push(Uint8Array.from(node(Type.PromiseSuccess, FIRST_GATE + gate, MESSAGE)));
          }
          payload.end();
          await flush();
          expect(received).toHaveLength(size);
          for (const { value, first } of received) {
            expect(describeValue(value)).toBe(first);
          }
        },
      ),
      PARAMETERS,
    );
  });

  // The containers of a payload wait for different plugins. All of them end
  // with one object that is declared, filled and closed in later chunks.
  it('gives a plugin a payload whose parts were declared late', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            self: fc.boolean(),
            // Containers around it, so that a wait reaches it later.
            depth: fc.nat({ max: 2 }),
          }),
          { minLength: GATES, maxLength: GATES },
        ),
        // When each gate opens, among the steps that build the object.
        fc.shuffledSubarray(['gate0', 'gate1', 'gate2', 'late', 'late', 'late'], {
          minLength: 6,
        }),
        async (holders, steps) => {
          const { probes, release, list } = createPlugins();
          const session = binary.createDeserializer({ plugins: list });
          const payload = session.open<unknown>();
          const nodes = [...PRELUDE, ...createGates()];
          nodes.push(node(Type.Array, TARGET, GATES));
          for (let i = 0; i < GATES; i++) {
            const id = FIRST_KEY + i;
            const { self, depth } = holders[i];
            nodes.push(node(Type.Set, id), node(Type.SetAdd, id, FIRST_SLOW + i));
            if (self) {
              nodes.push(node(Type.SetAdd, id, OWNER));
            }
            nodes.push(node(Type.SetAdd, id, LATER), node(Type.Pending, id, self ? 3 : 2));
            let outer = id;
            for (let d = 1; d <= depth; d++) {
              const next = id + d * GATES;
              nodes.push(
                node(Type.Set, next),
                node(Type.SetAdd, next, outer),
                node(Type.Pending, next, 1),
              );
              outer = next;
            }
            nodes.push(node(Type.ArrayAssign, TARGET, i, outer));
          }
          nodes.push(
            node(Type.Pending, TARGET, GATES),
            node(Type.Plugin, OWNER, PROBE_TAG, TARGET),
            node(Type.Root, OWNER),
          );
          payload.result.catch(() => {});
          const late = [
            node(Type.Object, LATER),
            node(Type.ObjectAssign, LATER, KEYS, VALUES),
            node(Type.Pending, LATER, 1),
          ];
          try {
            payload.push(Uint8Array.from(nodes.flat()));
            await flush();
            for (const step of steps) {
              const bytes =
                step === 'late'
                  ? late.shift()!
                  : node(Type.PromiseSuccess, FIRST_GATE + Number(step.slice(4)), MESSAGE);
              payload.push(Uint8Array.from(bytes));
              await flush();
            }
          } catch {
            // A container took the object before it was declared, which fails
            // the payload.
          }
          release();
          await flush();
          await flush();
          for (const { before, after } of probes) {
            expect(after).toBe(before);
          }
        },
      ),
      // Few orders of the steps put the late object in the way of a wait.
      { ...PARAMETERS, numRuns: 1500 },
    );
  });

  it('decodes many streams that share one large value', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 100, max: 400 }),
        fc.integer({ min: 1000, max: 4000 }),
        // Whether the items point back at the array that holds them.
        fc.boolean(),
        // Whether each event also holds the root, which closes last.
        fc.boolean(),
        async (count, size, linked, rooted) => {
          const shared: unknown[] = [];
          for (let i = 0; i < size; i++) {
            shared.push(linked ? { shared } : {});
          }
          const root: unknown[] = [shared];
          for (let i = 0; i < count; i++) {
            const stream = createStream<unknown>();
            stream.next(rooted ? [shared, root] : [shared]);
            stream.return(i);
            root.push(stream);
          }
          const errors: unknown[] = [];
          const { value } = await decode<unknown[]>([await encode(root)], {
            onError(error) {
              errors.push(error);
            },
          });
          let complete = 0;
          function countEvent(event: unknown): void {
            const [items] = event as unknown[][];
            complete += items === value[0] && items.length === size ? 1 : 0;
          }
          for (const stream of value.slice(1)) {
            (stream as Stream<unknown>).on({ next: countEvent, throw() {}, return() {} });
          }
          await flush();
          expect(errors).toEqual([]);
          expect(complete).toBe(count);
        },
      ),
      { ...FUZZ_PARAMETERS, numRuns: 8 },
    );
  });

  it('decodes many values that wait on many slow ones', async () => {
    class Slow {
      name = 'slow';
    }
    let opened: (() => void)[] = [];
    const SlowPlugin = createPlugin<Slow, never, unknown>({
      tag: 'test/slow',
      test: (value) => value instanceof Slow,
      parse: {},
      serialize: () => '',
      deserialize: () => new Slow(),
      binary: {
        serialize: () => ({}),
        async deserialize() {
          await new Promise<void>((resolve) => {
            opened.push(resolve);
          });
          return new Slow();
        },
      },
    });
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 300, max: 400 }),
        fc.integer({ min: 1000, max: 1200 }),
        // Containers between each event and the shared value.
        fc.integer({ min: 0, max: 40 }),
        fc.boolean(),
        async (count, size, depth, rooted) => {
          opened = [];
          const slow: unknown[] = [];
          for (let i = 0; i < size; i++) {
            slow.push({ value: new Slow() });
          }
          let shared: unknown = slow;
          for (let i = 0; i < depth; i++) {
            shared = { shared };
          }
          const root: unknown[] = [shared];
          for (let i = 0; i < count; i++) {
            const stream = createStream<unknown>();
            stream.next(rooted ? [shared, root] : [shared]);
            stream.return(i);
            root.push(stream);
          }
          const bytes = await encode(root, { plugins: [SlowPlugin] });
          const errors: unknown[] = [];
          const decoded = decode<unknown[]>([bytes], {
            plugins: [SlowPlugin],
            onError(error) {
              errors.push(error);
            },
          });
          await flush();
          expect(opened).toHaveLength(size);
          // The slow values finish one at a time.
          for (const open of opened) {
            open();
            await flush();
          }
          const { value } = await decoded;
          let received = 0;
          function countEvent(event: unknown): void {
            received += (event as unknown[])[0] === value[0] ? 1 : 0;
          }
          for (const stream of value.slice(1)) {
            (stream as Stream<unknown>).on({ next: countEvent, throw() {}, return() {} });
          }
          expect(errors).toEqual([]);
          expect(received).toBe(count);
        },
      ),
      { ...FUZZ_PARAMETERS, numRuns: 5 },
    );
  });
});
