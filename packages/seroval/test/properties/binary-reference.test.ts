import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import * as binary from '../../src/binary';
import { createReference } from '../../src';
import { FUZZ_PARAMETERS } from './arbitraries';

// The binary decoder must never call a function registered with
// `createReference`, and a decoded promise must never settle with a value
// that calls one when a consumer adopts it.
//
// Random bytes almost always hold a malformed node early, which aborts the
// payload before any interleaving happens. So the payloads come from a model
// of the decoder state: most ops are valid for that state (declare, assign,
// close, settle, root), a few are not (a forward reference, a wrong count, a
// second Pending). Ops go out as several payloads of one session, cut into
// chunks with a macrotask between them, so a later chunk or payload can change
// a value an earlier one settled a promise with.

const REFERENCE_KEY = 'fuzz:binary-reference';
let referenceCalls = 0;
createReference(REFERENCE_KEY, (resolve: (value: unknown) => void) => {
  referenceCalls++;
  resolve('called');
});

// Ids below ID_COUNT are for containers and promises. The strings and the
// reference sit at fixed ids that the first payload declares.
const ID_COUNT = 6;
const THEN = 20;
const KEY = 21;
const NAME = 22;
const REFERENCE = 23;

type Op =
  | { kind: 'object' | 'null' | 'promise' | 'root'; id: number }
  | { kind: 'success' | 'failure'; id: number; value: number }
  | { kind: 'assign'; id: number; key: number; value: number }
  | { kind: 'pending'; id: number; amount: number };

interface Model {
  // Containers whose Pending node has not been sent, with the assignments sent.
  open: Map<number, number>;
  closed: Set<number>;
  promises: Set<number>;
  settled: Set<number>;
  // Set once the current payload has its Root node.
  rooted: boolean;
}

// Op kinds 0 to 9, as `chooseOp` reads them, with valid ones repeated.
const KINDS = [0, 1, 2, 2, 3, 3, 3, 4, 5, 5, 5, 6, 6, 7, 8, 9];

function pick<T>(items: T[], choice: number): T | undefined {
  return items.length === 0 ? undefined : items[choice % items.length];
}

function freeIds(model: Model): number[] {
  const free: number[] = [];
  for (let id = 0; id < ID_COUNT; id++) {
    if (!model.open.has(id) && !model.closed.has(id) && !model.promises.has(id)) {
      free.push(id);
    }
  }
  return free;
}

// Turns one choice into an op that fits the model, and updates the model.
function chooseOp(model: Model, choice: number): Op | undefined {
  // Valid ops are weighted up: one invalid op aborts the whole payload.
  const kind = KINDS[choice % KINDS.length];
  const rest = Math.floor(choice / KINDS.length);
  const declared = [...model.open.keys(), ...model.closed, ...model.promises, REFERENCE];
  const open = [...model.open.keys()];
  switch (kind) {
    case 0:
    case 1: {
      const id = pick(freeIds(model), rest);
      if (id === undefined) {
        return undefined;
      }
      model.open.set(id, 0);
      return { kind: kind === 0 ? 'object' : 'null', id };
    }
    case 2: {
      const id = pick(freeIds(model), rest);
      if (id === undefined) {
        return undefined;
      }
      model.promises.add(id);
      return { kind: 'promise', id };
    }
    case 3:
    case 4: {
      const id = pick(open, rest);
      if (id === undefined) {
        return undefined;
      }
      model.open.set(id, (model.open.get(id) ?? 0) + 1);
      const value = pick(declared, Math.floor(rest / 7)) ?? REFERENCE;
      return { kind: 'assign', id, key: kind === 3 ? THEN : KEY, value };
    }
    case 5: {
      const id = pick(open, rest);
      if (id === undefined) {
        return undefined;
      }
      const amount = model.open.get(id) ?? 0;
      model.open.delete(id);
      model.closed.add(id);
      return { kind: 'pending', id, amount };
    }
    case 6: {
      const id = pick(
        [...model.promises].filter((promise) => !model.settled.has(promise)),
        rest,
      );
      if (id === undefined) {
        return undefined;
      }
      model.settled.add(id);
      const value = pick(declared, Math.floor(rest / 7)) ?? REFERENCE;
      return { kind: rest % 2 === 0 ? 'success' : 'failure', id, value };
    }
    case 7: {
      const id = pick(declared, rest);
      if (id === undefined || model.rooted) {
        return undefined;
      }
      model.rooted = true;
      return { kind: 'root', id };
    }
    case 8: {
      // An assignment that names an id nobody declared yet. It fails, but the
      // container still counts it.
      const id = pick(open, rest);
      const value = pick(freeIds(model), Math.floor(rest / 7));
      if (id === undefined || value === undefined) {
        return undefined;
      }
      model.open.set(id, (model.open.get(id) ?? 0) + 1);
      return { kind: 'assign', id, key: KEY, value };
    }
    default: {
      // A Pending node with a count that may be wrong, for any container.
      const id = pick([...open, ...model.closed], rest);
      if (id === undefined) {
        return undefined;
      }
      model.open.delete(id);
      model.closed.add(id);
      return { kind: 'pending', id, amount: Math.floor(rest / 7) % 3 };
    }
  }
}

