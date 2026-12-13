import { encodeArrayBuffer } from '../binary-neutral';
import {
  createIndexedValueNode,
  createReferenceNode,
  createWKSymbolNode,
} from '../base-primitives';
import { ALL_ENABLED, FeatureFlag } from '../compat';
import {
  DEFAULT_DEPTH_LIMIT,
  NIL,
  SerovalNodeType,
  SerovalTemporalType,
  isWellKnownSymbol,
} from '../constants';
import { SerovalError, SerovalParserError, SerovalUnsupportedTypeError } from '../errors';
import { createSerovalNode } from '../node';
import { type PluginAccessOptions, getPlainObjectPlugins } from '../plugin';
import { getReferenceID } from '../reference';
import { ASYNC_ITERATOR, ITERATOR, SPECIAL_REFS, SpecialReference } from '../special-reference';
import { SYM_ASYNC_ITERATOR, SYM_ITERATOR } from '../symbols';
import type {
  SerovalArrayBufferNode,
  SerovalAsyncIteratorFactoryNode,
  SerovalIndexedValueNode,
  SerovalIteratorFactoryNode,
  SerovalMapNode,
  SerovalNode,
  SerovalNullConstructorNode,
  SerovalObjectNode,
  SerovalObjectRecordNode,
  SerovalPromiseConstructorNode,
  SerovalReferenceNode,
  SerovalSpecialReferenceNode,
  SerovalWKSymbolNode,
} from '../types';
import { getObjectFlag } from '../utils/get-object-flag';
import {
  type ArrayBufferViewState,
  isViewSubclass,
  readArrayBufferView,
} from '../utils/typed-array';
import { formatErrorPath } from './error-path';

export interface BaseParserContextOptions extends PluginAccessOptions {
  disabledFeatures?: number;
  refs?: Map<unknown, number>;
  depthLimit?: number;
  /** Copy each typed array or DataView's visible bytes into its own buffer. */
  compactArrayBufferViews?: boolean;
}

export interface BaseParserContext extends PluginAccessOptions {
  // The plugins tested for plain objects. See `getObjectPlugins`.
  plainObjectPlugins: PluginAccessOptions['plugins'];

  marked: Set<number>;

  // How many times `markParserRef` ran. A stream event or an async iterable
  // marks its own stream without it, so the count only follows shared values.
  sharedRefs: number;

  refs: Map<unknown, number>;

  features: number;

  depthLimit: number;
  compactArrayBufferViews: boolean;
}

export function createBaseParserContext(options: BaseParserContextOptions): BaseParserContext {
  return {
    plugins: options.plugins,
    plainObjectPlugins: getPlainObjectPlugins(options.plugins),
    marked: new Set(),
    sharedRefs: 0,
    features: ALL_ENABLED ^ (options.disabledFeatures ?? 0),
    refs: options.refs ?? new Map<unknown, number>(),
    // oxlint-disable-next-line prefer-nullish-coalescing -- A zero limit falls back to the default.
    depthLimit: options.depthLimit || DEFAULT_DEPTH_LIMIT,
    compactArrayBufferViews: options.compactArrayBufferViews ?? false,
  };
}

/**
 * Returns the plugins to test for an object. Plain objects, whose prototype is
 * `Object.prototype`, skip the plugins that set `skipPlainObjects`. Checking
 * the prototype as well as `constructor` keeps instances whose prototype has
 * no own `constructor` property from skipping those plugins.
 */
export function getObjectPlugins(
  ctx: BaseParserContext,
  current: object,
  currentClass: unknown,
): PluginAccessOptions['plugins'] {
  return currentClass === Object && Object.getPrototypeOf(current) === Object.prototype
    ? ctx.plainObjectPlugins
    : ctx.plugins;
}

/**
 * Ensures that the value (based on an identifier) has been visited by the parser.
 * @param ctx
 * @param id
 */
export function markParserRef(ctx: BaseParserContext, id: number): void {
  ctx.sharedRefs++;
  ctx.marked.add(id);
}

/**
 * Creates an identifier for a value
 * @param ctx
 * @param current
 */
export function createIndexForValue(ctx: BaseParserContext, current: unknown): number {
  const id = ctx.refs.size;
  ctx.refs.set(current, id);
  return id;
}

/**
 * Removes the ids registered from `size` on. A parse that fails emits none of
 * them, so a caller-owned map must not keep them for later calls.
 */
