// oxlint-disable class-methods-use-this -- fast-check calls the methods of each command.
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as binary from '../../src/binary';
import {
  SerovalAbortedError,
  SerovalMalformedBinarySourceError,
  createStream,
  isStream,
} from '../../src';
import { FUZZ_PARAMETERS, isAdoptedValue } from './arbitraries';
import { settleWithin } from './helpers';
import { findDifference, valueArb } from './source';

// A model test of the binary deserializer session. A run serializes payloads
// at the same time with one `refs` map, then pushes their bytes in the order
// the serializer produced the chunks, with the payloads interleaved and the
// bytes cut at random inside a chunk. It also ends payloads, aborts them (also
// in the same tick as a push), aborts the session and reads `pending`. The
// model holds, per payload, how many bytes were pushed and whether it ended or
// aborted. After every command the real session must agree with it: `pending`
// is zero once a payload ended or aborted, it is at least the number of
// promises and streams of the decoded value that are still open, and at most
// what the open values can hold (the promises and streams that a spec puts
// inside them), every promise and stream settles to what its spec says (or to
// the abort reason), and no rejection goes unhandled. Right after a push the
// count can still include a promise whose value is being built, so only the
// bounds hold; once a payload has all its bytes and a tick has passed, it is
// exactly zero.

// A spec describes the value of a payload, because a stream can be read only
// once: `buildRoot` makes fresh promises and streams from it for each run.
// It holds plain data, promises, streams and arrays that hold them, so that a
// value can still be building when a promise settles with it. Async iterables
// are covered by the round-trip tests.
type SItem = { value: unknown } | { spec: SSpec } | { list: SItem[] };

type SSpec =
  | { kind: 'promise'; ok: boolean; value: SItem; delay: number }
  | { kind: 'stream'; items: SItem[]; ok: boolean; end: SItem; delay: number };

interface SRoot {
  fields: [string, number | { value: unknown }][];
  specs: SSpec[];
}

const POOL_SIZE = 3;

const delayArb = fc.constantFrom(-1, 0, 1);

// Native code adopts a promise or a thenable that a promise settles with.
function isAdopted(entry: SItem): boolean {
  if ('list' in entry) {
    return false;
  }
  return 'spec' in entry ? entry.spec.kind === 'promise' : isAdoptedValue(entry.value);
}

const { spec: specArb } = fc.letrec<{ item: SItem; spec: SSpec }>((tie) => ({
  item: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    valueArb.map((value) => ({ value })),
    tie('spec').map((spec) => ({ spec })),
    fc.array(tie('item'), { maxLength: 3 }).map((list) => ({ list })),
  ),
  spec: fc.oneof(
    fc.record({
      kind: fc.constant('promise' as const),
      ok: fc.boolean(),
      value: tie('item').filter((entry) => !isAdopted(entry)),
      delay: delayArb,
    }),
    fc.record({
      kind: fc.constant('stream' as const),
      items: fc.array(tie('item'), { maxLength: 3 }),
      ok: fc.boolean(),
      end: tie('item'),
      delay: delayArb,
    }),
  ),
}));

interface PayloadPlan {
  root: SRoot;
  // Indexes of the objects of the shared pool the payload refers to.
  pool: number[];
}

const planArb: fc.Arbitrary<PayloadPlan> = fc
  .tuple(
    fc.array(specArb, { minLength: 1, maxLength: 3 }),
    fc.array(
      fc.tuple(
        fc.string({ maxLength: 4 }),
        fc.oneof(
          fc.nat(),
          valueArb.map((value) => ({ value })),
        ),
      ),
      { maxLength: 3 },
    ),
    fc.uniqueArray(fc.nat(POOL_SIZE - 1), { maxLength: POOL_SIZE }),
  )
  .map(([specs, entries, pool]) => {
    const fields: SRoot['fields'] = [];
    const seen = new Set<string>();
    // Every payload has an async field, so there is always something to settle.
    fields.push(['async', 0]);
    seen.add('async');
    for (const [key, entry] of entries) {
      if (!seen.has(key) && key !== '__proto__') {
        seen.add(key);
        fields.push([key, typeof entry === 'number' ? entry % specs.length : entry]);
      }
    }
    return { root: { fields, specs }, pool };
  });

