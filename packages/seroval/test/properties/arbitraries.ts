// oxlint-disable no-unsafe-type-assertion -- The generator builds and walks values of every type.
import fc from 'fast-check';
import 'temporal-polyfill/global';

// Strings that the escaping in `serialize` and `crossSerialize` must handle.
const TRICKY_STRINGS = [
  '</script>',
  '</SCRIPT><script>',
  '<!--',
  String.fromCharCode(0x2028),
  String.fromCharCode(0x2029),
  '\ud800',
  '\\',
  '"',
  "'",
  // oxlint-disable-next-line no-template-curly-in-string -- A template literal inside a string value.
  '`${x}`',
  '__proto__',
  'constructor',
  'prototype',
];

// Keys that change behavior when an object is built with plain assignment.
const TRICKY_KEYS = ['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'then', ''];

const REGEXP_FLAGS = ['', 'g', 'i', 'm', 's', 'u', 'y', 'd', 'gimsuy', 'v'];

const ERROR_CONSTRUCTORS = [
  Error,
  EvalError,
  RangeError,
  ReferenceError,
  SyntaxError,
  TypeError,
  URIError,
];

function escapeRegExpSource(source: string): string {
  return source.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
}

const stringArb = fc.oneof(
  { weight: 3, arbitrary: fc.string({ unit: 'binary', maxLength: 32 }) },
  { weight: 1, arbitrary: fc.constantFrom(...TRICKY_STRINGS) },
  { weight: 1, arbitrary: fc.string({ unit: 'grapheme', minLength: 64, maxLength: 128 }) },
);

// Keys that look like numbers but are not canonical array indexes.
const NUMERIC_KEYS = [
  'Infinity',
  '-Infinity',
  '0x1',
  '01',
  '1.5',
  '1e21',
  '-1',
  '4294967296',
  // A digit may start a number, never an identifier.
  '1a',
  '0x',
  '9_',
  '2$',
];

const keyArb = fc.oneof(
  { weight: 3, arbitrary: fc.string({ maxLength: 8 }) },
  { weight: 1, arbitrary: fc.constantFrom(...TRICKY_KEYS) },
  // An own `__proto__` field is a data property, not the prototype setter.
  { weight: 1, arbitrary: fc.constant('__proto__') },
  { weight: 2, arbitrary: fc.constantFrom(...NUMERIC_KEYS) },
  { weight: 1, arbitrary: fc.nat({ max: 2 ** 32 }).map(String) },
);

const primitiveArb = fc.oneof(
  stringArb,
  fc.double(),
  fc.integer(),
  fc.constantFrom(0, -0, NaN, Infinity, -Infinity, 2 ** 53, Number.MIN_VALUE),
  fc.bigInt(),
  fc.constantFrom(0n, 1n, -1n, 255n, 256n, -(2n ** 64n)),
  fc.boolean(),
  fc.constant(null),
  fc.constant(undefined),
);

const regexpArb = fc
  .tuple(
    fc.oneof(
      fc.string({ maxLength: 16 }).map(escapeRegExpSource),
      fc.constantFrom('[</script>]', '(?<name>a)\\k<name>', '\\u{1F600}', '[/]', '\\n', '^$'),
    ),
    fc.constantFrom(...REGEXP_FLAGS),
  )
  .map(([source, flags]) => {
    try {
      return new RegExp(source, flags);
    } catch {
      return new RegExp(escapeRegExpSource(source), flags.replace('v', 'u'));
    }
  });

export const binaryArb = fc.oneof(
  fc.uint8Array({ maxLength: 16 }),
  fc.uint8ClampedArray({ maxLength: 16 }),
  fc.int8Array({ maxLength: 16 }),
  fc.uint16Array({ maxLength: 16 }),
  fc.int16Array({ maxLength: 16 }),
  fc.uint32Array({ maxLength: 16 }),
  fc.int32Array({ maxLength: 16 }),
  fc.float32Array({ maxLength: 16 }),
  fc.float64Array({ maxLength: 16 }),
  fc.bigInt64Array({ maxLength: 16 }),
  fc.bigUint64Array({ maxLength: 16 }),
  fc.uint8Array({ maxLength: 16 }).map((bytes) => new DataView(bytes.buffer)),
  fc.uint8Array({ maxLength: 16 }).map((bytes) => bytes.buffer),
  // A view over part of a larger buffer.
  fc
    .tuple(fc.uint8Array({ minLength: 8, maxLength: 16 }), fc.nat({ max: 4 }), fc.nat({ max: 4 }))
    .map(([bytes, offset, length]) => new Uint8Array(bytes.buffer, offset, length)),
);

const boxedArb = fc.oneof(
  stringArb.map((value) => Object(value) as object),
  fc.double().map((value) => Object(value) as object),
  fc.boolean().map((value) => Object(value) as object),
  fc.bigInt().map((value) => Object(value) as object),
);

const WELL_KNOWN_SYMBOLS = [
  Symbol.asyncIterator,
  Symbol.hasInstance,
  Symbol.isConcatSpreadable,
  Symbol.iterator,
  Symbol.match,
  Symbol.matchAll,
  Symbol.replace,
  Symbol.search,
  Symbol.species,
  Symbol.split,
  Symbol.toPrimitive,
  Symbol.toStringTag,
  Symbol.unscopables,
];

const temporalArb = fc.oneof(
  fc
    .integer({ min: -8_640_000_000_000, max: 8_640_000_000_000 })
    .map((ms) => Temporal.Instant.fromEpochMilliseconds(ms)),
  fc
    .tuple(
      fc.integer({ min: 1, max: 9999 }),
      fc.integer({ min: 1, max: 12 }),
      fc.integer({ min: 1, max: 28 }),
    )
    .map(([year, month, day]) => Temporal.PlainDate.from({ year, month, day })),
  fc
    .tuple(
      fc.integer({ min: 0, max: 23 }),
      fc.integer({ min: 0, max: 59 }),
      fc.integer({ min: 0, max: 999 }),
    )
    .map(([hour, minute, millisecond]) => Temporal.PlainTime.from({ hour, minute, millisecond })),
  fc
    .tuple(
      fc.integer({ min: 1, max: 9999 }),
      fc.integer({ min: 1, max: 12 }),
      fc.integer({ min: 0, max: 23 }),
    )
    .map(([year, month, hour]) => Temporal.PlainDateTime.from({ year, month, day: 1, hour })),
  fc
    .tuple(fc.integer({ min: 1, max: 9999 }), fc.integer({ min: 1, max: 12 }))
    .map(([year, month]) => Temporal.PlainYearMonth.from({ year, month })),
  fc
    .tuple(fc.integer({ min: 1, max: 12 }), fc.integer({ min: 1, max: 28 }))
    .map(([month, day]) => Temporal.PlainMonthDay.from({ month, day })),
  fc
    .tuple(fc.integer({ min: -1000, max: 1000 }), fc.integer({ min: 0, max: 59 }))
    .map(([hours, minutes]) =>
      Temporal.Duration.from({ hours, minutes: hours < 0 ? -minutes : minutes }),
    ),
  fc
    .tuple(
      fc.integer({ min: 0, max: 4_000_000_000_000 }),
      fc.constantFrom('UTC', 'Asia/Manila', 'America/New_York', '+05:30'),
    )
    .map(([ms, zone]) => Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(zone)),
);

const ITERABLE_ITEMS = new WeakMap<object, unknown[]>();

/** An object whose `Symbol.iterator` yields the items, as seroval rebuilds it. */
export function createIterable(items: unknown[]): object {
  const iterable = {
    *[Symbol.iterator](): Generator {
      yield* items;
    },
  };
  ITERABLE_ITEMS.set(iterable, items);
  return iterable;
}

/** The symbol keys that seroval keeps on a plain object. */
export const SYMBOL_KEYS = [Symbol.toStringTag, Symbol.isConcatSpreadable];

function createNullPrototypeObject(entries: Record<string, unknown>): Record<string, unknown> {
  const result = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(entries)) {
    result[key] = entries[key];
  }
  return result;
}

