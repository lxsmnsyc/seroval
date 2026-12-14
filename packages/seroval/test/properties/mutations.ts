// oxlint-disable no-unsafe-type-assertion -- The mutations hand malformed input to the decoders on purpose.
import fc from 'fast-check';

// Changes to the output of an encoder, for the tests that hand a decoder input
// that someone changed. The JSON ones set, reuse and delete fields of a node
// tree. The binary ones set, insert, delete and copy bytes.

export const NODE_FIELDS = ['t', 'i', 's', 'c', 'm', 'p', 'e', 'a', 'f', 'b', 'o', 'l', 'k', 'v'];

// Values an attacker would try in a node field.
export const hostileArb = fc.oneof(
  fc.jsonValue({ maxDepth: 2 }),
  fc.integer({ min: -2, max: 64 }),
  fc.constantFrom(
    -1,
    0.5,
    2 ** 31,
    2 ** 32,
    2 ** 53,
    1e308,
    'Infinity',
    'NaN',
    '__proto__',
    'constructor',
    'prototype',
    'then',
    { length: 1e9 },
    { __proto__: null },
    [0],
    [null],
  ),
);

export interface Mutation {
  target: number;
  field: string;
  // `reuse` puts another object of the same tree in the field, so the mutation
  // can forge shared references and cycles.
  // `entry` appends a key and a value to an object's property record (the
  // `k` and `v` lists), so a payload can gain a key such as `then`. It applies
  // to a record picked by `target`, and ignores `field`.
  value:
    | { kind: 'hostile'; value: unknown }
    | { kind: 'reuse'; index: number }
    | { kind: 'delete' }
    | { kind: 'entry'; key: string; index: number };
}

const entryKeyArb = fc.oneof(
  { weight: 2, arbitrary: fc.constantFrom('then', '__proto__', 'constructor', 'toJSON') },
  fc.string({ maxLength: 3 }),
);

export const mutationArb: fc.Arbitrary<Mutation> = fc.record({
  target: fc.nat(),
  field: fc.oneof(
    { weight: 4, arbitrary: fc.constantFrom(...NODE_FIELDS) },
    { weight: 1, arbitrary: fc.nat({ max: 8 }).map(String) },
  ),
  value: fc.oneof(
    { weight: 4, arbitrary: hostileArb.map((value) => ({ kind: 'hostile' as const, value })) },
    { weight: 1, arbitrary: fc.nat().map((index) => ({ kind: 'reuse' as const, index })) },
    { weight: 1, arbitrary: fc.constant({ kind: 'delete' as const }) },
    {
      weight: 1,
      arbitrary: fc
        .tuple(entryKeyArb, fc.nat())
        .map(([key, index]) => ({ kind: 'entry' as const, key, index })),
    },
  ),
});

export const mutationsArb = fc.array(mutationArb, { minLength: 1, maxLength: 6 });

function collectObjects(value: unknown, result: object[]): void {
  if (typeof value !== 'object' || value === null) {
    return;
  }
  result.push(value);
  for (const key of Object.keys(value)) {
    collectObjects((value as Record<string, unknown>)[key], result);
  }
}

function isRecord(value: object): value is { k: unknown[]; v: unknown[] } {
  return 'k' in value && 'v' in value && Array.isArray(value.k) && Array.isArray(value.v);
}

export function mutate(root: unknown, mutations: Mutation[]): void {
  // Collect the objects first, so forged cycles do not loop the walk.
  const objects: object[] = [];
  collectObjects(root, objects);
  const records: { k: unknown[]; v: unknown[] }[] = [];
  for (const object of objects) {
    if (isRecord(object)) {
      records.push(object);
    }
  }
  for (const mutation of mutations) {
    const target = objects[mutation.target % objects.length] as Record<string, unknown>;
    if (mutation.value.kind === 'entry') {
      // The value is another node of the same tree, such as a reference node.
      // An earlier mutation can have replaced the record's lists.
      const record = records.length > 0 ? records[mutation.target % records.length] : undefined;
      if (record && isRecord(record)) {
        record.k.push(mutation.value.key);
        record.v.push(objects[mutation.value.index % objects.length]);
      }
    } else if (mutation.value.kind === 'delete') {
      Reflect.deleteProperty(target, mutation.field);
    } else {
      const value =
        mutation.value.kind === 'reuse'
          ? objects[mutation.value.index % objects.length]
          : structuredClone(mutation.value.value);
      Object.defineProperty(target, mutation.field, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
}

export type ByteMutation =
  | { kind: 'set'; at: number; byte: number }
  | { kind: 'insert'; at: number; bytes: Uint8Array }
  | { kind: 'delete'; at: number; length: number }
  | { kind: 'duplicate'; at: number; length: number; to: number }
  | { kind: 'truncate'; at: number };

// Bytes that decode as extreme lengths, counts and ids.
const hostileByteArb = fc.oneof(
  fc.integer({ min: 0, max: 255 }),
  fc.constantFrom(0x00, 0x01, 0x7f, 0x80, 0xff),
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

export function join(...parts: Uint8Array[]): Uint8Array {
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
        bytes = join(bytes.subarray(0, at), mutation.bytes, bytes.subarray(at));
        break;
      case 'delete':
        bytes = join(bytes.subarray(0, at), bytes.subarray(at + mutation.length));
        break;
      case 'duplicate': {
        // Copies a run of bytes elsewhere, so whole nodes repeat, which
        // redeclares ids and replays operations.
        const run = bytes.slice(at, at + mutation.length);
        const to = Math.floor(mutation.to * bytes.length);
        bytes = join(bytes.subarray(0, to), run, bytes.subarray(to));
        break;
      }
      case 'truncate':
        bytes = bytes.slice(0, at);
        break;
    }
  }
  return bytes;
}