export function rollbackRefs(refs: Map<unknown, number>, size: number): void {
  if (refs.size > size) {
    for (const [value, id] of refs) {
      if (id >= size) {
        refs.delete(value);
      }
    }
  }
}

// Development messages without the path suffix, so each level can rewrite it.
const BASE_MESSAGES = new WeakMap<Error, string>();

// Wrappers made only to carry a path around an error
// that is not from seroval. The stream mode hands that error to `onError`.
const PATH_WRAPPERS = new WeakSet<Error>();

/** The error a wrapper made by `addErrorPath` was made around, else the error. */
export function unwrapPathError(error: unknown): unknown {
  return error instanceof SerovalError && PATH_WRAPPERS.has(error) ? error.cause : error;
}

function canAddPath(error: SerovalError): boolean {
  if (!Object.isExtensible(error)) {
    return false;
  }
  const path: unknown = error.path;
  return path === undefined || (Array.isArray(path) && Object.isExtensible(path));
}

/**
 * Prepends the segments of one container to the path of an error that passes
 * up through a parser, and returns the error to throw. It runs only on throw.
 * Only a `SerovalError` gets a path. Any other value, and a seroval error that
 * cannot take one, is wrapped in a `SerovalParserError` first and stays
 * reachable as its `cause`, so nothing the user threw is written to.
 */
export function addErrorPath(error: unknown, first: string | number, second?: string): unknown {
  let target: SerovalError;
  if (error instanceof SerovalError && canAddPath(error)) {
    target = error;
  } else {
    target = new SerovalParserError(error);
    if (!(error instanceof SerovalError)) {
      PATH_WRAPPERS.add(target);
    }
    if (!import.meta.env.PROD && target.path) {
      // The constructor added the suffix of the path it copied; start over.
      const suffix = '\n\nAt ' + formatErrorPath(target.path);
      BASE_MESSAGES.set(target, target.message.slice(0, target.message.length - suffix.length));
    }
  }
  if (second === undefined) {
    if (target.path) {
      target.path.unshift(first);
    } else {
      target.path = [first];
    }
  } else if (target.path) {
    target.path.unshift(first, second);
  } else {
    target.path = [first, second];
  }
  if (!import.meta.env.PROD) {
    const base = BASE_MESSAGES.get(target) ?? target.message;
    BASE_MESSAGES.set(target, base);
    target.message = base + '\n\nAt ' + formatErrorPath(target.path);
  }
  return target;
}

export function getNodeForIndexedValue(
  ctx: BaseParserContext,
  current: unknown,
): number | SerovalIndexedValueNode {
  const registeredId = ctx.refs.get(current);
  if (registeredId != null) {
    markParserRef(ctx, registeredId);
    return createIndexedValueNode(registeredId);
  }
  return createIndexForValue(ctx, current);
}

export function getReferenceNode(
  ctx: BaseParserContext,
  current: unknown,
): number | SerovalIndexedValueNode | SerovalReferenceNode {
  const indexed = getNodeForIndexedValue(ctx, current);
  if (typeof indexed !== 'number') {
    return indexed;
  }
  const referenceId = getReferenceID(current);
  return referenceId === undefined ? indexed : createReferenceNode(indexed, referenceId);
}

/**
 * Parsing methods
 */
export function parseWellKnownSymbol(
  ctx: BaseParserContext,
  current: symbol,
): SerovalIndexedValueNode | SerovalWKSymbolNode | SerovalReferenceNode {
  const ref = getReferenceNode(ctx, current);
  if (typeof ref !== 'number') {
    return ref;
  }
  if (isWellKnownSymbol(current)) {
    return createWKSymbolNode(ref, current);
  }
  throw new SerovalUnsupportedTypeError(current);
}

export function parseSpecialReference(
  ctx: BaseParserContext,
  ref: SpecialReference,
): SerovalIndexedValueNode | SerovalSpecialReferenceNode {
  const result = getNodeForIndexedValue(ctx, SPECIAL_REFS[ref]);
  if (typeof result !== 'number') {
    return result;
  }
  return createSerovalNode(SerovalNodeType.SpecialReference, result, ref);
}

export function parseIteratorFactory(
  ctx: BaseParserContext,
): SerovalIndexedValueNode | SerovalIteratorFactoryNode {
  const result = getNodeForIndexedValue(ctx, ITERATOR);
  if (typeof result !== 'number') {
    return result;
  }
  return createSerovalNode(
    SerovalNodeType.IteratorFactory,
    result,
    NIL,
    NIL,
    NIL,
    NIL,
    NIL,
    NIL,
    parseWellKnownSymbol(ctx, SYM_ITERATOR),
  );
}

