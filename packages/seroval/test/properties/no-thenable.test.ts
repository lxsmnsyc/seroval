// oxlint-disable no-unsafe-type-assertion -- The decoders return `unknown` values that the walk inspects.
// oxlint-disable unicorn/no-thenable -- The test builds thenables on purpose, as a sender would.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  SerovalError,
  type SerovalJSON,
  type SerovalNode,
  createReference,
  fromCrossJSON,
  fromJSON,
  toCrossJSON,
  toCrossJSONStream,
  toJSON,
} from '../../src';
import { FUZZ_PARAMETERS } from './arbitraries';
import { decode, encode } from './binary';
import { cutsArb, settleWithin, split } from './helpers';
import { REFERENCES, countReferenceCalls, valueArb } from './source';

// A decoded value must never be a thenable, and must never hold one, other
// than a native promise that the decoder made. `await`, `return` from an async
// function and `resolve` call the `then` of a thenable, so one in the output
// lets the payload pick a registered function for the app to call.

let thenableCalls = 0;

function countThenableCall(): void {
  thenableCalls++;
}

const REGISTERED_THENABLE = createReference('properties:thenable', {
  then(resolve: (value: unknown) => void): void {
    countThenableCall();
    resolve('thenable');
  },
});

const REGISTERED_CALLABLE_THENABLE = createReference(
  'properties:callable-thenable',
  Object.assign(
    (): void => {
      countThenableCall();
    },
    {
      then(resolve: (value: unknown) => void): void {
        countThenableCall();
        resolve('callable thenable');
      },
    },
  ),
);

function findRegisteredFunctions(): unknown[] {
  const functions: unknown[] = [];
  for (const value of REFERENCES) {
    if (typeof value === 'function') {
      functions.push(value);
    }
  }
  return functions;
}

// What a sender can put under a `then` key.
const thenSourceArb = fc.constantFrom<unknown>(
  ...findRegisteredFunctions(),
  REGISTERED_THENABLE,
  REGISTERED_CALLABLE_THENABLE,
);

// A value that is a thenable by itself.
const thenableArb = fc.constantFrom<unknown>(REGISTERED_THENABLE, REGISTERED_CALLABLE_THENABLE);

function createErrorWith(key: string, value: unknown): Error {
  const error = new Error('error');
  Object.defineProperty(error, key, {
    value,
    configurable: true,
    enumerable: true,
    writable: true,
  });
  return error;
}

function createNullObject(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.assign(Object.create(null) as Record<string, unknown>, fields);
}

// Places a thenable or a `then` method in every kind of container the
// decoders build, at any depth, and as the root itself.
const payloadArb: fc.Arbitrary<unknown> = fc.letrec<{ payload: unknown }>((tie) => ({
  payload: fc.oneof(
    thenableArb,
    fc.record({ then: thenSourceArb, rest: valueArb }),
    thenSourceArb.map((source) => createNullObject({ then: source })),
    thenSourceArb.map((source) => createErrorWith('then', source)),
    // The second use of a value is a reference to the first.
    thenSourceArb.map((source) => ({ first: source, second: { then: source } })),
    fc.tuple(valueArb, tie('payload')).map(([value, payload]) => [value, payload]),
    fc.tuple(valueArb, tie('payload')).map(([value, payload]) => ({ value, payload })),
    tie('payload').map((payload) => new Map([['key', payload]])),
    tie('payload').map((payload) => new Map([[payload, 'value']])),
    tie('payload').map((payload) => new Set([payload])),
    tie('payload').map((payload) => createErrorWith('cause', payload)),
  ),
})).payload;

function isNativePromise(value: object): boolean {
  return Object.getPrototypeOf(value) === Promise.prototype && !Object.hasOwn(value, 'then');
}

function isThenable(value: object): boolean {
  return 'then' in value && typeof value.then === 'function';
}