// The plugins and transport suites import this file, so it reads no seroval
// source.
function isArrayIndexKey(key: string): boolean {
  const index = Number(key);
  return index >>> 0 === index && index !== 4_294_967_295 && String(index) === key;
}

// An array with keys that are not indices, as `RegExp.prototype.exec` returns.
// An index key would only fill a slot, or make the array billions of items
// long, and `length` would resize it. The keys are defined, so `__proto__`
// becomes an own key and not the prototype.
function addArrayProperties([items, extras]: [unknown[], Record<string, unknown>]): unknown[] {
  for (const key of Object.keys(extras)) {
    if (key !== 'length' && !isArrayIndexKey(key)) {
      Object.defineProperty(items, key, {
        value: extras[key],
        configurable: true,
        enumerable: true,
        writable: true,
      });
    }
  }
  return items;
}

// Inserts an item and keeps the holes. `splice` would call the own
// `constructor` key that a generated array can have.
function insertItem(items: unknown[], place: number, item: unknown): void {
  for (let i = items.length; i > place; i--) {
    if (i - 1 in items) {
      items[i] = items[i - 1];
    } else {
      Reflect.deleteProperty(items, i);
    }
  }
  items[place] = item;
}

// Error classes that seroval does not know. A decoded error is a built-in one
// that carries the class name.
class CustomError extends Error {}
class CustomTypeError extends TypeError {}