// What the model knows about a payload.
interface PayloadModel {
  total: number;
  pushed: number;
  ended: boolean;
  aborted: boolean;
  // Why it aborted, when it did.
  reason?: { value: unknown };
  // The chunks of the serializer, with the byte offset where each ends and its
  // place `g` in the order of every chunk of every payload. The payloads
  // share one `refs` map, so a chunk may refer to anything that an earlier
  // chunk of any payload introduced. Its bytes may only be pushed once every
  // chunk before it in that order was pushed.
  chunks: { end: number; g: number }[];
}

interface Model {
  payloads: PayloadModel[];
  sessionAborted: boolean;
}

interface Tracked {
  state: 'open' | 'ok' | 'err';
  value: unknown;
  actual: unknown;
  items: unknown[];
  end?: { ok: boolean; value: unknown };
}

interface Frozen {
  settled: Set<SSpec>;
  known: Set<SSpec>;
}

interface Walk {
  unsettled: number;
  seen: Set<SSpec>;
  // After an abort, the reason that it settled the open values with.
  abort: { value: unknown } | undefined;
  // What the payload held when it aborted. A promise that had not settled was
  // open, so the abort rejected it. So was a stream that the walk knew then.
  // A stream that was new may have got its events in the same tick.
  frozen: Frozen | undefined;
}

interface PayloadReal {
  bytes: Uint8Array;
  handle: binary.DeserializerPayload<Record<string, unknown>>;
  result: { state: 'open' | 'ok' | 'err'; value: unknown };
  root: SRoot;
  tracked: Map<SSpec, Tracked>;
  frozen?: Frozen;
  pool: Record<string, unknown>[];
}

interface Real {
  session: binary.Deserializer;
  payloads: PayloadReal[];
  // The decoded object for each pool entry, which every payload must share.
  shared: Map<object, unknown>;
  reported: unknown[];
}

function readTracked(real: PayloadReal, spec: SSpec, actual: unknown): Tracked | string {
  const known = real.tracked.get(spec);
  if (known) {
    return known.actual === actual ? known : 'a copy instead of a shared value';
  }
  const tracked: Tracked = { state: 'open', value: undefined, actual, items: [] };
  if (spec.kind === 'promise') {
    if (!(actual instanceof Promise)) {
      return 'not a promise';
    }
    actual.then(
      (value: unknown) => {
        tracked.state = 'ok';
        tracked.value = value;
      },
      (error: unknown) => {
        tracked.state = 'err';
        tracked.value = error;
      },
    );
  } else {
    if (!isStream(actual) || !('on' in actual)) {
      return 'not a stream';
    }
    actual.on({
      next(value) {
        tracked.items.push(value);
      },
      throw(value) {
        tracked.end = { ok: false, value };
      },
      return(value) {
        tracked.end = { ok: true, value };
      },
    });
  }
  real.tracked.set(spec, tracked);
  return tracked;
}

function checkItem(
  real: PayloadReal,
  actual: unknown,
  entry: SItem,
  path: string,
  walk: Walk,
): string | undefined {
  if ('list' in entry) {
    if (!Array.isArray(actual) || actual.length !== entry.list.length) {
      return `${path}: not an array of ${entry.list.length}`;
    }
    for (let i = 0; i < entry.list.length; i++) {
      const difference = checkItem(real, actual[i], entry.list[i], `${path}[${i}]`, walk);
      if (difference) {
        return difference;
      }
    }
    return undefined;
  }
  if (!('spec' in entry)) {
    return findDifference(actual, entry.value);
  }
  const { spec } = entry;
  const tracked = readTracked(real, spec, actual);
  if (typeof tracked === 'string') {
    return `${path}: ${tracked}`;
  }
  // A spec that two places share counts once.
  if (walk.seen.has(spec)) {
    return undefined;
  }
  walk.seen.add(spec);
  if (spec.kind === 'promise') {
    if (tracked.state === 'open') {
      walk.unsettled++;
      return undefined;
    }
    if (walk.abort) {
      if (tracked.state === 'err' && Object.is(tracked.value, walk.abort.value)) {
        return undefined;
      }
      if (!walk.frozen?.settled.has(spec)) {
        return `${path}: settled after the abort without its reason`;
      }
    }
    if ((tracked.state === 'ok') !== spec.ok) {
      return `${path}: ${tracked.state === 'ok' ? 'fulfilled' : 'rejected'} instead of ${spec.ok ? 'fulfilled' : 'rejected'}`;
    }
    return checkItem(real, tracked.value, spec.value, `${path}.then`, walk);
  }
  if (tracked.items.length > spec.items.length) {
    return `${path}: more events than the spec has`;
  }
  for (let i = 0; i < tracked.items.length; i++) {
    const difference = checkItem(real, tracked.items[i], spec.items[i], `${path}[${i}]`, walk);
    if (difference) {
      return difference;
    }
  }
  if (!tracked.end) {
    walk.unsettled++;
    return undefined;
  }
  if (walk.abort) {
    if (!tracked.end.ok && Object.is(tracked.end.value, walk.abort.value)) {
      return undefined;
    }
    if (walk.frozen?.known.has(spec) && !walk.frozen.settled.has(spec)) {
      return `${path}: ended after the abort without its reason`;
    }
  }
  if (tracked.end.ok !== spec.ok || tracked.items.length !== spec.items.length) {
    return `${path}: ended differently from the spec`;
  }
  return checkItem(real, tracked.end.value, spec.end, `${path}.end`, walk);
}

