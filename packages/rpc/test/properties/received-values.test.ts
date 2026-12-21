/* oxlint-disable typescript/no-unsafe-type-assertion -- the generated values are typed loosely on purpose. */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { describeError } from '../../src/endpoint';
import { isNativeGenerator } from '../../src/generators/plugin';
import { watchStreams } from '../../src/streaming/watch';

// Values the other end sends are read with care: the endpoint calls no method
// of theirs, does not take them for something else because of their tag, and
// does work that grows with the message, not faster.

/** Counts calls to the functions placed in generated values. */
interface Spy {
  calls: number;
  readonly fn: () => string;
}

function createSpy(): Spy {
  const spy: Spy = {
    calls: 0,
    fn() {
      spy.calls++;
      return 'called';
    },
  };
  return spy;
}

/** Values that `String()` would call into, or throw on. */
function hostileArb(spy: Spy): fc.Arbitrary<unknown> {
  return fc
    .constantFrom<string | symbol | null>('toString', 'valueOf', Symbol.toPrimitive, null)
    .map((key) => {
      if (key === null) {
        return Object.create(null) as unknown;
      }
      return { [key]: spy.fn };
    });
}

function reasonArb(spy: Spy): fc.Arbitrary<unknown> {
  const anything = fc.anything({ withNullPrototype: true, withBoxedValues: true });
  const field = fc.oneof(hostileArb(spy), anything);
  return fc.oneof(
    anything,
    hostileArb(spy),
    fc.record({ name: field, message: field }, { requiredKeys: [] }),
    fc
      .record({ name: field, message: field })
      .map(({ name, message }) => Object.assign(new Error(), { name, message })),
  );
}

describe('error replies', () => {
  it('describe any rejection reason with strings and call nothing on it', () => {
    const spy = createSpy();
    fc.assert(
      fc.property(reasonArb(spy), (reason) => {
        spy.calls = 0;
        const description = describeError(reason);
        expect(typeof description.name).toBe('string');
        expect(typeof description.message).toBe('string');
        expect(spy.calls).toBe(0);
      }),
    );
  });
});

describe('generator detection', () => {
  it('does not take an object with its own tag for a generator', () => {
    const spy = createSpy();
    const tagArb = fc.oneof(fc.constantFrom('Generator', 'AsyncGenerator'), fc.string());
    const baseArb = fc.oneof(
      fc.object(),
      fc.constant(null).map(() => Object.create(null) as object),
    );
    fc.assert(
      fc.property(baseArb, tagArb, fc.boolean(), (base, tag, withSteps) => {
        const value: Record<PropertyKey, unknown> = Object.assign(base, {
          [Symbol.toStringTag]: tag,
        });
        if (withSteps) {
          value.next = spy.fn;
          value.throw = spy.fn;
          value.return = spy.fn;
        }
        expect(isNativeGenerator(value)).toBe(false);
      }),
    );
  });
});

class Box {
  readonly value = 1;
}

/** Objects that are not arrays, plain objects, maps or sets. */
const OPAQUE_FACTORIES: (() => object)[] = [
  () => new Uint8Array(64),
  () => new Uint8ClampedArray(64),
  () => new Int16Array(64),
  () => new Uint32Array(64),
  () => new Float32Array(64),
  () => new Float64Array(64),
  () => new BigInt64Array(64),
  () => new DataView(new ArrayBuffer(64)),
  () => new ArrayBuffer(64),
  () => new Date(0),
  () => new Error('error'),
  () => /regexp/g,
  () => Object('string') as object,
  () => new Box(),
];

/** An opaque object whose own enumerable field counts its reads. */
function opaqueArb(reads: { count: number }): fc.Arbitrary<object> {
  return fc.constantFrom(...OPAQUE_FACTORIES).map((create) => {
    const value = create();
    Object.defineProperty(value, 'probe', {
      enumerable: true,
      get() {
        reads.count++;
        return 1;
      },
    });
    return value;
  });
}

/** Containers the search opens, with opaque objects at the leaves. */
function treeArb(reads: { count: number }): fc.Arbitrary<unknown> {
  const { tree } = fc.letrec<{ tree: unknown; node: unknown }>((self) => ({
    tree: fc.oneof({ depthSize: 'small', withCrossShrink: true }, opaqueArb(reads), self('node')),
    node: fc.oneof(
      fc.array(self('tree'), { maxLength: 4 }),
      fc.dictionary(fc.string(), self('tree'), { maxKeys: 4 }),
      fc.dictionary(fc.string(), self('tree'), { maxKeys: 4, noNullPrototype: false }),
      fc
        .array(fc.tuple(self('tree'), self('tree')), { maxLength: 3 })
        .map((entries) => new Map(entries)),
      fc.array(self('tree'), { maxLength: 4 }).map((items) => new Set(items)),
    ),
  }));
  return tree;
}

describe('stream search', () => {
  it('does not open objects that cannot hold a stream', () => {
    const reads = { count: 0 };
    const hooks = { credit(): void {}, cancel(): void {} };
    fc.assert(
      fc.property(treeArb(reads), opaqueArb(reads), (tree, opaque) => {
        reads.count = 0;
        // The same opaque object is reached through each kind of container.
        watchStreams(
          [tree, opaque, { opaque }, new Map([[opaque, opaque]]), new Set([opaque])],
          16,
          hooks,
        );
        expect(reads.count).toBe(0);
      }),
    );
  });
});
