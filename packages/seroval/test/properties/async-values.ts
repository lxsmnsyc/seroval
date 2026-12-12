// oxlint-disable no-unsafe-type-assertion -- Each check has tested the decoded value's type first.
import fc from 'fast-check';
import { isAdoptedValue } from './arbitraries';
import type { FindDifference } from './compare';

/**
 * Promises, streams and async iterables. A stream or an iterator can be
 * read only once, so the arbitrary makes a spec: `buildAsyncValue` creates
 * fresh values from it for each run, and `findAsyncDifference` checks a
 * decoded value against the spec instead of the consumed original.
 */
export type AsyncSpec =
  | { kind: 'promise'; ok: boolean; value: Item; delay: number }
  | { kind: 'stream'; items: Item[]; ok: boolean; end: Item; delay: number }
  | { kind: 'iterable'; items: Item[]; delay: number };

/**
 * A value inside a spec: plain data, another spec, or the root object, so a
 * promise or a stream can hand back the object that holds it.
 */
export type Item = { spec: AsyncSpec } | { value: unknown } | { root: true };

/** The root: an object whose fields are specs or plain data. Fields may share a spec. */
export interface AsyncRoot {
  fields: [string, number | { value: unknown }][];
  specs: AsyncSpec[];
}

/** The part of a seroval stream that the generators use. */
export interface StreamLike<T> {
  next(value: T): void;
  throw(value: unknown): void;
  return(value: T): void;
  on(listener: {
    next(value: T): void;
    throw(value: unknown): void;
    return(value: T): void;
  }): unknown;
}

/** What the async values need from one copy of `seroval` and the generators built on it. */
export interface AsyncValuesOptions {
  createStream: <T>() => StreamLike<T>;
  isStream: (value: unknown) => boolean;
  valueArb: fc.Arbitrary<unknown>;
  findDifference: FindDifference;
}

export interface AsyncValues {
  asyncRootArb: fc.Arbitrary<AsyncRoot>;
  buildAsyncValue: (root: AsyncRoot) => Record<string, unknown>;
  findAsyncDifference: (actual: unknown, root: AsyncRoot) => Promise<string | undefined>;
}