// Compares the decoded root against its spec as far as the bytes went, and
// counts the promises and streams in it that are still open.
function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    throw new Error('the decoded root is not an object');
  }
  return Object.fromEntries(Object.entries(value));
}

function walkRoot(
  state: PayloadModel,
  real: Real,
  payload: PayloadReal,
  actual: Record<string, unknown>,
): { unsettled: number; difference?: string } {
  const walk: Walk = {
    unsettled: 0,
    seen: new Set(),
    abort: state.aborted ? state.reason : undefined,
    frozen: payload.frozen,
  };
  const keys = Object.keys(actual).sort();
  const expected: string[] = [];
  for (const [key] of payload.root.fields) {
    expected.push(key);
  }
  expected.sort();
  if (keys.join('\0') !== expected.join('\0')) {
    return {
      unsettled: 0,
      difference: `keys ${JSON.stringify(keys)} instead of ${JSON.stringify(expected)}`,
    };
  }
  for (const [key, entry] of payload.root.fields) {
    const value = actual[key];
    let difference: string | undefined;
    if (typeof entry === 'number') {
      difference = checkItem(payload, value, { spec: payload.root.specs[entry] }, `$.${key}`, walk);
    } else {
      difference = findDifference(value, entry.value);
      if (!difference && typeof entry.value === 'object' && entry.value !== null) {
        const first = real.shared.get(entry.value);
        if (first === undefined) {
          real.shared.set(entry.value, value);
        } else if (first !== value) {
          difference = `$.${key}: a shared object decoded to a copy`;
        }
      }
    }
    if (difference) {
      return { unsettled: walk.unsettled, difference: `${key}: ${difference}` };
    }
  }
  return { unsettled: walk.unsettled };
}

function buildItem(entry: SItem, built: Map<SSpec, unknown>): unknown {
  if ('list' in entry) {
    const list: unknown[] = [];
    for (const child of entry.list) {
      list.push(buildItem(child, built));
    }
    return list;
  }
  return 'spec' in entry ? buildSpec(entry.spec, built) : entry.value;
}

// -1 settles before serialization starts. Others wait that many macrotasks.
async function wait(delay: number): Promise<void> {
  for (let i = 0; i < delay; i++) {
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  }
}

function buildSpec(spec: SSpec, built: Map<SSpec, unknown>): unknown {
  const existing = built.get(spec);
  if (existing !== undefined) {
    return existing;
  }
  let value: unknown;
  if (spec.kind === 'promise') {
    const settled = spec.ok
      ? Promise.resolve(buildItem(spec.value, built))
      : // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- A promise can reject with any value.
        Promise.reject(buildItem(spec.value, built));
    settled.catch(() => undefined);
    const promise = spec.delay < 0 ? settled : wait(spec.delay).then(async () => await settled);
    // The rejection is checked later. Mark it handled until then.
    promise.catch(() => undefined);
    value = promise;
  } else {
    const stream = createStream<unknown>();
    const { items, ok, end: endItem } = spec;
    function emit(): void {
      for (const entry of items) {
        stream.next(buildItem(entry, built));
      }
      const end = buildItem(endItem, built);
      if (ok) {
        stream.return(end);
      } else {
        stream.throw(end);
      }
    }
    if (spec.delay < 0) {
      emit();
    } else {
      setTimeout(emit, spec.delay);
    }
    value = stream;
  }
  built.set(spec, value);
  return value;
}

