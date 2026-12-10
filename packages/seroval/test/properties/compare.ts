// oxlint-disable no-unsafe-type-assertion -- Each branch has checked the original's type.
import { SYMBOL_KEYS } from './arbitraries';
// A structural comparison for round trips. Vitest's `toStrictEqual` reads
// `value.constructor`, which an own `constructor` key replaces, and treats
// Error fields differently from how seroval rebuilds them. This one also checks
// that shared references and cycles come back with the same shape.

// What this comparison leaves out on purpose:
// - Extra own keys on a Date, RegExp, typed array, boxed primitive, Map or Set
//   (extra keys on Map and Set included). The generators never add them, and
//   seroval does not promise to keep them.
// - `RegExp.lastIndex`. It is state of a run, not part of the value.
// - Non-enumerable keys, other than the ones it names: `message`, `cause`,
//   `errors` and the symbol keys. Seroval sends only what it knows.
// - Getters and setters. The generators build data properties only, and
//   reading a getter would run code of the value.
// - The `stack` of an error in a mode run without `Feature.ErrorPrototypeStack`.

interface Pairs {
  // The values registered with `createReference`. They must come back as is.
  references: ReadonlySet<unknown>;
  // Hands a decoded and an original object to the caller, which may compare
  // them itself. Returning `true` skips the structural comparison.
  onPair: ((actual: object, expected: object) => boolean) | undefined;
  // The error stack is not compared when the mode was told to drop it.
  ignoreStack: boolean;
  // Original object to decoded object, and back.
  decoded: Map<object, object>;
  original: Map<object, object>;
}

const ERROR_BASES: ErrorConstructor[] = [
  EvalError,
  RangeError,
  ReferenceError,
  SyntaxError,
  TypeError,
  URIError,
  AggregateError as unknown as ErrorConstructor,
];

function getBaseConstructor(error: Error): ErrorConstructor {
  for (const base of ERROR_BASES) {
    if (error instanceof base) {
      return base;
    }
  }
  return Error;
}

function getBasePrototype(error: Error): object {
  return getBaseConstructor(error).prototype;
}

function getBaseName(error: Error): string {
  return getBaseConstructor(error).name;
}

function compareBytes(actual: ArrayBufferLike, expected: ArrayBufferLike): boolean {
  const left = new Uint8Array(actual);
  const right = new Uint8Array(expected);
  if (left.length !== right.length) {
    return false;
  }
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) {
      return false;
    }
  }
  return true;
}

function findKeyDifference(
  actual: object,
  expected: object,
  path: string,
  pairs: Pairs,
): string | undefined {
  // Seroval assigns back-references to cycles after the other keys, so the key
  // order may change.
  const actualKeys = Object.keys(actual);
  const expectedKeys = Object.keys(expected);
  if (actualKeys.join('\0') !== expectedKeys.join('\0')) {
    return `${path}: keys ${JSON.stringify(actualKeys)} instead of ${JSON.stringify(expectedKeys)}`;
  }
  for (const key of expectedKeys) {
    const difference = findDifferenceAt(
      (actual as Record<string, unknown>)[key],
      (expected as Record<string, unknown>)[key],
      `${path}[${JSON.stringify(key)}]`,
      pairs,
    );
    if (difference) {
      return difference;
    }
  }
  // Symbol keys are never in `Object.keys`.
  for (const symbol of SYMBOL_KEYS) {
    if (Object.hasOwn(actual, symbol) !== Object.hasOwn(expected, symbol)) {
      return `${path}[${String(symbol)}]: present on only one side`;
    }
    if (Object.hasOwn(expected, symbol)) {
      const difference = findDifferenceAt(
        (actual as Record<symbol, unknown>)[symbol],
        (expected as Record<symbol, unknown>)[symbol],
        `${path}[${String(symbol)}]`,
        pairs,
      );
      if (difference) {
        return difference;
      }
    }
  }
  return undefined;
}