function findThenableIn(value: unknown, path: string, seen: Set<unknown>): string | undefined {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return undefined;
  }
  if (seen.has(value)) {
    return undefined;
  }
  seen.add(value);
  if (isNativePromise(value)) {
    return undefined;
  }
  if (isThenable(value)) {
    return path;
  }
  // A registered function or object belongs to the app, so its insides are
  // not decoded output.
  if (typeof value === 'function' || REFERENCES.has(value)) {
    return undefined;
  }
  if (value instanceof Map) {
    for (const [key, item] of value) {
      const found =
        findThenableIn(key, `${path}.<key>`, seen) ?? findThenableIn(item, `${path}.<value>`, seen);
      if (found) {
        return found;
      }
    }
  }
  if (value instanceof Set) {
    for (const item of value) {
      const found = findThenableIn(item, `${path}.<item>`, seen);
      if (found) {
        return found;
      }
    }
  }
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    const found = findThenableIn(descriptor?.value, `${path}.${String(key)}`, seen);
    if (found) {
      return found;
    }
  }
  return undefined;
}

function countCalls(): number {
  return countReferenceCalls() + thenableCalls;
}

// Decoding either refuses the payload with a seroval error, or returns a value
// that holds no thenable, so awaiting it calls nothing.
// The decoded roots come back in a list, so nothing adopts them before the check.
async function expectNoThenable(decodeRoots: () => Promise<unknown[]> | unknown[]): Promise<void> {
  const calls = countCalls();
  let roots: unknown[];
  try {
    roots = await settleWithin(Promise.resolve().then(decodeRoots), 'decode');
  } catch (error) {
    expect(error).toBeInstanceOf(SerovalError);
    return;
  }
  const seen = new Set<unknown>();
  for (const root of roots) {
    expect(findThenableIn(root, '<root>', seen), 'decoded value holds a thenable').toBe(undefined);
  }
  for (const root of roots) {
    await Promise.resolve(root).catch(() => undefined);
  }
  expect(countCalls(), 'awaiting the decoded value called a registered function').toBe(calls);
}

function copyJSON<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

async function collectStreamNodes(value: unknown): Promise<SerovalNode[]> {
  const nodes: SerovalNode[] = [];
  await settleWithin(
    new Promise<void>((resolve, reject) => {
      toCrossJSONStream(value, {
        onParse(node) {
          nodes.push(copyJSON(node));
        },
        onDone: resolve,
        onError: reject,
      });
    }),
    'toCrossJSONStream',
  );
  return nodes;
}

describe('decoders never return a thenable', () => {
  it('fromJSON', async () => {
    await fc.assert(
      fc.asyncProperty(payloadArb, async (payload) => {
        const json: SerovalJSON = copyJSON(toJSON(payload));
        await expectNoThenable(() => [fromJSON(json)]);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('fromCrossJSON', async () => {
    await fc.assert(
      fc.asyncProperty(payloadArb, async (payload) => {
        const node = copyJSON(toCrossJSON(payload));
        await expectNoThenable(() => [fromCrossJSON(node, { refs: new Map() })]);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('fromCrossJSON over a stream', async () => {
    await fc.assert(
      fc.asyncProperty(payloadArb, async (payload) => {
        const nodes = await collectStreamNodes(payload);
        const refs = new Map<number, unknown>();
        await expectNoThenable(() => {
          const values: unknown[] = [];
          for (const node of nodes) {
            values.push(fromCrossJSON(node, { refs }));
          }
          return values;
        });
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('binary deserialize', async () => {
    await fc.assert(
      fc.asyncProperty(payloadArb, cutsArb, async (payload, cuts) => {
        const chunks = split(await encode(payload), cuts);
        const reported: unknown[] = [];
        await expectNoThenable(async () => {
          const result = await decode(chunks, {
            onError(error) {
              reported.push(error);
            },
          });
          return [result.value];
        });
        for (const error of reported) {
          expect(error).toBeInstanceOf(SerovalError);
        }
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('refuses the smallest case: an object whose then is a registered function', () => {
    const [registered] = findRegisteredFunctions();
    expect(() => fromJSON(copyJSON(toJSON({ then: registered })))).toThrow(SerovalError);
  });
});