export function parseAsyncIteratorFactory(
  ctx: BaseParserContext,
): SerovalIndexedValueNode | SerovalAsyncIteratorFactoryNode {
  const result = getNodeForIndexedValue(ctx, ASYNC_ITERATOR);
  if (typeof result !== 'number') {
    return result;
  }
  return createSerovalNode(SerovalNodeType.AsyncIteratorFactory, result, NIL, NIL, NIL, NIL, NIL, [
    parseSpecialReference(ctx, SpecialReference.PromiseConstructor),
    parseWellKnownSymbol(ctx, SYM_ASYNC_ITERATOR),
  ]);
}

export function getTemporalType(currentClass: unknown): SerovalTemporalType | undefined {
  switch (currentClass) {
    case Temporal.Instant:
      return SerovalTemporalType.Instant;
    case Temporal.Duration:
      return SerovalTemporalType.Duration;
    case Temporal.PlainDate:
      return SerovalTemporalType.PlainDate;
    case Temporal.PlainDateTime:
      return SerovalTemporalType.PlainDateTime;
    case Temporal.PlainMonthDay:
      return SerovalTemporalType.PlainMonthDay;
    case Temporal.PlainTime:
      return SerovalTemporalType.PlainTime;
    case Temporal.PlainYearMonth:
      return SerovalTemporalType.PlainYearMonth;
    case Temporal.ZonedDateTime:
      return SerovalTemporalType.ZonedDateTime;
    default:
      return NIL;
  }
}

export const enum ObjectKind {
  Unsupported = 0,
  PlainObject = 1,
  NullObject = 2,
  Date = 3,
  Error = 4,
  AggregateError = 5,
  Boxed = 6,
  ArrayBuffer = 7,
  TypedArray = 8,
  BigIntTypedArray = 9,
  DataView = 10,
  Map = 11,
  Set = 12,
  Promise = 13,
  RegExp = 14,
  Temporal = 15,
  Iterable = 16,
}

export function getObjectClass(current: object): unknown {
  // The class comes from the prototype, never from `current.constructor`: an
  // own `constructor` property on the value could name any class, such as
  // `{ constructor: Date }`.
  const proto = Object.getPrototypeOf(current) as object | null;
  if (proto === null) {
    return NIL;
  }
  if (proto === Object.prototype) {
    return Object;
  }
  const currentClass: unknown = proto.constructor;
  // A class counts only when `proto` is its own prototype. Otherwise an
  // intermediate prototype like `Object.create({ constructor: Date })`, or a
  // polluted `Object.prototype.constructor`, could name it. Prototypes that
  // reach the real `Object.prototype.constructor` stay plain objects, and
  // prototypes with no class (null-prototype chains, generator objects) keep
  // whatever non-function value they have.
  if (
    typeof currentClass !== 'function' ||
    currentClass === Object ||
    currentClass.prototype === proto
  ) {
    return currentClass;
  }
  return proto;
}

/**
 * Decides how an object is parsed. Shared by the sync, stream and async
 * parsers so the class checks and feature gates live in one place.
 */