/** Creates the async generators on top of one copy of `seroval`. */
export function createAsyncValues({
  createStream,
  isStream,
  valueArb,
  findDifference,
}: AsyncValuesOptions): AsyncValues {
  const delayArb = fc.constantFrom(-1, 0, 1, 5);

  /** Checks if native code would adopt the item, as `resolve` and `yield` do. */
  function isAdopted(entry: Item): boolean {
    if ('root' in entry) {
      return false;
    }
    return 'spec' in entry ? entry.spec.kind === 'promise' : isAdoptedValue(entry.value);
  }

  const { item } = fc.letrec<{ item: Item; spec: AsyncSpec }>((tie) => ({
    item: fc.oneof(
      { depthSize: 'small', withCrossShrink: true },
      valueArb.map((value) => ({ value })),
      tie('spec').map((spec) => ({ spec })),
      fc.constant({ root: true as const }),
    ),
    spec: fc.oneof(
      // A promise never holds another promise: `resolve` adopts it, and
      // seroval refuses one in a rejection too.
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
      // `yield` in an async generator awaits a promise or a thenable, so an
      // item is never one.
      fc.record({
        kind: fc.constant('iterable' as const),
        items: fc.array(
          tie('item').filter((entry) => !isAdopted(entry)),
          { maxLength: 3 },
        ),
        delay: delayArb,
      }),
    ),
  }));

  const specArb = item
    .filter((entry): entry is { spec: AsyncSpec } => 'spec' in entry)
    .map((entry) => entry.spec);

  const asyncRootArb: fc.Arbitrary<AsyncRoot> = fc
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
        { minLength: 1, maxLength: 4 },
      ),
    )
    .map(([specs, entries]) => {
      const fields: AsyncRoot['fields'] = [];
      const seen = new Set<string>();
      for (const [key, entry] of entries) {
        if (!seen.has(key) && key !== '__proto__') {
          seen.add(key);
          fields.push([key, typeof entry === 'number' ? entry % specs.length : entry]);
        }
      }
      return { fields, specs };
    });

  // -1 settles before serialization starts. Others wait that many macrotasks.
  async function wait(delay: number): Promise<void> {
    for (let i = 0; i < delay; i++) {
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    }
  }

  interface Built {
    specs: Map<AsyncSpec, unknown>;
    // The root object, which may not have all its fields yet.
    root: Record<string, unknown>;
  }

  function buildItem(entry: Item, built: Built): unknown {
    if ('root' in entry) {
      return built.root;
    }
    return 'spec' in entry ? buildSpec(entry.spec, built) : entry.value;
  }

  function buildStream(
    spec: Extract<AsyncSpec, { kind: 'stream' }>,
    built: Built,
  ): StreamLike<unknown> {
    const stream = createStream<unknown>();
    function emit(): void {
      for (const entry of spec.items) {
        stream.next(buildItem(entry, built));
      }
      const end = buildItem(spec.end, built);
      if (spec.ok) {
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
    return stream;
  }

  function buildSpec(spec: AsyncSpec, built: Built): unknown {
    const existing = built.specs.get(spec);
    if (existing !== undefined) {
      return existing;
    }
    let value: unknown;
    switch (spec.kind) {
      case 'promise': {
        const settled = spec.ok
          ? Promise.resolve(buildItem(spec.value, built))
          : // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- A promise can reject with any value.
            Promise.reject(buildItem(spec.value, built));
        settled.catch(() => undefined);
        value = spec.delay < 0 ? settled : wait(spec.delay).then(async () => await settled);
        // The rejection is checked later. Mark it handled until then.
        (value as Promise<unknown>).catch(() => undefined);
        break;
      }
      case 'stream':
        value = buildStream(spec, built);
        break;
      case 'iterable':
        value = {
          async *[Symbol.asyncIterator](): AsyncGenerator {
            for (const entry of spec.items) {
              await wait(spec.delay);
              yield buildItem(entry, built);
            }
          },
        };
        break;
    }
    built.specs.set(spec, value);
    return value;
  }

  /** Creates the value a spec describes, with fresh promises, streams and iterators. */
  function buildAsyncValue(root: AsyncRoot): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    const built: Built = { specs: new Map(), root: result };
    for (const [key, entry] of root.fields) {
      result[key] = typeof entry === 'number' ? buildSpec(root.specs[entry], built) : entry.value;
    }
    return result;
  }

  interface Settled {
    ok: boolean;
    value: unknown;
  }

  async function settle(promise: Promise<unknown>): Promise<Settled> {
    try {
      return { ok: true, value: await promise };
    } catch (error) {
      return { ok: false, value: error };
    }
  }

  async function collectStream(
    stream: StreamLike<unknown>,
  ): Promise<{ items: unknown[]; end: Settled }> {
    const items: unknown[] = [];
    const end = await new Promise<Settled>((resolve) => {
      stream.on({
        next(value) {
          items.push(value);
        },
        throw(value) {
          resolve({ ok: false, value });
        },
        return(value) {
          resolve({ ok: true, value });
        },
      });
    });
    return { items, end };
  }

  function hasMethod(value: unknown, name: string): boolean {
    return (
      typeof value === 'object' &&
      value !== null &&
      typeof (value as Record<string, unknown>)[name] === 'function'
    );
  }

  class Checker {
    // A decoded value for each spec, so a shared spec decodes to one value.
    private readonly decoded = new Map<AsyncSpec, unknown>();

    constructor(private readonly root: unknown) {}

    async checkItem(actual: unknown, entry: Item, path: string): Promise<string | undefined> {
      if ('root' in entry) {
        return actual === this.root ? undefined : `${path}: a copy instead of the root`;
      }
      if ('value' in entry) {
        return findDifference(actual, entry.value);
      }
      return await this.checkSpec(actual, entry.spec, path);
    }

    async checkItems(
      actual: unknown[],
      expected: Item[],
      path: string,
    ): Promise<string | undefined> {
      if (actual.length !== expected.length) {
        return `${path}: ${actual.length} items instead of ${expected.length}`;
      }
      for (let i = 0; i < expected.length; i++) {
        const difference = await this.checkItem(actual[i], expected[i], `${path}[${i}]`);
        if (difference) {
          return difference;
        }
      }
      return undefined;
    }

    async checkSpec(actual: unknown, spec: AsyncSpec, path: string): Promise<string | undefined> {
      const previous = this.decoded.get(spec);
      if (previous !== undefined) {
        return previous === actual ? undefined : `${path}: a copy instead of a shared ${spec.kind}`;
      }
      this.decoded.set(spec, actual);
      switch (spec.kind) {
        case 'promise': {
          if (!(actual instanceof Promise)) {
            return `${path}: not a promise`;
          }
          const result = await settle(actual);
          if (result.ok !== spec.ok) {
            return `${path}: ${result.ok ? 'fulfilled' : 'rejected'} instead of ${spec.ok ? 'fulfilled' : 'rejected'}`;
          }
          return await this.checkItem(result.value, spec.value, `${path}.then`);
        }
        case 'stream': {
          // The modes that output code rebuild a stream as a plain object with
          // the same methods.
          if (!isStream(actual) && !hasMethod(actual, 'on')) {
            return `${path}: not a stream`;
          }
          const { items, end } = await collectStream(actual as StreamLike<unknown>);
          const difference = await this.checkItems(items, spec.items, path);
          if (difference) {
            return difference;
          }
          if (end.ok !== spec.ok) {
            return `${path}: ended with ${end.ok ? 'return' : 'throw'}`;
          }
          return await this.checkItem(end.value, spec.end, `${path}.end`);
        }
        case 'iterable': {
          if (typeof actual !== 'object' || actual === null || !(Symbol.asyncIterator in actual)) {
            return `${path}: not an async iterable`;
          }
          const items: unknown[] = [];
          const iterator = (actual as AsyncIterable<unknown>)[Symbol.asyncIterator]();
          // An iterator that is itself iterable hands back itself.
          if (Symbol.asyncIterator in iterator) {
            const again = (iterator as AsyncIterable<unknown>)[Symbol.asyncIterator]();
            if (again !== iterator) {
              return `${path}: the iterator does not return itself`;
            }
          }
          for (;;) {
            const step = await iterator.next();
            if (step.done) {
              break;
            }
            items.push(step.value);
          }
          return await this.checkItems(items, spec.items, path);
        }
      }
      return undefined;
    }
  }

  /** Describes the first place where a decoded value differs from its spec, if any. */
  async function findAsyncDifference(
    actual: unknown,
    root: AsyncRoot,
  ): Promise<string | undefined> {
    if (typeof actual !== 'object' || actual === null) {
      return '$: not an object';
    }
    const keys = Object.keys(actual).sort();
    const expectedKeys: string[] = [];
    for (const [key] of root.fields) {
      expectedKeys.push(key);
    }
    expectedKeys.sort();
    if (keys.join('\0') !== expectedKeys.join('\0')) {
      return `$: keys ${JSON.stringify(keys)} instead of ${JSON.stringify(expectedKeys)}`;
    }
    const checker = new Checker(actual);
    for (const [key, entry] of root.fields) {
      const value = (actual as Record<string, unknown>)[key];
      const difference =
        typeof entry === 'number'
          ? await checker.checkSpec(value, root.specs[entry], `$[${JSON.stringify(key)}]`)
          : findDifference(value, entry.value);
      if (difference) {
        return difference;
      }
    }
    return undefined;
  }

  return { asyncRootArb, buildAsyncValue, findAsyncDifference };
}