function buildRoot(root: SRoot): Record<string, unknown> {
  const built = new Map<SSpec, unknown>();
  const result: Record<string, unknown> = {};
  for (const [key, entry] of root.fields) {
    result[key] = typeof entry === 'number' ? buildSpec(root.specs[entry], built) : entry.value;
  }
  return result;
}

async function serializeInto(
  root: SRoot,
  refs: Map<unknown, number>,
  chunks: Uint8Array[],
  places: number[],
  produced: { count: number },
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    binary.serialize(buildRoot(root), {
      refs,
      onSerialize(chunk) {
        chunks.push(chunk.slice());
        places.push(produced.count++);
      },
      onDone: resolve,
      onError: reject,
    });
  });
}

// Serializes the payloads at the same time with one `refs` map, as a
// transport that streams them at once would. Returns the bytes of each and
// the order in which the chunks of all of them were produced.
async function encodeTogether(
  roots: SRoot[],
): Promise<{ bytes: Uint8Array; chunks: { end: number; g: number }[] }[]> {
  const refs = new Map<unknown, number>();
  const parts: Uint8Array[][] = [];
  const order: number[][] = [];
  const produced = { count: 0 };
  const done: Promise<void>[] = [];
  for (const root of roots) {
    const chunks: Uint8Array[] = [];
    const places: number[] = [];
    parts.push(chunks);
    order.push(places);
    done.push(serializeInto(root, refs, chunks, places, produced));
  }
  await settleWithin(Promise.all(done), 'serialize');
  const result: { bytes: Uint8Array; chunks: { end: number; g: number }[] }[] = [];
  for (const [index, chunks] of parts.entries()) {
    let length = 0;
    const ends: { end: number; g: number }[] = [];
    for (const [k, chunk] of chunks.entries()) {
      length += chunk.length;
      ends.push({ end: length, g: order[index][k] });
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    result.push({ bytes, chunks: ends });
  }
  return result;
}

async function flush(): Promise<void> {
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
}

// The first chunk of a payload that is not in yet.
function firstOpenChunk(state: PayloadModel): { end: number; g: number } | undefined {
  for (const chunk of state.chunks) {
    if (chunk.end > state.pushed) {
      return chunk;
    }
  }
  return undefined;
}

// How many bytes of the payload can be pushed now: whole chunks, up to one
// that follows a chunk of another payload that is not in yet.
function pushable(model: Model, index: number): number {
  const state = model.payloads[index];
  let position = state.pushed;
  for (const chunk of state.chunks) {
    if (chunk.end <= position) {
      continue;
    }
    for (const [other, otherState] of model.payloads.entries()) {
      const open = other === index || otherState.aborted ? undefined : firstOpenChunk(otherState);
      if (open && open.g < chunk.g) {
        return position - state.pushed;
      }
    }
    position = chunk.end;
  }
  return position - state.pushed;
}

// A payload that stops before its last byte leaves chunks out that later
// chunks of the other payloads may refer to.
function canStopEarly(model: Model, index: number): boolean {
  const state = model.payloads[index];
  const open = firstOpenChunk(state);
  if (!open || state.aborted) {
    return true;
  }
  for (const [other, otherState] of model.payloads.entries()) {
    const later = other === index || otherState.aborted ? undefined : firstOpenChunk(otherState);
    if (later) {
      for (const chunk of otherState.chunks) {
        if (chunk.end > otherState.pushed && chunk.g > open.g) {
          return false;
        }
      }
    }
  }
  return true;
}

// Right after a push, before any promise had a tick to settle, `pending` still
// counts every promise and stream that the walk saw open. That includes a
// promise whose settle node is in, but whose value is still being built.
function checkPendingCoversOpen(model: Model, real: Real): void {
  for (let i = 0; i < model.payloads.length; i++) {
    const state = model.payloads[i];
    if (state.aborted || state.ended) {
      continue;
    }
    let open = 0;
    for (const [spec, tracked] of real.payloads[i].tracked) {
      if (spec.kind === 'promise' ? tracked.state === 'open' : !tracked.end) {
        open++;
      }
    }
    expect(
      real.payloads[i].handle.pending,
      `payload ${i} pending right after a push`,
    ).toBeGreaterThanOrEqual(open);
  }
}

// Every payload and the session agree with the model.
async function checkAll(model: Model, real: Real): Promise<void> {
  await flush();
  let live = 0;
  for (let i = 0; i < model.payloads.length; i++) {
    const state = model.payloads[i];
    const payload = real.payloads[i];
    const pending = payload.handle.pending;
    const label = `payload ${i}`;
    if (state.aborted || state.ended) {
      expect(pending, `${label} pending after it stopped`).toBe(0);
    } else {
      live += pending;
    }
    if (state.pushed === 0) {
      expect(pending, `${label} pending before any byte`).toBe(0);
    }
    if (state.pushed === state.total && !state.aborted) {
      expect(payload.result.state, `${label} result`).toBe('ok');
      expect(pending, `${label} pending with every byte pushed`).toBe(0);
    }
    if (payload.result.state === 'err') {
      // Nothing but an abort rejects the result.
      expect(state.aborted, `${label} rejected without an abort`).toBe(true);
      expect(payload.result.value).toBe(state.reason?.value);
    }
  }
  expect(real.session.pending, 'session pending').toBe(live);
  expect(real.reported, 'errors reported to onError').toEqual([]);
}

// The most open promises and streams that a payload can hold: each open value
// that the walk saw, and what its spec says is inside it.
function countWithinOpen(payload: PayloadReal): number {
  const seen = new Set<SSpec>();
  function countItem(entry: SItem): number {
    if ('list' in entry) {
      let count = 0;
      for (const child of entry.list) {
        count += countItem(child);
      }
      return count;
    }
    return 'spec' in entry ? countSpec(entry.spec) : 0;
  }
  function countSpec(spec: SSpec): number {
    if (seen.has(spec)) {
      return 0;
    }
    seen.add(spec);
    const tracked = payload.tracked.get(spec);
    const settled = tracked && (spec.kind === 'promise' ? tracked.state !== 'open' : tracked.end);
    let count = settled ? 0 : 1;
    if (spec.kind === 'promise') {
      count += countItem(spec.value);
    } else {
      for (const entry of spec.items) {
        count += countItem(entry);
      }
      count += countItem(spec.end);
    }
    return count;
  }
  let total = 0;
  for (const [spec, tracked] of payload.tracked) {
    if (spec.kind === 'promise' ? tracked.state === 'open' : !tracked.end) {
      total += countSpec(spec);
    }
  }
  return total;
}

// Reads every promise and stream reachable from the decoded value and checks
// it against the spec and against `pending`.
async function observe(model: Model, real: Real, index: number): Promise<void> {
  await flush();
  const state = model.payloads[index];
  const payload = real.payloads[index];
  if (payload.result.state !== 'ok') {
    return;
  }
  // A new observer learns what its promise holds a tick later, and what it
  // finds may hold more promises. Walk until no observer is new.
  let known: number;
  let walked: ReturnType<typeof walkRoot>;
  do {
    known = payload.tracked.size;
    walked = walkRoot(state, real, payload, asRecord(payload.result.value));
    await flush();
  } while (payload.tracked.size !== known);
  const { unsettled, difference } = walked;
  if (difference) {
    throw new Error(`payload ${index} differs from its spec at ${difference}`);
  }
  if (state.aborted || state.ended || state.pushed === state.total) {
    expect(unsettled, `payload ${index} open values after it stopped`).toBe(0);
  } else {
    // The payload may hold open values that the decoded value does not reach
    // yet, such as a stream whose promise is still settling. Those sit inside
    // an open value, so `pending` cannot exceed what the open values hold.
    expect(unsettled, `payload ${index} open values`).toBeLessThanOrEqual(payload.handle.pending);
    expect(
      payload.handle.pending,
      `payload ${index} pending above its open values`,
    ).toBeLessThanOrEqual(countWithinOpen(payload));
  }
}

function abortPayload(state: PayloadModel, reason: unknown): void {
  if (state.aborted) {
    return;
  }
  state.aborted = true;
  state.reason = { value: reason };
}

// Notes which promises and streams have settled, as the payload aborts.
function freezePayload(payload: PayloadReal): void {
  if (payload.frozen) {
    return;
  }
  const frozen: Frozen = { settled: new Set(), known: new Set() };
  for (const [spec, tracked] of payload.tracked) {
    frozen.known.add(spec);
    if (spec.kind === 'promise' ? tracked.state !== 'open' : tracked.end) {
      frozen.settled.add(spec);
    }
  }
  payload.frozen = frozen;
}

// `unsure` is set when bytes were pushed in the same tick as the abort. The
// root is decoded a tick after its last byte, so it may still be open then,
// even when every byte is in.
async function expectResultAfterAbort(
  state: PayloadModel,
  payload: PayloadReal,
  before: 'open' | 'ok' | 'err',
  unsure = false,
): Promise<void> {
  await flush();
  if (before !== 'open') {
    // A result that settled stays as it was.
    expect(payload.result.state).toBe(before);
  } else if (!unsure && state.pushed === state.total) {
    expect(payload.result.state).toBe('ok');
  } else if (!(unsure && payload.result.state === 'ok')) {
    expect(payload.result.state).toBe('err');
    expect(payload.result.value).toBe(state.reason?.value);
  }
}

type SessionCommand = fc.AsyncCommand<Model, Real>;

class Push implements SessionCommand {
  // A size of 0 pushes up to the next end of a chunk of the serializer, and
  // a negative size pushes every byte that is left.
  // A watched push reads the decoded value first, then checks that `pending`
  // right after the push holds no more than the open values can.
  constructor(
    private readonly index: number,
    private readonly size: number,
    private readonly watch = false,
  ) {}

  check(model: Model): boolean {
    const state = model.payloads[this.index % model.payloads.length];
    if (state.aborted) {
      return true;
    }
    return !state.ended && pushable(model, this.index % model.payloads.length) > 0;
  }

  async run(model: Model, real: Real): Promise<void> {
    const index = this.index % model.payloads.length;
    const state = model.payloads[index];
    const payload = real.payloads[index];
    if (state.aborted) {
      // Bytes after an abort are dropped without an error.
      payload.handle.push(payload.bytes.slice(state.pushed, state.pushed + (this.size % 7) + 1));
    } else {
      if (this.watch) {
        await observe(model, real, index);
      }
      const watched = this.watch && payload.result.state === 'ok';
      // Counted before the push, which settles some of the open values.
      const bound = watched ? countWithinOpen(payload) : 0;
      const limit = pushable(model, index);
      let size = this.size % (limit + 1);
      if (this.size < 0) {
        size = limit;
      } else if (this.size === 0) {
        // Up to the end of the next chunk.
        size = firstOpenChunk(state)!.end - state.pushed;
      }
      payload.handle.push(payload.bytes.slice(state.pushed, state.pushed + size));
      state.pushed += size;
      checkPendingCoversOpen(model, real);
      if (watched) {
        // Whatever the push introduced sits inside a value that was open.
        expect(
          payload.handle.pending,
          `payload ${index} pending right after a push`,
        ).toBeLessThanOrEqual(bound);
      }
    }
    await checkAll(model, real);
  }

  toString(): string {
    return `push(${this.index}, ${this.size}${this.watch ? ', watched' : ''})`;
  }
}

class End implements SessionCommand {
  constructor(private readonly index: number) {}

  check(model: Model): boolean {
    const state = model.payloads[this.index % model.payloads.length];
    return (
      state.ended ||
      state.aborted ||
      state.pushed === state.total ||
      canStopEarly(model, this.index % model.payloads.length)
    );
  }

  async run(model: Model, real: Real): Promise<void> {
    const index = this.index % model.payloads.length;
    const state = model.payloads[index];
    const payload = real.payloads[index];
    // Read what settled, so that the abort is checked against it.
    await observe(model, real, index);
    const before = payload.result.state;
    if (state.aborted || state.ended) {
      payload.handle.end();
    } else if (state.pushed === state.total) {
      payload.handle.end();
      state.ended = true;
    } else {
      let thrown: unknown;
      freezePayload(payload);
      try {
        payload.handle.end();
      } catch (error) {
        thrown = error;
      }
      expect(thrown, 'end of an incomplete payload').toBeInstanceOf(
        SerovalMalformedBinarySourceError,
      );
      abortPayload(state, thrown);
      await expectResultAfterAbort(state, payload, before);
    }
    await checkAll(model, real);
  }

  toString(): string {
    return `end(${this.index})`;
  }
}

class PushAfterEnd implements SessionCommand {
  constructor(
    private readonly index: number,
    private readonly byte: number,
  ) {}

  check(model: Model): boolean {
    const state = model.payloads[this.index % model.payloads.length];
    return state.ended && !state.aborted;
  }

  async run(model: Model, real: Real): Promise<void> {
    const index = this.index % model.payloads.length;
    const state = model.payloads[index];
    const payload = real.payloads[index];
    await observe(model, real, index);
    freezePayload(payload);
    let thrown: unknown;
    try {
      payload.handle.push(new Uint8Array([this.byte]));
    } catch (error) {
      thrown = error;
    }
    // Bytes after the end are malformed, and abort the payload.
    expect(thrown, 'push after the end').toBeInstanceOf(SerovalMalformedBinarySourceError);
    abortPayload(state, thrown);
    // Everything had settled, so the result stays what it was.
    await expectResultAfterAbort(state, payload, 'ok');
    await checkAll(model, real);
  }

  toString(): string {
    return `pushAfterEnd(${this.index})`;
  }
}

class Abort implements SessionCommand {
  // A size that is not 0 pushes that many bytes in the same tick (all that
  // are left for a negative one), so the abort finds promises whose values
  // are still being built.
  constructor(
    private readonly index: number,
    private readonly size: number,
  ) {}

  check(model: Model): boolean {
    const index = this.index % model.payloads.length;
    return (
      model.payloads[index].pushed === model.payloads[index].total || canStopEarly(model, index)
    );
  }

  async run(model: Model, real: Real): Promise<void> {
    const index = this.index % model.payloads.length;
    const state = model.payloads[index];
    const payload = real.payloads[index];
    await observe(model, real, index);
    const before = payload.result.state;
    const reason = new Error(`stopped ${index}`);
    let unsure = false;
    const limit = pushable(model, index);
    if (this.size !== 0 && !state.aborted && !state.ended && limit > 0) {
      const size = this.size < 0 ? limit : this.size % (limit + 1);
      payload.handle.push(payload.bytes.slice(state.pushed, state.pushed + size));
      state.pushed += size;
      unsure = true;
    }
    freezePayload(payload);
    payload.handle.abort(reason);
    abortPayload(state, reason);
    await expectResultAfterAbort(state, payload, before, unsure);
    // Once aborted, the first reason stays.
    payload.handle.abort(new Error('again'));
    await observe(model, real, index);
    await checkAll(model, real);
  }

  toString(): string {
    return `abort(${this.index}, ${this.size})`;
  }
}

class AbortSession implements SessionCommand {
  check(): boolean {
    return true;
  }

  async run(model: Model, real: Real): Promise<void> {
    const before: ('open' | 'ok' | 'err')[] = [];
    for (let i = 0; i < real.payloads.length; i++) {
      await observe(model, real, i);
      before.push(real.payloads[i].result.state);
    }
    const reason = new Error('session stopped');
    for (const payload of real.payloads) {
      freezePayload(payload);
    }
    real.session.abort(reason);
    model.sessionAborted = true;
    for (let i = 0; i < model.payloads.length; i++) {
      const state = model.payloads[i];
      // A payload that ended is already forgotten.
      if (!state.ended && !state.aborted) {
        abortPayload(state, reason);
        await expectResultAfterAbort(state, real.payloads[i], before[i]);
      }
    }
    for (let i = 0; i < real.payloads.length; i++) {
      await observe(model, real, i);
    }
    expect(() => real.session.open()).toThrow(SerovalAbortedError);
    expect(real.session.pending).toBe(0);
    real.session.abort(new Error('again'));
    await checkAll(model, real);
  }

  toString(): string {
    return 'abortSession()';
  }
}

class Observe implements SessionCommand {
  constructor(private readonly index: number) {}

  check(): boolean {
    return true;
  }

  async run(model: Model, real: Real): Promise<void> {
    await observe(model, real, this.index % model.payloads.length);
    await checkAll(model, real);
  }

  toString(): string {
    return `observe(${this.index})`;
  }
}

const commandsArb = fc.commands<Model, Real, false>(
  [
    fc.tuple(fc.nat(), fc.nat(60)).map(([index, size]) => new Push(index, size)),
    fc.nat().map((index) => new Push(index, 0)),
    fc.tuple(fc.nat(), fc.nat(60)).map(([index, size]) => new Push(index, size, true)),
    fc.nat().map((index) => new Push(index, 0, true)),
    fc.nat().map((index) => new Push(index, -1)),
    fc.tuple(fc.nat(), fc.nat(400)).map(([index, size]) => new Push(index, size)),
    fc.nat().map((index) => new End(index)),
    fc
      .tuple(fc.nat(), fc.constantFrom(0, 0, 1, 20, 200, -1, -1))
      .map(([index, size]) => new Abort(index, size)),
    fc.tuple(fc.nat(), fc.nat(255)).map(([index, byte]) => new PushAfterEnd(index, byte)),
    fc.constant(new AbortSession()),
    fc.nat().map((index) => new Observe(index)),
    fc.nat().map((index) => new Observe(index)),
  ],
  { maxCommands: 40 },
);

let unhandled: unknown[] = [];

function recordUnhandled(reason: unknown): void {
  unhandled.push(reason);
}

beforeAll(() => {
  process.on('unhandledRejection', recordUnhandled);
});

afterAll(() => {
  process.off('unhandledRejection', recordUnhandled);
});

async function createSetup(plans: PayloadPlan[]): Promise<{ model: Model; real: Real }> {
  const pool: Record<string, unknown>[] = [];
  for (let i = 0; i < POOL_SIZE; i++) {
    pool.push({ pool: i });
  }
  const reported: unknown[] = [];
  const session = binary.createDeserializer({
    onError(error) {
      reported.push(error);
    },
  });
  const model: Model = { payloads: [], sessionAborted: false };
  const real: Real = { session, payloads: [], shared: new Map(), reported };
  const roots: SRoot[] = [];
  for (const plan of plans) {
    const fields = plan.root.fields.slice();
    for (const slot of plan.pool) {
      fields.push([`$pool${slot}`, { value: pool[slot] }]);
    }
    roots.push({ fields, specs: plan.root.specs });
  }
  const encoded = await encodeTogether(roots);
  for (const [index, { bytes, chunks }] of encoded.entries()) {
    model.payloads.push({
      total: bytes.length,
      pushed: 0,
      ended: false,
      aborted: false,
      chunks,
    });
    const result: PayloadReal['result'] = { state: 'open', value: undefined };
    const handle = session.open<Record<string, unknown>>();
    handle.result.then(
      (decoded) => {
        result.state = 'ok';
        result.value = decoded.value;
      },
      (error: unknown) => {
        result.state = 'err';
        result.value = error;
      },
    );
    real.payloads.push({ bytes, handle, result, root: roots[index], tracked: new Map(), pool });
  }
  return { model, real };
}

describe('binary session model', () => {
  it('matches the model for any sequence of pushes, ends and aborts', async () => {
    unhandled = [];
    await fc.assert(
      fc.asyncProperty(
        fc.array(planArb, { minLength: 1, maxLength: 3 }),
        commandsArb,
        async (plans, commands) => {
          const setup = await settleWithin(createSetup(plans), 'setup');
          await fc.asyncModelRun(() => setup, commands);
          // Then every payload that is still whole gets the rest of its bytes,
          // in the order the serializer produced them, and ends.
          // The payloads take turns, because one waits for chunks of another.
          for (let moved = true; moved;) {
            moved = false;
            for (let index = 0; index < setup.model.payloads.length; index++) {
              const state = setup.model.payloads[index];
              if (!state.aborted && !state.ended && pushable(setup.model, index) > 0) {
                await new Push(index, -1).run(setup.model, setup.real);
                moved = true;
              }
            }
          }
          for (let index = 0; index < setup.model.payloads.length; index++) {
            for (const command of [
              new Observe(index),
              new End(index),
              new PushAfterEnd(index, 7),
            ]) {
              if (command.check(setup.model)) {
                await command.run(setup.model, setup.real);
              }
            }
          }
          // Let rejections that nothing handles reach `unhandledRejection`.
          await flush();
          if (unhandled.length > 0) {
            throw new Error(`left an unhandled rejection: ${String(unhandled[0])}`, {
              cause: unhandled[0],
            });
          }
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});