export interface ErrorTraits {
  /** An own `name` that replaces the inherited one. */
  name: string | undefined;
  /** Own fields that the constructor does not set. */
  extras: [string, unknown][];
  /** Builds the error with a class that seroval does not know. */
  subclass: boolean;
  /** A stack to set, or `undefined` to remove it. */
  stack: string | undefined;
  /** A message that is not a string, which the modes send as a string. */
  message: { value: unknown } | undefined;
}

const STACKS = [
  'Error: x\n    at run (file.js:1:1)\n    at <anonymous>',
  '',
  '</script>\n    at \u2028',
];

const errorTraitsArb: fc.Arbitrary<ErrorTraits> = fc.record({
  name: fc.option(fc.constantFrom('CustomName', '', 'Error', 'TypeError'), { nil: undefined }),
  extras: fc.array(
    fc.tuple(
      fc.constantFrom('code', 'status', 'detail', 'then', '__proto__', '__proto__'),
      fc.oneof(stringArb, fc.integer(), fc.boolean(), fc.constant(null)),
    ),
    { maxLength: 2 },
  ),
  subclass: fc.boolean(),
  stack: fc.option(fc.oneof(fc.string({ maxLength: 40 }), fc.constantFrom(...STACKS)), {
    nil: undefined,
  }),
  message: fc.option(
    fc.record({
      value: fc.oneof(
        fc.integer(),
        fc.boolean(),
        fc.constant(null),
        fc.constant(undefined),
        fc.array(fc.integer(), { maxLength: 3 }),
        fc.constant({}),
      ),
    }),
    { nil: undefined },
  ),
});