export function getObjectKind(
  current: object,
  currentClass: unknown,
  features: number,
): ObjectKind {
  switch (currentClass) {
    case Object:
      return ObjectKind.PlainObject;
    case NIL:
      return ObjectKind.NullObject;
    case Date:
      return ObjectKind.Date;
    case Error:
    case EvalError:
    case RangeError:
    case ReferenceError:
    case SyntaxError:
    case TypeError:
    case URIError:
      return ObjectKind.Error;
    case Number:
    case Boolean:
    case String:
    case BigInt:
      return ObjectKind.Boxed;
    case ArrayBuffer:
      return ObjectKind.ArrayBuffer;
    case Int8Array:
    case Int16Array:
    case Int32Array:
    case Uint8Array:
    case Uint16Array:
    case Uint32Array:
    case Uint8ClampedArray:
    case Float32Array:
    case Float64Array:
      return ObjectKind.TypedArray;
    case DataView:
      return ObjectKind.DataView;
    case Map:
      return ObjectKind.Map;
    case Set:
      return ObjectKind.Set;
    default:
      break;
  }
  if (currentClass === Promise || current instanceof Promise) {
    return ObjectKind.Promise;
  }
  if (features & FeatureFlag.RegExp && currentClass === RegExp) {
    return ObjectKind.RegExp;
  }
  if (
    features & FeatureFlag.BigIntTypedArray &&
    (currentClass === BigInt64Array || currentClass === BigUint64Array)
  ) {
    return ObjectKind.BigIntTypedArray;
  }
  if (
    features & FeatureFlag.AggregateError &&
    typeof AggregateError !== 'undefined' &&
    (currentClass === AggregateError || current instanceof AggregateError)
  ) {
    return ObjectKind.AggregateError;
  }
  if (
    features & FeatureFlag.Temporal &&
    typeof Temporal !== 'undefined' &&
    getTemporalType(currentClass) != null
  ) {
    return ObjectKind.Temporal;
  }
  // Subclasses of typed arrays and DataView, such as Node's Buffer, are parsed
  // as their base type, so the typed array size limit applies to them too.
  if (ArrayBuffer.isView(current)) {
    if (current instanceof DataView) {
      return ObjectKind.DataView;
    }
    // The serializers name the type by tag, so the output never carries a name
    // taken from the value.
    if (!(current instanceof BigInt64Array || current instanceof BigUint64Array)) {
      return ObjectKind.TypedArray;
    }
    if (features & FeatureFlag.BigIntTypedArray) {
      return ObjectKind.BigIntTypedArray;
    }
  }
  // Slow path. Errors and iterables have very broad implementations.
  if (current instanceof Error) {
    return ObjectKind.Error;
  }
  if (SYM_ITERATOR in current || SYM_ASYNC_ITERATOR in current) {
    return ObjectKind.Iterable;
  }
  return ObjectKind.Unsupported;
}

export function createObjectNode(
  id: number,
  current: Record<string, unknown>,
  empty: boolean,
  record: SerovalObjectRecordNode,
): SerovalObjectNode | SerovalNullConstructorNode {
  return createSerovalNode(
    empty ? SerovalNodeType.NullConstructor : SerovalNodeType.Object,
    id,
    NIL,
    NIL,
    NIL,
    record,
    NIL,
    NIL,
    NIL,
    NIL,
    getObjectFlag(current),
  );
}

/**
 * Gets the sentinel node for a Map. Call it before parsing the entries, so
 * that an outer Map declares the sentinel before any Map inside it uses it.
 */
export function parseMapSentinel(
  ctx: BaseParserContext,
): SerovalIndexedValueNode | SerovalSpecialReferenceNode {
  return parseSpecialReference(ctx, SpecialReference.MapSentinel);
}

export function createMapNode(
  id: number,
  current: Map<unknown, unknown>,
  sentinel: SerovalIndexedValueNode | SerovalSpecialReferenceNode,
  k: SerovalNode[],
  v: SerovalNode[],
): SerovalMapNode {
  return createSerovalNode(
    SerovalNodeType.Map,
    id,
    NIL,
    NIL,
    NIL,
    NIL,
    { k, v },
    NIL,
    sentinel,
    NIL,
    getObjectFlag(current),
  );
}

export function createPromiseConstructorNode(
  ctx: BaseParserContext,
  id: number,
  resolver: number,
): SerovalPromiseConstructorNode {
  return createSerovalNode(
    SerovalNodeType.PromiseConstructor,
    id,
    resolver,
    NIL,
    NIL,
    NIL,
    NIL,
    NIL,
    parseSpecialReference(ctx, SpecialReference.PromiseConstructor),
  );
}

export function getArrayBufferView(
  ctx: BaseParserContext,
  current: ArrayBufferView,
  isDataView: boolean,
): ArrayBufferViewState {
  const view = readArrayBufferView(current, isDataView);
  // A subclass such as Node's Buffer is always compacted: small Buffers share
  // one pool of memory, and sending the whole pool would send other Buffers'
  // contents.
  if (!ctx.compactArrayBufferViews && !isViewSubclass(current, isDataView)) {
    return view;
  }
  // Copy only the bytes the view covers, so the output holds no unrelated
  // parts of the buffer.
  return {
    buffer: new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice().buffer,
    byteOffset: 0,
    byteLength: view.byteLength,
    length: view.length,
  };
}

export function createArrayBufferNode(
  ctx: BaseParserContext,
  id: number,
  current: ArrayBuffer,
): SerovalArrayBufferNode {
  return createSerovalNode(
    SerovalNodeType.ArrayBuffer,
    id,
    encodeArrayBuffer(current),
    NIL,
    NIL,
    NIL,
    NIL,
    NIL,
    parseSpecialReference(ctx, SpecialReference.ArrayBufferConstructor),
  );
}
