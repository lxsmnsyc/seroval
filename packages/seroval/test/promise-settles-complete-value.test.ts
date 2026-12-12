// oxlint-disable no-unsafe-type-assertion -- The tests hand forged nodes to the decoders on purpose.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  SerovalError,
  type SerovalNode,
  createReference,
  fromCrossJSON,
  fromJSON,
  toCrossJSONAsync,
  toJSONAsync,
} from '../src';

// A promise settles only with a value that the payload has finished building.
// A decoded object can gain a `then` method after its promise node, from a
// property later in the same object or in an object around it. The decoder
// must refuse it, and must call no registered function.
let calls = 0;
const then = createReference('promise-settlement/then', () => {
  calls++;
});

async function waitForTasks(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

async function expectNoCall(decode: () => unknown): Promise<void> {
  calls = 0;
  expect(decode).toThrow(SerovalError);
  await waitForTasks();
  expect(calls).toBe(0);
}

interface Shape {
  // Containers between the object that gets `then` and the promise.
  path: ('array' | 'object')[];
  // Keys of the outer object before the promise and between it and `then`.
  before: number;
  between: number;
  success: boolean;
}

const shapeArb: fc.Arbitrary<Shape> = fc.record({
  path: fc.array(fc.constantFrom('array' as const, 'object' as const), { maxLength: 3 }),
  before: fc.nat({ max: 2 }),
  between: fc.nat({ max: 2 }),
  success: fc.boolean(),
});

// Builds the value the way an application would: the promise settles with
// the outer object first, and `then` is added to the object afterward.
function buildValue(shape: Shape): Record<string, unknown> {
  const outer: Record<string, unknown> = {};
  for (let i = 0; i < shape.before; i++) {
    outer[`a${i}`] = i;
  }
  // oxlint-disable-next-line prefer-promise-reject-errors -- The rejection carries the object under test.
  const promise = shape.success ? Promise.resolve(outer) : Promise.reject(outer);
  promise.catch(() => undefined);
  let inner: unknown = promise;
  for (const kind of shape.path) {
    inner = kind === 'array' ? [inner] : { value: inner };
  }
  outer.p = inner;
  for (let i = 0; i < shape.between; i++) {
    outer[`b${i}`] = i;
  }
  // oxlint-disable-next-line unicorn/no-thenable -- The object becomes a thenable on purpose.
  outer.then = then;
  return outer;
}

describe('promise settlement', () => {
  it('fromJSON settles no promise with a value that later becomes a thenable', async () => {
    await fc.assert(
      fc.asyncProperty(shapeArb, async (shape) => {
        const json = await toJSONAsync(buildValue(shape));
        await expectNoCall(() => fromJSON(json));
      }),
    );
  });

  it('fromCrossJSON settles no promise with a value that later becomes a thenable', async () => {
    await fc.assert(
      fc.asyncProperty(shapeArb, async (shape) => {
        const node = await toCrossJSONAsync(buildValue(shape));
        await expectNoCall(() => fromCrossJSON(node, { refs: new Map() }));
      }),
    );
  });

  // The smallest inputs, one for each promise node.
  const thenNode = { t: 18, i: 9, s: 'promise-settlement/then' };

  it('refuses a promise node that settles with its unfinished parent', async () => {
    const node = {
      t: 10,
      i: 0,
      p: { k: ['p', 'then'], v: [{ t: 12, i: 1, s: 1, f: { t: 4, i: 0 } }, thenNode] },
      o: 0,
    } as unknown as SerovalNode;
    await expectNoCall(() => fromJSON({ t: node, f: 127, m: [0, 1] }));
    await expectNoCall(() => fromCrossJSON(node, { refs: new Map() }));
  });

  it('refuses a promise resolver node that settles with its unfinished parent', async () => {
    const node = {
      t: 10,
      i: 0,
      p: {
        k: ['p', 'q', 'then'],
        v: [{ t: 22, i: 1, s: 2 }, { t: 23, i: 2, a: [null, { t: 4, i: 0 }] }, thenNode],
      },
      o: 0,
    } as unknown as SerovalNode;
    await expectNoCall(() => fromCrossJSON(node, { refs: new Map() }));
  });

  it('still settles a promise with its finished parent', async () => {
    const outer: Record<string, unknown> = { a: 1 };
    outer.p = Promise.resolve(outer);
    const json = await toJSONAsync(outer);
    const result = fromJSON<Record<string, unknown>>(json);
    expect(await result.p).toBe(result);
  });
});