function applyErrorTraits(error: Error, traits: ErrorTraits): Error {
  if (traits.name !== undefined) {
    error.name = traits.name;
  }
  for (const [key, value] of traits.extras) {
    // A plain assignment to `__proto__` would set the prototype.
    Object.defineProperty(error, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  if (traits.message !== undefined) {
    error.message = traits.message.value as string;
  }
  // The stack depends on where the value was built, so the test sets its own.
  if (traits.stack === undefined) {
    delete error.stack;
  } else {
    error.stack = traits.stack;
  }
  return error;
}

const ERROR_TRAITS = new WeakMap<Error, ErrorTraits>();

function createError([index, message, cause, traits]: [
  number,
  string,
  unknown,
  ErrorTraits,
]): Error {
  const options = cause === undefined ? undefined : { cause };
  let error: Error;
  if (traits.subclass) {
    error = index === 0 ? new CustomError(message, options) : new CustomTypeError(message, options);
  } else {
    error = new ERROR_CONSTRUCTORS[index](message, options);
  }
  ERROR_TRAITS.set(error, traits);
  return applyErrorTraits(error, traits);
}

// An object with the symbol keys that seroval keeps.
function createSymbolObject([entries, tag, spreadable]: [
  Record<string, unknown>,
  string | undefined,
  boolean | undefined,
]): Record<string, unknown> {
  const result = { ...entries };
  if (tag !== undefined) {
    (result as Record<symbol, unknown>)[Symbol.toStringTag] = tag;
  }
  if (spreadable !== undefined) {
    (result as Record<symbol, unknown>)[Symbol.isConcatSpreadable] = spreadable;
  }
  return result;
}

// The decoders refuse an object whose `then` is a function, so no generated
// object has one. A `then` key with any other value stays.
function dropThenMethod(fields: Record<string, unknown>): Record<string, unknown> {
  if (typeof fields.then === 'function') {
    Reflect.deleteProperty(fields, 'then');
  }
  return fields;
}

function createDictionaryArb(
  value: fc.Arbitrary<unknown>,
  maxKeys: number,
): fc.Arbitrary<Record<string, unknown>> {
  return fc.dictionary(keyArb, value, { maxKeys, noNullPrototype: true }).map(dropThenMethod);
}

function createTree(leaf: fc.Arbitrary<unknown>): fc.Arbitrary<unknown> {
  return fc.letrec<{ tree: unknown; node: unknown }>((tie) => ({
    tree: fc.oneof({ depthSize: 'small', withCrossShrink: true }, leaf, tie('node')),
    node: fc.oneof(
      fc.array(tie('tree'), { maxLength: 6 }),
      fc.sparseArray(tie('tree'), { maxLength: 6 }),
      fc
        .tuple(fc.sparseArray(tie('tree'), { maxLength: 4 }), createDictionaryArb(tie('tree'), 3))
        .map(addArrayProperties),
      createDictionaryArb(tie('tree'), 6),
      createDictionaryArb(tie('tree'), 6).map(createNullPrototypeObject),
      fc
        .array(fc.tuple(tie('tree'), tie('tree')), { maxLength: 6 })
        .map((entries) => new Map(entries)),
      fc.array(tie('tree'), { maxLength: 6 }).map((items) => new Set(items)),
      fc.array(tie('tree'), { maxLength: 4 }).map(createIterable),
      fc
        .tuple(
          fc.nat({ max: ERROR_CONSTRUCTORS.length - 1 }),
          fc.string({ maxLength: 16 }),
          tie('tree'),
          errorTraitsArb,
        )
        .map(createError),
      fc
        .tuple(
          createDictionaryArb(tie('tree'), 4),
          fc.option(stringArb, { nil: undefined }),
          fc.option(fc.boolean(), { nil: undefined }),
        )
        .map(createSymbolObject),
      fc.tuple(fc.array(tie('tree'), { maxLength: 4 }), errorTraitsArb).map(([errors, traits]) => {
        const error = new AggregateError(errors, 'aggregate');
        // An aggregate error has its own class, and the name `Error` would
        // be read back as the class name.
        const own = {
          ...traits,
          subclass: false,
          name: traits.name === 'Error' ? undefined : traits.name,
        };
        ERROR_TRAITS.set(error, own);
        return applyErrorTraits(error, own);
      }),
    ),
  })).tree;
}

/** How many runs each property makes. Set `FUZZ_RUNS` to search longer. */
export const NUM_RUNS = Number(process.env.FUZZ_RUNS) || 200;

/** Set `FUZZ_SEED` (and `FUZZ_PATH`) to replay a failure that fast-check reported. */
export const FUZZ_PARAMETERS: fc.Parameters<unknown> = {
  numRuns: NUM_RUNS,
  // A run that never settles fails with its seed and counterexample instead
  // of hanging until the test timeout.
  plugins: [fc.timeout(30_000)],
  seed: process.env.FUZZ_SEED ? Number(process.env.FUZZ_SEED) : undefined,
  path: process.env.FUZZ_PATH,
  endOnFailure: !!process.env.FUZZ_PATH,
};

/**
 * Checks if `resolve`, `await` or `yield` would adopt the value: they call the
 * `then` method of any object that has one.
 */
export function isAdoptedValue(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function'
  );
}

/**
 * A Map with an entry that refers to the Map itself, followed by an entry whose
 * key and value are both shared with the root. Those two parts are created
 * before the entries that come after the cycle. A fixed example, so every run
 * covers that path whatever the seed.
 */
export function createSharedEntryMap(): unknown[] {
  const key = { key: 1 };
  const value = { value: 1 };
  const map = new Map<unknown, unknown>();
  map.set('self', map);
  map.set(key, value);
  map.set('after', 1);
  // A second entry that needs the placeholder again.
  const other = { other: 1 };
  const another = { another: 1 };
  map.set(other, another);
  const item = { item: 1 };
  const set = new Set<unknown>();
  set.add(set);
  set.add(item);
  return [map, set, key, value, item, other, another];
}

/** The functions of `seroval` that keep state per module copy. */
export interface ArbitrariesOptions {
  createReference: <T>(id: string, value: T) => T;
}

export interface Arbitraries {
  REFERENCE_IDS: ReadonlyMap<unknown, string>;
  REFERENCES: ReadonlySet<unknown>;
  /** How many times a decoder has called the registered function so far. */
  countReferenceCalls: () => number;
  valueArb: fc.Arbitrary<unknown>;
  createValueArbWith: (extraLeaves: fc.Arbitrary<unknown>) => fc.Arbitrary<unknown>;
  registerLeaf: <T extends object>(value: T) => T;
}

/**
 * Creates the value generators on top of one copy of `seroval`. `createReference`
 * keeps its registry in each copy, so the values must be made by the copy that
 * decodes them: the sources in `packages/seroval`, the built package elsewhere.
 */
export function createArbitraries({ createReference }: ArbitrariesOptions): Arbitraries {
  // A decoder must never call a registered function. The function counts its
  // calls so the untrusted-input tests can check that.
  let referenceCalls = 0;
  function callReference(): string {
    referenceCalls++;
    return 'reference';
  }
  function countReferenceCalls(): number {
    return referenceCalls;
  }

  /**
   * Values registered with `createReference`. Every mode must hand back the
   * registered value itself, not a copy.
   */
  const REFERENCE_IDS: ReadonlyMap<unknown, string> = new Map(
    [
      ['properties:function', callReference],
      ['properties:object', { value: 'reference' }],
      ['', { value: 'empty id' }],
      ['quote"\\\n</script>', { value: 'tricky id' }],
    ].map(([id, value]) => [createReference(id as string, value), id as string]),
  );

  const REFERENCES: ReadonlySet<unknown> = new Set(REFERENCE_IDS.keys());

  const leafArb = fc.oneof(
    { weight: 6, arbitrary: primitiveArb },
    { weight: 1, arbitrary: fc.date() },
    { weight: 1, arbitrary: regexpArb },
    { weight: 1, arbitrary: binaryArb },
    { weight: 1, arbitrary: boxedArb },
    { weight: 1, arbitrary: fc.constantFrom(...WELL_KNOWN_SYMBOLS) },
    { weight: 1, arbitrary: fc.constantFrom(...REFERENCES) },
    { weight: 1, arbitrary: temporalArb },
  );

  const LEAVES = new WeakSet<object>();

  /**
   * Marks a generated object as a leaf. The generator never links into it, walks
   * into it or copies it, so another module's values (a plugin's, which may be an
   * Error or hold a stream) stay as built.
   */
  function registerLeaf<T extends object>(value: T): T {
    LEAVES.add(value);
    return value;
  }

  function collectContainers(value: unknown, seen: Set<object>, result: object[]): void {
    if (
      typeof value !== 'object' ||
      value === null ||
      seen.has(value) ||
      REFERENCES.has(value) ||
      LEAVES.has(value)
    ) {
      return;
    }
    seen.add(value);
    if (Array.isArray(value) || value instanceof Set || value instanceof Map) {
      result.push(value);
    } else if (!ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer)) {
      const prototype = Object.getPrototypeOf(value) as unknown;
      if (prototype === Object.prototype || prototype === null) {
        result.push(value);
      }
    }
    if (value instanceof Map) {
      for (const [key, item] of value) {
        collectContainers(key, seen, result);
        collectContainers(item, seen, result);
      }
    } else if (value instanceof Set) {
      for (const item of value) {
        collectContainers(item, seen, result);
      }
    } else {
      for (const key of Object.keys(value)) {
        collectContainers((value as Record<string, unknown>)[key], seen, result);
      }
      if (value instanceof Error) {
        collectContainers(value.cause, seen, result);
      }
    }
  }

  function copyError(error: Error): Error {
    const copy =
      error instanceof AggregateError
        ? new AggregateError(copyValue(error.errors) as unknown[], error.message)
        : new (error.constructor as ErrorConstructor)(
            error.message,
            'cause' in error ? { cause: copyValue(error.cause) } : undefined,
          );
    const traits = ERROR_TRAITS.get(error);
    if (traits) {
      ERROR_TRAITS.set(copy, traits);
      return applyErrorTraits(copy, traits);
    }
    delete copy.stack;
    return copy;
  }

  // fast-check reuses generated values while it shrinks, so the links go on a copy.
  function copyValue(value: unknown): unknown {
    if (typeof value !== 'object' || value === null || REFERENCES.has(value) || LEAVES.has(value)) {
      return value;
    }
    const items = ITERABLE_ITEMS.get(value);
    if (items) {
      const copy = createIterable(copyValue(items) as unknown[]);
      for (const key of Object.keys(value)) {
        (copy as Record<string, unknown>)[key] = copyValue((value as Record<string, unknown>)[key]);
      }
      return copy;
    }
    if (Array.isArray(value)) {
      const copy: unknown[] = [];
      copy.length = value.length;
      for (const key of Object.keys(value)) {
        // Defined under the key itself. A key such as `8e6` is not an index, and
        // as a number it would make the array millions of items long.
        Object.defineProperty(copy, key, {
          value: copyValue(Reflect.get(value, key)),
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
      return copy;
    }
    if (value instanceof Map) {
      const copy = new Map<unknown, unknown>();
      for (const [key, item] of value) {
        copy.set(copyValue(key), copyValue(item));
      }
      return copy;
    }
    if (value instanceof Set) {
      const copy = new Set<unknown>();
      for (const item of value) {
        copy.add(copyValue(item));
      }
      return copy;
    }
    if (value instanceof Error) {
      return copyError(value);
    }
    const prototype = Object.getPrototypeOf(value) as unknown;
    if (prototype === Object.prototype || prototype === null) {
      const copy: object = Object.create(prototype) as object;
      for (const key of Object.keys(value)) {
        Object.defineProperty(copy, key, {
          value: copyValue((value as Record<string, unknown>)[key]),
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
      for (const symbol of SYMBOL_KEYS) {
        if (Object.hasOwn(value, symbol)) {
          (copy as Record<symbol, unknown>)[symbol] = copyValue(
            (value as Record<symbol, unknown>)[symbol],
          );
        }
      }
      return copy;
    }
    // Leaves are never linked into, so sharing them is safe.
    return value;
  }

  function linkContainers(source: unknown, links: [number, number, number][]): unknown {
    // Pick the arrays, plain objects, Maps and Sets in a fresh copy of the tree.
    const root = copyValue(source);
    const containers: object[] = [];
    collectContainers(root, new Set(), containers);
    if (containers.length === 0) {
      return root;
    }
    // Put a reference to one container inside another. Links to an ancestor make cycles.
    let index = 0;
    for (const [from, to, place] of links) {
      const holder = containers[from % containers.length];
      const target = containers[to % containers.length];
      if (Array.isArray(holder)) {
        insertItem(holder, place % (holder.length + 1), target);
      } else if (holder instanceof Map) {
        // The link goes among the entries, so entries follow a cycle.
        const entries = [...holder];
        // Some entries hold a container as the key too, so both parts are shared.
        const entryKey: unknown =
          place % 3 === 0 ? containers[(from + to) % containers.length] : `link${index}`;
        entries.splice(place % (entries.length + 1), 0, [entryKey, target]);
        holder.clear();
        for (const [key, value] of entries) {
          holder.set(key, value);
        }
      } else if (holder instanceof Set) {
        const items = [...holder];
        items.splice(place % (items.length + 1), 0, target);
        holder.clear();
        for (const item of items) {
          holder.add(item);
        }
      } else {
        // The link goes among the keys, so keys follow a cycle.
        const record = holder as Record<string, unknown>;
        const entries: [string, unknown][] = [];
        for (const key of Object.keys(record)) {
          entries.push([key, record[key]]);
          Reflect.deleteProperty(record, key);
        }
        // Some links take the key `__proto__`, so a cycle goes through it.
        const linkKey = place % 5 === 0 ? '__proto__' : `link${index}`;
        entries.splice(place % (entries.length + 1), 0, [linkKey, target]);
        for (const [key, value] of entries) {
          Object.defineProperty(record, key, {
            value,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        }
      }
      index++;
    }
    return root;
  }

  /**
   * Values that every serialization mode supports, with shared references and
   * cycles between their containers.
   */
  type ObjectFlag = 'freeze' | 'seal' | 'preventExtensions';

  // Freezes, seals or closes some plain objects and arrays, after the links
  // are in. seroval keeps these flags only on those containers.
  function applyFlags(root: unknown, flags: [number, ObjectFlag][]): unknown {
    const containers: object[] = [];
    collectContainers(root, new Set(), containers);
    const targets = containers;
    if (targets.length === 0) {
      return root;
    }
    for (const [index, flag] of flags) {
      const target = targets[index % targets.length];
      switch (flag) {
        case 'freeze':
          Object.freeze(target);
          break;
        case 'seal':
          Object.seal(target);
          break;
        default:
          Object.preventExtensions(target);
      }
    }
    return root;
  }

  function createValueArb(leaf: fc.Arbitrary<unknown>): fc.Arbitrary<unknown> {
    return fc
      .tuple(
        createTree(leaf),
        fc.array(fc.tuple(fc.nat(), fc.nat(), fc.nat()), { maxLength: 4 }),
        fc.array(
          fc.tuple(fc.nat(), fc.constantFrom<ObjectFlag>('freeze', 'seal', 'preventExtensions')),
          {
            maxLength: 2,
          },
        ),
      )
      .map(([root, links, flags]) => applyFlags(linkContainers(root, links), flags));
  }

  const valueArb = createValueArb(leafArb);

  /**
   * Values like `valueArb`, with the generated leaves of another module (a
   * plugin's values) mixed in among them, so they sit inside arrays, objects,
   * Maps, Sets, errors, cycles and shared references.
   */
  function createValueArbWith(extraLeaves: fc.Arbitrary<unknown>): fc.Arbitrary<unknown> {
    return createValueArb(
      fc.oneof({ weight: 3, arbitrary: leafArb }, { weight: 2, arbitrary: extraLeaves }),
    );
  }

  return {
    REFERENCE_IDS,
    REFERENCES,
    countReferenceCalls,
    valueArb,
    createValueArbWith,
    registerLeaf,
  };
}