function findEntryDifference(
  actual: Iterable<unknown>,
  expected: Iterable<unknown>,
  path: string,
  pairs: Pairs,
): string | undefined {
  const actualItems = [...actual];
  const expectedItems = [...expected];
  if (actualItems.length !== expectedItems.length) {
    return `${path}: ${actualItems.length} entries instead of ${expectedItems.length}`;
  }
  // The entries keep their order, also around a cycle.
  for (let i = 0; i < expectedItems.length; i++) {
    const difference = findDifferenceAt(actualItems[i], expectedItems[i], `${path}<${i}>`, pairs);
    if (difference) {
      return difference;
    }
  }
  return undefined;
}

function findObjectDifference(
  actual: object,
  expected: object,
  path: string,
  pairs: Pairs,
): string | undefined {
  if (expected instanceof Map) {
    return findEntryDifference(
      (actual as Map<unknown, unknown>).entries(),
      expected.entries(),
      path,
      pairs,
    );
  }
  if (expected instanceof Set) {
    return findEntryDifference(actual as Set<unknown>, expected, path, pairs);
  }
  if (expected instanceof Date) {
    return Object.is((actual as Date).getTime(), expected.getTime())
      ? undefined
      : `${path}: different time`;
  }
  if (expected instanceof RegExp) {
    const regexp = actual as RegExp;
    return regexp.source === expected.source && regexp.flags === expected.flags
      ? undefined
      : `${path}: ${String(regexp)} instead of ${String(expected)}`;
  }
  if (expected instanceof ArrayBuffer) {
    return compareBytes(actual as ArrayBuffer, expected) ? undefined : `${path}: different bytes`;
  }
  if (ArrayBuffer.isView(expected)) {
    const view = actual as ArrayBufferView;
    if (view.byteOffset !== expected.byteOffset || view.byteLength !== expected.byteLength) {
      return `${path}: different view range`;
    }
    return findDifferenceAt(view.buffer, expected.buffer, `${path}.buffer`, pairs);
  }
  if (expected instanceof Error) {
    const error = actual as Error;
    // A class that seroval does not know comes back as its built-in base, and
    // the name is the one the error shows. An own name is sent as it is, even
    // when it is the name of the base.
    const name =
      !Object.hasOwn(expected, 'name') && expected.name === getBaseName(expected)
        ? expected.constructor.name
        : expected.name;
    if (error.name !== name) {
      return `${path}: name ${JSON.stringify(error.name)} instead of ${JSON.stringify(name)}`;
    }
    // A message that is not a string is sent as one.
    const message = '' + (expected.message as unknown);
    if (error.message !== message) {
      return `${path}: message ${JSON.stringify(error.message)} instead of ${JSON.stringify(message)}`;
    }
    // A stack that the test removed is not sent, and the decoder makes its own.
    if (!pairs.ignoreStack && Object.hasOwn(expected, 'stack') && error.stack !== expected.stack) {
      return `${path}: stack ${JSON.stringify(error.stack)} instead of ${JSON.stringify(expected.stack)}`;
    }
    if ('cause' in error !== 'cause' in expected) {
      return `${path}: cause is ${'cause' in error ? 'present' : 'missing'}`;
    }
    const difference = findDifferenceAt(error.cause, expected.cause, `${path}.cause`, pairs);
    if (difference) {
      return difference;
    }
    // The fields the constructor does not set.
    for (const key of Object.keys(expected)) {
      // These are checked above.
      if (key === 'name' || key === 'message' || key === 'stack') {
        continue;
      }
      if (!Object.hasOwn(error, key)) {
        return `${path}: missing field ${JSON.stringify(key)}`;
      }
      const fieldDifference = findDifferenceAt(
        (error as unknown as Record<string, unknown>)[key],
        (expected as unknown as Record<string, unknown>)[key],
        `${path}[${JSON.stringify(key)}]`,
        pairs,
      );
      if (fieldDifference) {
        return fieldDifference;
      }
    }
    if (!(expected instanceof AggregateError)) {
      return undefined;
    }
    return findDifferenceAt(
      (error as AggregateError).errors,
      expected.errors,
      `${path}.errors`,
      pairs,
    );
  }
  if (Object.prototype.toString.call(expected).startsWith('[object Temporal.')) {
    // A Temporal value shows itself as an ISO string.
    const actualText = (actual as { toString(): string }).toString();
    const expectedText = (expected as { toString(): string }).toString();
    return actualText === expectedText
      ? undefined
      : `${path}: ${actualText} instead of ${expectedText}`;
  }
  if (Symbol.iterator in expected && Object.hasOwn(expected, Symbol.iterator)) {
    if (!Object.hasOwn(actual, Symbol.iterator)) {
      return `${path}: not iterable`;
    }
    const difference = findDifferenceAt(
      [...(actual as Iterable<unknown>)],
      [...(expected as Iterable<unknown>)],
      `${path}[Symbol.iterator]`,
      pairs,
    );
    if (difference) {
      return difference;
    }
  }
  if (
    expected instanceof String ||
    expected instanceof Number ||
    expected instanceof Boolean ||
    expected instanceof BigInt
  ) {
    return Object.is(actual.valueOf(), expected.valueOf())
      ? undefined
      : `${path}: different boxed value`;
  }
  return findKeyDifference(actual, expected, path, pairs);
}