const TAGS = { object: 18, null: 19, promise: 31, root: 1, success: 32, failure: 33 } as const;

function writeU32(bytes: number[], value: number): void {
  bytes.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
}

function writeString(bytes: number[], id: number, value: string): void {
  const encoded = new TextEncoder().encode(value);
  bytes.push(4);
  writeU32(bytes, id);
  writeU32(bytes, encoded.length);
  for (const byte of encoded) {
    bytes.push(byte);
  }
}

function encodeOp(bytes: number[], op: Op): void {
  switch (op.kind) {
    case 'object':
    case 'null':
    case 'promise':
    case 'root':
      bytes.push(TAGS[op.kind]);
      writeU32(bytes, op.id);
      break;
    case 'success':
    case 'failure':
      bytes.push(TAGS[op.kind]);
      writeU32(bytes, op.id);
      writeU32(bytes, op.value);
      break;
    case 'assign':
      bytes.push(7);
      writeU32(bytes, op.id);
      writeU32(bytes, op.key);
      writeU32(bytes, op.value);
      break;
    case 'pending':
      bytes.push(38);
      writeU32(bytes, op.id);
      writeU32(bytes, op.amount);
      break;
  }
}

function writePrelude(bytes: number[]): void {
  writeString(bytes, THEN, 'then');
  writeString(bytes, KEY, 'k');
  writeString(bytes, NAME, REFERENCE_KEY);
  bytes.push(40);
  writeU32(bytes, REFERENCE);
  writeU32(bytes, NAME);
}

// A session is a list of payloads, a payload a list of chunks, and a chunk a
// list of choices.
const choiceArb = fc.nat({ max: 10_000 });
const chunkArb = fc.array(choiceArb, { minLength: 1, maxLength: 4 });
const payloadArb = fc.array(chunkArb, { minLength: 1, maxLength: 4 });
const sessionArb = fc.array(payloadArb, { minLength: 1, maxLength: 3 });

async function waitTurn(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

// An async function that returns what a decoded promise gave adopts it, and
// runs its `then` if it is a thenable. Other decoded values may hold the
// reference under `then` as plain data, and adopting those is up to the
// consumer, so only promises are adopted.
async function adopt(value: unknown): Promise<unknown> {
  if (!(value instanceof Promise)) {
    return undefined;
  }
  const settled: unknown = await value;
  return settled;
}

async function runSession(session: number[][][]): Promise<void> {
  const model: Model = {
    open: new Map(),
    closed: new Set(),
    promises: new Set(),
    settled: new Set(),
    rooted: false,
  };
  const deserializer = binary.createDeserializer({ onError() {} });
  const adoptions: Promise<unknown>[] = [];
  for (let p = 0; p < session.length; p++) {
    model.rooted = false;
    const payload = deserializer.open<unknown>({ onError() {} });
    // A rejection is expected and checked by nothing: mark it handled now,
    // not at the end of the session, so it never counts as unhandled.
    adoptions.push(
      payload.result
        .then(async (result) => await adopt(result.value))
        .catch(() => undefined),
    );
    const chunks = session[p];
    for (let c = 0; c < chunks.length; c++) {
      const bytes: number[] = [];
      if (c === 0) {
        bytes.push(0, 1);
        if (p === 0) {
          writePrelude(bytes);
        }
      }
      for (const choice of chunks[c]) {
        const op = chooseOp(model, choice);
        if (op) {
          encodeOp(bytes, op);
        }
      }
      try {
        payload.push(Uint8Array.from(bytes));
      } catch {
        // A malformed payload aborts. The session goes on with the next one.
      }
      await waitTurn();
    }
  }
  for (let i = 0; i < 3; i++) {
    await waitTurn();
  }
  deserializer.abort(new Error('done'));
  for (const adoption of adoptions) {
    await adoption.catch(() => undefined);
  }
  await waitTurn();
}

describe('binary references', () => {
  it('never calls a registered function, even when a consumer adopts a decoded promise', async () => {
    await fc.assert(
      fc.asyncProperty(sessionArb, async (session) => {
        referenceCalls = 0;
        await runSession(session);
        expect(referenceCalls).toBe(0);
      }),
      FUZZ_PARAMETERS,
    );
  });
});
