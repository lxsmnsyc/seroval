// oxlint-disable no-unsafe-type-assertion -- The helpers build and walk values of every type.
import fc from 'fast-check';
import { SerovalError, isStream } from 'seroval';
import { SerovalTransportError } from '../../src';

export { FUZZ_PARAMETERS, NUM_RUNS } from '../../../seroval/test/properties/arbitraries';

/** How long one run may take before it counts as hung, with room for a loaded machine. */
const SETTLE_TIMEOUT = Number(process.env.SETTLE_TIMEOUT) || 10_000;

/** Rejects if `promise` does not settle in time, so a hang fails the property. */
export async function settleWithin<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} did not settle`));
    }, SETTLE_TIMEOUT);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Waits one macrotask. */
export async function tick(): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

/** Whether an untrusted decoder may fail with `error`: seroval's or the transport's own. */
export function isExpectedError(error: unknown): boolean {
  return error instanceof SerovalTransportError || error instanceof SerovalError;
}

/** Throws unless `error` is one of the errors a decoder may fail with. */
export function expectDecoderError(error: unknown): void {
  if (!isExpectedError(error)) {
    const name = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    throw new Error(`the decoder failed with an unexpected error, ${name}`);
  }
}

/** Joins the byte arrays into one. */
export function concat(parts: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) {
    length += part.length;
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

/**
 * Where to cut a byte stream into chunks, as fractions of its length. A
 * network may split the stream anywhere, including inside a header.
 */
export const cutsArb = fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { maxLength: 8 });

/** Cuts `bytes` at the fractions `cuts`. With `empties`, an empty chunk follows each chunk. */
export function split(bytes: Uint8Array, cuts: number[], empties = false): Uint8Array[] {
  const offsets: number[] = [];
  for (const cut of cuts) {
    offsets.push(Math.floor(cut * bytes.length));
  }
  offsets.sort((a, b) => a - b);
  offsets.push(bytes.length);
  const chunks: Uint8Array[] = [];
  let start = 0;
  for (const offset of offsets) {
    if (offset > start || empties) {
      chunks.push(bytes.slice(start, offset));
      if (empties) {
        chunks.push(new Uint8Array(0));
      }
      start = offset;
    }
  }
  return chunks;
}

export type ByteMutation =
  | { kind: 'set'; at: number; byte: number }
  | { kind: 'insert'; at: number; bytes: Uint8Array }
  | { kind: 'delete'; at: number; length: number }
  | { kind: 'duplicate'; at: number; length: number; to: number }
  | { kind: 'truncate'; at: number };

// Bytes that decode as extreme sizes, counts and tags.
const hostileByteArb = fc.oneof(
  fc.integer({ min: 0, max: 255 }),
  fc.constantFrom(0x00, 0x01, 0x3b, 0x78, 0x7f, 0x80, 0xff),
);

const positionArb = fc.double({ min: 0, max: 1, noNaN: true });

const byteMutationArb: fc.Arbitrary<ByteMutation> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('set' as const),
      at: positionArb,
      byte: hostileByteArb,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('insert' as const),
      at: positionArb,
      bytes: fc.uint8Array({ minLength: 1, maxLength: 8 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('delete' as const),
      at: positionArb,
      length: fc.integer({ min: 1, max: 8 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('duplicate' as const),
      at: positionArb,
      length: fc.integer({ min: 1, max: 32 }),
      to: positionArb,
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('truncate' as const), at: positionArb }) },
);

export const byteMutationsArb = fc.array(byteMutationArb, { minLength: 1, maxLength: 6 });

/** Changes, adds, removes, repeats or cuts off bytes of `source`. */
export function mutateBytes(source: Uint8Array, mutations: ByteMutation[]): Uint8Array {
  let bytes = source;
  for (const mutation of mutations) {
    const at = Math.floor(mutation.at * bytes.length);
    switch (mutation.kind) {
      case 'set':
        if (at < bytes.length) {
          bytes = bytes.slice();
          bytes[at] = mutation.byte;
        }
        break;
      case 'insert':
        bytes = concat([bytes.subarray(0, at), mutation.bytes, bytes.subarray(at)]);
        break;
      case 'delete':
        bytes = concat([bytes.subarray(0, at), bytes.subarray(at + mutation.length)]);
        break;
      case 'duplicate': {
        const run = bytes.slice(at, at + mutation.length);
        const to = Math.floor(mutation.to * bytes.length);
        bytes = concat([bytes.subarray(0, to), run, bytes.subarray(to)]);
        break;
      }
      default:
        bytes = bytes.slice(0, at);
    }
  }
  return bytes;
}

const hostileJSONArb: fc.Arbitrary<unknown> = fc.oneof(
  fc.constantFrom(
    null,
    true,
    false,
    0,
    -1,
    1,
    1.5,
    2 ** 31,
    2 ** 53,
    1e308,
    '',
    '__proto__',
    'constructor',
    'then',
    [],
    {},
  ),
  fc.integer(),
  fc.string({ maxLength: 8 }),
  fc.jsonValue({ maxDepth: 2 }),
);

export type JSONMutation =
  | { kind: 'replace'; at: number; value: unknown }
  | { kind: 'remove'; at: number }
  | { kind: 'wrap'; at: number };

export const jsonMutationsArb = fc.array(
  fc.oneof(
    fc.record({
      kind: fc.constant('replace' as const),
      at: positionArb,
      value: hostileJSONArb,
    }),
    fc.record({ kind: fc.constant('remove' as const), at: positionArb }),
    fc.record({ kind: fc.constant('wrap' as const), at: positionArb }),
  ),
  { minLength: 1, maxLength: 4 },
);

interface Slot {
  parent: unknown[] | Record<string, unknown> | undefined;
  key: string | number;
  value: unknown;
}

function collectSlots(
  value: unknown,
  parent: Slot['parent'],
  key: string | number,
  slots: Slot[],
): void {
  slots.push({ parent, key, value });
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      collectSlots(value[i], value, i, slots);
    }
  } else if (typeof value === 'object' && value !== null) {
    for (const name of Object.keys(value)) {
      collectSlots(Reflect.get(value, name), value as Record<string, unknown>, name, slots);
    }
  }
}

/** Replaces, removes or wraps nodes of a JSON value, on a copy. */
export function mutateJSON(source: unknown, mutations: JSONMutation[]): unknown {
  let root = JSON.parse(JSON.stringify(source)) as unknown;
  for (const mutation of mutations) {
    const slots: Slot[] = [];
    collectSlots(root, undefined, '', slots);
    const slot = slots[Math.min(slots.length - 1, Math.floor(mutation.at * slots.length))];
    let replacement: unknown;
    if (mutation.kind === 'replace') {
      replacement = mutation.value;
    } else if (mutation.kind === 'wrap') {
      replacement = [slot.value];
    }
    if (!slot.parent) {
      root = replacement;
    } else if (mutation.kind === 'remove') {
      if (Array.isArray(slot.parent)) {
        slot.parent.splice(slot.key as number, 1);
      } else {
        Reflect.deleteProperty(slot.parent, slot.key);
      }
    } else if (Array.isArray(slot.parent)) {
      slot.parent[slot.key as number] = replacement;
    } else {
      // A plain assignment would set the prototype for the key `__proto__`.
      Object.defineProperty(slot.parent, slot.key, {
        value: replacement,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return root;
}

function ignoreRejection(): void {}

/**
 * Waits for every promise, stream and async iterable in `value` to settle,
 * whether it resolves or fails. A hang fails the run through `settleWithin`.
 */
export async function settleAll(value: unknown): Promise<void> {
  const seen = new Set<unknown>();
  const waits: Promise<unknown>[] = [];
  function visit(entry: unknown): void {
    if ((typeof entry !== 'object' && typeof entry !== 'function') || entry === null) {
      return;
    }
    if (seen.has(entry)) {
      return;
    }
    seen.add(entry);
    if (entry instanceof Promise) {
      waits.push(
        entry.then((result) => {
          visit(result);
        }, ignoreRejection),
      );
    } else if (isStream(entry)) {
      waits.push(
        new Promise<void>((resolve) => {
          entry.on({
            next: visit,
            throw(error) {
              visit(error);
              resolve();
            },
            return(result) {
              visit(result);
              resolve();
            },
          });
        }),
      );
    } else if (Symbol.asyncIterator in entry) {
      waits.push(
        (async () => {
          try {
            for await (const item of entry as AsyncIterable<unknown>) {
              visit(item);
            }
          } catch {
            // A failed source settles too.
          }
        })(),
      );
    } else if (entry instanceof Map) {
      for (const [key, item] of entry) {
        visit(key);
        visit(item);
      }
    } else if (entry instanceof Set || Array.isArray(entry)) {
      for (const item of entry) {
        visit(item);
      }
    } else if (Object.getPrototypeOf(entry) === Object.prototype) {
      for (const name of Object.keys(entry)) {
        visit(Reflect.get(entry, name));
      }
    }
  }
  visit(value);
  // Values found while waiting add more waits.
  for (let index = 0; index < waits.length; index++) {
    await waits[index];
  }
}