function findDifferenceAt(
  actual: unknown,
  expected: unknown,
  path: string,
  pairs: Pairs,
): string | undefined {
  if (typeof expected !== 'object' || expected === null) {
    return Object.is(actual, expected)
      ? undefined
      : `${path}: ${String(actual)} instead of ${String(expected)}`;
  }
  if (typeof actual !== 'object' || actual === null) {
    return `${path}: ${String(actual)} instead of an object`;
  }
  if (pairs.references.has(expected)) {
    return actual === expected ? undefined : `${path}: a copy instead of the registered reference`;
  }
  // Each original object must map to exactly one decoded object, so shared
  // references stay shared and cycles stay cycles.
  const decoded = pairs.decoded.get(expected);
  if (decoded) {
    return decoded === actual ? undefined : `${path}: a copy instead of a shared reference`;
  }
  if (pairs.original.has(actual)) {
    return `${path}: a shared reference instead of a separate object`;
  }
  pairs.decoded.set(expected, actual);
  pairs.original.set(actual, expected);
  if (pairs.onPair?.(actual, expected)) {
    return undefined;
  }
  const prototype: unknown =
    expected instanceof Error ? getBasePrototype(expected) : Object.getPrototypeOf(expected);
  if (Object.getPrototypeOf(actual) !== prototype) {
    return `${path}: different prototype`;
  }
  if (
    Object.isFrozen(actual) !== Object.isFrozen(expected) ||
    Object.isSealed(actual) !== Object.isSealed(expected) ||
    Object.isExtensible(actual) !== Object.isExtensible(expected)
  ) {
    return `${path}: different object flags`;
  }
  if (Array.isArray(expected)) {
    if ((actual as unknown[]).length !== expected.length) {
      return `${path}: length ${(actual as unknown[]).length} instead of ${expected.length}`;
    }
    return findKeyDifference(actual, expected, path, pairs);
  }
  return findObjectDifference(actual, expected, path, pairs);
}

export type FindDifference = (
  actual: unknown,
  expected: unknown,
  options?: {
    ignoreStack?: boolean;
    onPair?: (actual: object, expected: object) => boolean;
  },
) => string | undefined;

/**
 * Creates the comparison for one copy of `seroval`. `references` holds the
 * values that copy registered with `createReference`.
 */
export function createComparison(references: ReadonlySet<unknown>): FindDifference {
  // Describes the first place where `actual` differs from `expected`, if any.
  return function findDifference(actual, expected, options = {}) {
    return findDifferenceAt(actual, expected, '$', {
      references,
      ignoreStack: !!options.ignoreStack,
      onPair: options.onPair,
      decoded: new Map(),
      original: new Map(),
    });
  };
}
