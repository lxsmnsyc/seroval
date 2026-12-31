import { decodeArrayBuffer } from '../binary-neutral';
import { isArrayIndexKey } from '../utils/array-properties';
import { constructError } from '../utils/error';
import { ALL_ENABLED, FeatureFlag } from '../compat';
import type { BigIntTypedArrayValue, TypedArrayValue } from '../constants';
import {
  BIG_INT_TYPED_ARRAY_CONSTRUCTOR,
  CONSTANT_VAL,
  DEFAULT_DEPTH_LIMIT,
  ERROR_CONSTRUCTOR,
  NIL,
  SYMBOL_REF,
  SerovalNodeType,
  SerovalObjectFlags,
  TEMPORAL_TYPE_NAME,
  TYPED_ARRAY_CONSTRUCTOR,
} from '../constants';
import { PROMISE_CONSTRUCTOR, type PromiseConstructorResolver } from '../constructors';
import { getDevMessage, getProdMessage } from '../error-catalog';
import {
  SerovalBase64LimitError,
  SerovalConflictedNodeIdError,
  SerovalDepthLimitError,
  SerovalDeserializationError,
  SerovalMalformedNodeError,
  SerovalMissingInstanceError,
  SerovalMissingPluginError,
  SerovalPluginValidationError,
  SerovalUnsupportedNodeError,
} from '../errors';
import type { PluginAccessOptions } from '../plugin';
import { getReference } from '../reference';
import { type Sequence, createSequence, isSequence, sequenceToIterator } from '../sequence';
import type { StreamListener } from '../stream';
import { Stream, isStream, streamToAsyncIterable } from '../stream';
import { deserializeString } from '../string';
import { SYM_ASYNC_ITERATOR, SYM_ITERATOR } from '../symbols';
import type {
  SerovalAggregateErrorNode,
  SerovalArrayBufferNode,
  SerovalArrayNode,
  SerovalAsyncIteratorFactoryInstanceNode,
  SerovalAsyncIteratorFactoryNode,
  SerovalBigIntTypedArrayNode,
  SerovalBoxedNode,
  SerovalDataViewNode,
  SerovalDateNode,
  SerovalErrorNode,
  SerovalIndexedValueNode,
  SerovalIteratorFactoryInstanceNode,
  SerovalIteratorFactoryNode,
  SerovalMapNode,
  SerovalNode,
  SerovalNullConstructorNode,
  SerovalObjectNode,
  SerovalObjectRecordNode,
  SerovalPluginNode,
  SerovalPromiseConstructorNode,
  SerovalPromiseNode,
  SerovalPromiseRejectNode,
  SerovalPromiseResolveNode,
  SerovalReferenceNode,
  SerovalRegExpNode,
  SerovalSequenceNode,
  SerovalSetNode,
  SerovalStreamConstructorNode,
  SerovalStreamNextNode,
  SerovalStreamReturnNode,
  SerovalStreamThrowNode,
  SerovalTemporalNode,
  SerovalTypedArrayNode,
} from '../types';
import type { Validator } from '../validator';
import { isValidKey, isValidSymbol } from '../utils/valid-properties';
import { isForeignThenable, isThenMethod, isThenable } from '../utils/thenable';
import { isIdInRange } from '../id-range';

const DEFAULT_MAX_BASE64_LENGTH = 1_000_000; // ~0.75MB decoded
const MAX_BIGINT_LENGTH = 10_000;
const MAX_REGEXP_SOURCE_LENGTH = 20_000;

function applyObjectFlag(obj: unknown, flag: SerovalObjectFlags): unknown {
  switch (flag) {
    case SerovalObjectFlags.Frozen:
      return Object.freeze(obj);
    case SerovalObjectFlags.NonExtensible:
      return Object.preventExtensions(obj);
    case SerovalObjectFlags.Sealed:
      return Object.seal(obj);
    default:
      return obj;
  }
}

type AssignableValue = AggregateError | Error | Iterable<unknown>;
type AssignableNode = SerovalAggregateErrorNode | SerovalErrorNode | SerovalArrayNode;

export interface BaseDeserializerContextOptions extends PluginAccessOptions {
  refs?: Map<number, unknown>;
  features?: number;
  disabledFeatures?: number;
  depthLimit?: number;
  /** Maximum encoded characters per ArrayBuffer. Defaults to 1,000,000. */
  maxBase64Length?: number;
  /**
   * Most Unicode property escapes, such as `\p{L}`, that the RegExp values of
   * all calls with the same `refs` may hold. Emoji sequence properties count
   * as 16. Defaults to 1,024.
   */
  maxSessionRegExpEscapes?: number;
}

export interface BaseDeserializerContext extends PluginAccessOptions {
  /**
   * Mapping ids to values
   */
  refs: Map<number, unknown> & {
    types: Map<number, SerovalNodeType>;
    /** Unicode property escapes that every call with this map used. */
    regexpEscapes: number;
  };
  features: number;
  depthLimit: number;
  maxBase64Length: number;
  maxSessionRegExpEscapes: number;
  /**
   * Unicode property escapes left for the RegExp nodes of the current call.
   * The engine builds each one eagerly, so they are counted across nodes.
   */
  regexpPropertyEscapes: number;
  /**
   * Ids of promise resolvers and streams that were created but not yet
   * settled. Only maintained by `createCrossDeserializer`.
   */
  pending?: Set<number>;
  /**
   * Promise settlements of the current call. They run only once the whole
   * value is built.
   */
  settlements: PromiseSettlement[];
  // Ids declared in `refs` so far, counting earlier payloads that share it.
  declaredIds: number;
}

interface PromiseSettlement {
  resolver: Pick<PromiseConstructorResolver, 's' | 'f'>;
  success: boolean;
  value: unknown;
  node: SerovalNode;
  /** The resolver id of a `PromiseConstructor`, to clear from `pending`. */
  id: number | undefined;
}

// Each escape such as `\p{L}` or `\p{RGI_Emoji}` can cost the engine a large
// share of a millisecond to build, so one call builds only a few dozen.
const MAX_REGEXP_PROPERTY_ESCAPES = 32;
// Default for all the calls that share `refs`. A long stream of records would
// otherwise build a few dozen per record without end.
const DEFAULT_MAX_SESSION_REGEXP_ESCAPES = 1024;
const REGEXP_PROPERTY_ESCAPE = /\\[pP]\{/g;
// The emoji properties of strings (`\p{RGI_Emoji}` and its sequences, `v`
// mode only) cost the engine many times more than other property escapes,
// so each one takes this many units of the budget.
const REGEXP_EMOJI_ESCAPE_COST = 16;
const REGEXP_EMOJI_ESCAPE = /\\p\{RGI_Emoji/g;

export function createBaseDeserializerContext(
  options: BaseDeserializerContextOptions,
): BaseDeserializerContext {
  const maxBase64Length = options.maxBase64Length ?? DEFAULT_MAX_BASE64_LENGTH;
  if (!Number.isSafeInteger(maxBase64Length) || maxBase64Length < 0) {
    // An invalid option is a mistake in how the API is called, so it stays a
    // standard error that carries its catalog code.
    const error = new RangeError(
      import.meta.env.PROD
        ? getProdMessage('SRV019')
        : getDevMessage('SRV019', { value: maxBase64Length }),
    );
    throw Object.assign(error, { code: 'SRV019' });
  }
  const maxSessionRegExpEscapes =
    options.maxSessionRegExpEscapes ?? DEFAULT_MAX_SESSION_REGEXP_ESCAPES;
  if (!Number.isSafeInteger(maxSessionRegExpEscapes) || maxSessionRegExpEscapes < 0) {
    const error = new RangeError(
      import.meta.env.PROD
        ? getProdMessage('SRV030')
        : getDevMessage('SRV030', { value: maxSessionRegExpEscapes }),
    );
    throw Object.assign(error, { code: 'SRV030' });
  }
  const refs = options.refs ?? new Map<number, unknown>();
  if (!('types' in refs)) {
    Object.assign(refs, {
      types: new Map(),
      regexpEscapes: 0,
    });
  }
  return {
    plugins: options.plugins,
    refs: refs as BaseDeserializerContext['refs'],
    features: options.features ?? ALL_ENABLED ^ (options.disabledFeatures ?? 0),
    // oxlint-disable-next-line prefer-nullish-coalescing -- A zero limit falls back to the default.
    depthLimit: options.depthLimit || DEFAULT_DEPTH_LIMIT,
    maxBase64Length,
    maxSessionRegExpEscapes,
    regexpPropertyEscapes: MAX_REGEXP_PROPERTY_ESCAPES,
    settlements: [],
    declaredIds: refs.size,
  };
}

export interface VanillaDeserializerContextOptions extends Omit<
  BaseDeserializerContextOptions,
  'refs'
> {
  markedRefs: number[] | Set<number>;
}

interface MarkedIds {
  has(id: number): boolean;
}

/**
 * Keeps the marked ids sorted and searches them. They come from the input,
 * so they are not hashed: see `isIdInRange`.
 */
function createMarkedIds(source: Iterable<number>): MarkedIds {
  const ids: number[] = [];
  for (const id of source) {
    ids.push(id);
  }
  ids.sort(compareNumbers);
  return {
    has(id) {
      let low = 0;
      let high = ids.length - 1;
      while (low <= high) {
        const middle = (low + high) >>> 1;
        const value = ids[middle];
        if (value === id) {
          return true;
        }
        if (value < id) {
          low = middle + 1;
        } else {
          high = middle - 1;
        }
      }
      return false;
    },
  };
}

function compareNumbers(a: number, b: number): number {
  return a - b;
}

export interface VanillaDeserializerContext {
  base: BaseDeserializerContext;
  marked: MarkedIds;
}

export function createVanillaDeserializerContext(
  options: VanillaDeserializerContextOptions,
): VanillaDeserializerContext {
  return {
    base: createBaseDeserializerContext(options),
    marked: createMarkedIds(options.markedRefs),
  };
}

export interface CrossDeserializerContext {
  base: BaseDeserializerContext;
  marked?: undefined;
}

export type CrossDeserializerContextOptions = BaseDeserializerContextOptions;

export function createCrossDeserializerContext(
  options: CrossDeserializerContextOptions,
): CrossDeserializerContext {
  return {
    base: createBaseDeserializerContext(options),
    // Do not read an inherited `marked` accessor when registering references.
    marked: undefined,
  };
}

type DeserializerContext = VanillaDeserializerContext | CrossDeserializerContext;

export interface DeserializePluginContext {
  deserialize<T>(node: SerovalNode): T;
}

function guardIndexedValue(ctx: BaseDeserializerContext, id: number): void {
  const node = { t: SerovalNodeType.IndexedValue, i: id } as SerovalNode;
  if (id < 0 || !Number.isInteger(id)) {
    throw new SerovalMalformedNodeError(node, 'id must be a non-negative integer');
  }
  if (!isIdInRange(id, ctx.declaredIds)) {
    throw new SerovalMalformedNodeError(node, 'id is too far past the ids declared before it');
  }
  if (ctx.refs.has(id)) {
    throw new SerovalConflictedNodeIdError(node);
  }
  ctx.declaredIds++;
}

const ignoreRejection = (): void => {};

function assignIndexedValue<T>(ctx: DeserializerContext, id: number, value: T): T {
  guardIndexedValue(ctx.base, id);
  // The payload can hold a rejected promise that the caller never reads, such
  // as a field it ignores, and a session can reject a pending promise on
  // `abort`. Mark each promise as handled so it does not cause an unhandled
  // rejection, which stops the process by default. Code that awaits the
  // promise still gets the rejection.
  if (value instanceof Promise) {
    value.catch(ignoreRejection);
  }
  const marked = ctx.marked;
  if (!marked || marked.has(id)) {
    ctx.base.refs.set(id, value);
  }
  return value;
}

function deserializeIndexedValue(ctx: DeserializerContext, node: SerovalIndexedValueNode): unknown {
  const refs = ctx.base.refs;
  // A node stores its value under its id before any node refers to it. A
  // factory node stores `undefined`, which `has` still counts.
  if (!refs.has(node.i)) {
    throw new SerovalMalformedNodeError(node, 'reference to an id that is not declared');
  }
  return refs.get(node.i);
}

function deserializeKnownValue<T extends Record<string, unknown>, K extends keyof T>(
  node: SerovalNode,
  record: T,
  key: K,
): T[K] {
  if (Object.hasOwn(record, key)) {
    return record[key];
  }
  throw new SerovalMalformedNodeError(node, 'value is not a known one');
}

function deserializeReference(ctx: DeserializerContext, node: SerovalReferenceNode): unknown {
  const value = getReference(deserializeString(node.s));
  if (isForeignThenable(value)) {
    throw new SerovalMalformedNodeError(node, 'a reference cannot be a thenable');
  }
  return assignIndexedValue(ctx, node.i, value);
}

// A node's element list arrives from untrusted input. Without this check a
// non-array such as `{"length":1e9}` (or `{"length":"Infinity"}`) is accepted:
// its `length` drives allocation and iteration with no matching data on the
// wire, so a tiny payload forces unbounded work. A genuine list can only be as
// large as the elements actually present in the input.
function validateNodeList(node: SerovalNode | SerovalObjectRecordNode, list: unknown): void {
  if (!Array.isArray(list)) {
    throw new SerovalMalformedNodeError(node, 'expected a list');
  }
}

function deserializeArray(
  ctx: DeserializerContext,
  depth: number,
  node: SerovalArrayNode,
): unknown[] {
  const items = node.a;
  validateNodeList(node, items);
  const len = items.length;
  const result: unknown[] = assignIndexedValue(ctx, node.i, new Array<unknown>(len));
  for (let i = 0, item: SerovalNode | 0; i < len; i++) {
    item = items[i];
    if (item) {
      result[i] = deserialize(ctx, depth, item);
    }
  }
  deserializeDictionary(ctx, depth, node, result);
  applyObjectFlag(result, node.o);
  return result;
}

/**
 * The properties of an array node are the string keys that are not indices.
 * An index would replace an item, and `length` would resize the array or
 * throw. A symbol such as `Symbol.iterator` would make the array iterate other
 * values than its items. A key can be a node, so the decoded keys are checked.
 */
function validateArrayFields(
  node: SerovalArrayNode,
  fields: Record<string | symbol, unknown>,
): void {
  if (Object.getOwnPropertySymbols(fields).length > 0) {
    throw new SerovalMalformedNodeError(node, 'an array property cannot be a symbol');
  }
  for (const key of Object.keys(fields)) {
    if (key === 'length' || isArrayIndexKey(key)) {
      throw new SerovalMalformedNodeError(node, 'an array property cannot be an index or length');
    }
  }
}

function assignStringProperty(
  node: SerovalNode,
  object: Record<string | symbol, unknown>,
  key: string,
  value: unknown,
): void {
  // Checked on the decoded value, whatever node made it, so no node type can
  // turn the object into a thenable.
  if (isThenMethod(key, value)) {
    throw new SerovalMalformedNodeError(node, 'an object cannot have a then method');
  }
  if (isValidKey(key)) {
    object[key] = value;
  } else {
    Object.defineProperty(object, key, {
      value,
      configurable: true,
      enumerable: true,
      writable: true,
    });
  }
}

// Stands for a string key, which matches no iterator symbol.
const SYM_NONE = Symbol();

function validatePropertyValue(key: symbol, value: SerovalNode): void {
  // An iterator factory instance decodes to a function. The parser writes it
  // only under its own well-known symbol, so any other key is forged input.
  // Under a key such as `then` it would make the object a thenable.
  //
  // And the parser writes nothing else under those two symbols. A loop over
  // the object calls what is there, so any other node is forged input too: a
  // reference node would have the loop call a function that the application
  // registered for something else.
  if (
    (value.t === SerovalNodeType.IteratorFactoryInstance) !== (key === SYM_ITERATOR) ||
    (value.t === SerovalNodeType.AsyncIteratorFactoryInstance) !== (key === SYM_ASYNC_ITERATOR)
  ) {
    throw new SerovalMalformedNodeError(value);
  }
}

function assignProperty(
  ctx: DeserializerContext,
  depth: number,
  object: Record<string | symbol, unknown>,
  key: string | SerovalNode,
  value: SerovalNode,
): void {
  if (typeof key === 'string') {
    validatePropertyValue(SYM_NONE, value);
    assignStringProperty(value, object, deserializeString(key), deserialize(ctx, depth, value));
  } else {
    const actual = deserialize(ctx, depth, key);
    switch (typeof actual) {
      case 'string':
        validatePropertyValue(SYM_NONE, value);
        assignStringProperty(value, object, actual, deserialize(ctx, depth, value));
        break;
      case 'symbol':
        if (isValidSymbol(actual)) {
          validatePropertyValue(actual, value);
          object[actual] = deserialize(ctx, depth, value);
        }
        break;
      default:
        throw new SerovalMalformedNodeError(key, 'property key must be a string or a symbol');
    }
  }
}

function assignNodeType(ctx: DeserializerContext, id: number, type: SerovalNodeType): void {
  ctx.base.refs.types.set(id, type);
}

function validateNodeType(
  ctx: DeserializerContext,
  node: SerovalNode,
  id: number,
  type: SerovalNodeType,
): asserts id is SerovalNodeType {
  if (ctx.base.refs.types.get(id) !== type) {
    throw new SerovalMalformedNodeError(node, 'the node it refers to has a different type');
  }
}

function deserializeProperties(
  ctx: DeserializerContext,
  depth: number,
  node: SerovalObjectRecordNode,
  result: Record<string | symbol, unknown>,
): Record<string | symbol, unknown> {
  const keys = node.k;
  validateNodeList(node, keys);
  validateNodeList(node, node.v);
  const len = keys.length;
  if (len > 0) {
    for (let i = 0, vals = node.v; i < len; i++) {
      assignProperty(ctx, depth, result, keys[i], vals[i]);
    }
  }
  return result;
}

function deserializeObject(
  ctx: DeserializerContext,
  depth: number,
  node: SerovalObjectNode | SerovalNullConstructorNode,
): Record<string, unknown> {
  const result = assignIndexedValue(
    ctx,
    node.i,
    (node.t === SerovalNodeType.Object ? {} : Object.create(null)) as Record<string, unknown>,
  );
  deserializeProperties(ctx, depth, node.p, result);
  applyObjectFlag(result, node.o);
  return result;
}

function deserializeDate(ctx: DeserializerContext, node: SerovalDateNode): Date {
  return assignIndexedValue(ctx, node.i, new Date(node.s));
}

function deserializeTemporal(ctx: DeserializerContext, node: SerovalTemporalNode): unknown {
  if (!(ctx.base.features & FeatureFlag.Temporal)) {
    throw new SerovalUnsupportedNodeError(node, 'Temporal is not enabled');
  }
  // `node.c` only ever indexes our own name table (own-property checked),
  // so untrusted input cannot reach arbitrary `Temporal` members.
  const construct = (Temporal as unknown as Record<string, { from(value: string): unknown }>)[
    deserializeKnownValue(node, TEMPORAL_TYPE_NAME, node.c)
  ];
  return assignIndexedValue(ctx, node.i, construct.from(node.s));
}

function deserializeRegExp(ctx: DeserializerContext, node: SerovalRegExpNode): RegExp {
  if (ctx.base.features & FeatureFlag.RegExp) {
    const source = deserializeString(node.c);
    if (source.length > MAX_REGEXP_SOURCE_LENGTH) {
      throw new SerovalMalformedNodeError(node, 'regexp source is too long');
    }
    // Property escapes only exist in unicode mode. An escaped backslash
    // before `p{` is counted too, which only makes the limit stricter.
    if (/[uv]/.test(String(node.m))) {
      const escapes = source.match(REGEXP_PROPERTY_ESCAPE);
      if (escapes) {
        const emoji = source.match(REGEXP_EMOJI_ESCAPE);
        const cost = escapes.length + (emoji ? emoji.length * (REGEXP_EMOJI_ESCAPE_COST - 1) : 0);
        ctx.base.regexpPropertyEscapes -= cost;
        if (ctx.base.regexpPropertyEscapes < 0) {
          throw new SerovalMalformedNodeError(node, 'too many regexp property escapes');
        }
        ctx.base.refs.regexpEscapes += cost;
        if (ctx.base.refs.regexpEscapes > ctx.base.maxSessionRegExpEscapes) {
          throw new SerovalMalformedNodeError(
            node,
            'too many regexp property escapes across calls that share refs',
          );
        }
      }
    }
    return assignIndexedValue(ctx, node.i, new RegExp(source, node.m));
  }
  throw new SerovalUnsupportedNodeError(node, 'RegExp is not enabled');
}

function deserializeSet(
  ctx: DeserializerContext,
  depth: number,
  node: SerovalSetNode,
): Set<unknown> {
  const result = assignIndexedValue(ctx, node.i, new Set<unknown>());
  validateNodeList(node, node.a);
  for (let i = 0, items = node.a, len = items.length; i < len; i++) {
    result.add(deserialize(ctx, depth, items[i]));
  }
  applyObjectFlag(result, node.o);
  return result;
}

function deserializeMap(
  ctx: DeserializerContext,
  depth: number,
  node: SerovalMapNode,
): Map<unknown, unknown> {
  const result = assignIndexedValue(ctx, node.i, new Map<unknown, unknown>());
  validateNodeList(node, node.e.k);
  validateNodeList(node, node.e.v);
  for (let i = 0, keys = node.e.k, vals = node.e.v, len = keys.length; i < len; i++) {
    result.set(deserialize(ctx, depth, keys[i]), deserialize(ctx, depth, vals[i]));
  }
  applyObjectFlag(result, node.o);
  return result;
}

function deserializeArrayBuffer(
  ctx: DeserializerContext,
  node: SerovalArrayBufferNode,
): ArrayBuffer {
  if (typeof node.s !== 'string') {
    throw new SerovalMalformedNodeError(node, 'source must be a string');
  }
  if (node.s.length > ctx.base.maxBase64Length) {
    throw new SerovalBase64LimitError(ctx.base.maxBase64Length);
  }
  const source = deserializeString(node.s);
  const buffer = decodeArrayBuffer(source);
  return assignIndexedValue(ctx, node.i, buffer);
}

function deserializeView(
  ctx: DeserializerContext,
  depth: number,
  node: SerovalTypedArrayNode | SerovalBigIntTypedArrayNode | SerovalDataViewNode,
  construct?: Int8ArrayConstructor,
): TypedArrayValue | BigIntTypedArrayValue | DataView {
  const source = deserialize(ctx, depth, node.f) as ArrayBuffer;
  // `node.f` is cast to an ArrayBuffer but is really any node the input picked.
  // Without this check a non-buffer source has an `undefined` `byteLength`, so
  // the offset bound below is silently bypassed.
  if (!(source instanceof ArrayBuffer)) {
    throw new SerovalMalformedNodeError(node, 'buffer must be an ArrayBuffer');
  }
  // oxlint-disable-next-line no-unnecessary-condition -- Untrusted nodes can omit the offset.
  const offset = node.b ?? 0;
  // The backing buffer is already capped at ArrayBuffer deserialization, and the
  // view constructor throws when offset + length exceeds it, so `node.l` needs
  // no separate bound here.
  if (offset < 0 || offset > source.byteLength) {
    throw new SerovalMalformedNodeError(node, 'byte offset is out of range');
  }
  return assignIndexedValue(
    ctx,
    node.i,
    construct ? new construct(source, offset, node.l) : new DataView(source, offset, node.l),
  );
}

function deserializeDictionary<T extends AssignableValue>(
  ctx: DeserializerContext,
  depth: number,
  node: AssignableNode,
  result: T,
): T {
  if (node.p) {
    const fields = deserializeProperties(ctx, depth, node.p, {});
    if (node.t === SerovalNodeType.Array) {
      validateArrayFields(node, fields);
    }
    Object.defineProperties(result, Object.getOwnPropertyDescriptors(fields));
  }
  return result;
}

function deserializeAggregateError(
  ctx: DeserializerContext,
  depth: number,
  node: SerovalAggregateErrorNode,
): AggregateError {
  // Serialize the required arguments
  const message = deserializeString(node.m);
  const result = assignIndexedValue(
    ctx,
    node.i,
    constructError(() => new AggregateError([], message)),
  );
  // `AggregateError` might've been extended
  // either through class or custom properties
  // Make sure to assign extra properties
  return deserializeDictionary(ctx, depth, node, result);
}

function deserializeError(ctx: DeserializerContext, depth: number, node: SerovalErrorNode): Error {
  const construct = deserializeKnownValue(node, ERROR_CONSTRUCTOR, node.s);
  const message = deserializeString(node.m);
  const result = assignIndexedValue(
    ctx,
    node.i,
    constructError(() => new construct(message)),
  );
  return deserializeDictionary(ctx, depth, node, result);
}

function deserializePromise(
  ctx: DeserializerContext,
  depth: number,
  node: SerovalPromiseNode,
): Promise<unknown> {
  const deferred = PROMISE_CONSTRUCTOR();
  const result = assignIndexedValue(ctx, node.i, deferred.p);
  ctx.base.settlements.push({
    resolver: deferred,
    success: !!node.s,
    value: deserialize(ctx, depth, node.f),
    node: node.f,
    id: NIL,
  });
  return result;
}

function deserializeBoxed(
  ctx: DeserializerContext,
  depth: number,
  node: SerovalBoxedNode,
): unknown {
  const value = deserialize(ctx, depth, node.f);
  // The parser boxes only these primitives. Object() returns any other
  // object or function unchanged, which would skip the property checks.
  switch (typeof value) {
    case 'boolean':
    case 'number':
    case 'string':
    case 'bigint':
      return assignIndexedValue(ctx, node.i, Object(value));
    default:
      throw new SerovalMalformedNodeError(
        node.f,
        'a boxed value must wrap a boolean, number, string or bigint',
      );
  }
}

type PluginFieldCheck = [fieldNode: unknown, field: string, check: Validator<unknown>];

// Lists the field nodes that a plugin's `validate` checks. A field is checked
// when the plugin reads it, so fields it never reads are not decoded.
function getPluginFieldChecks(
  node: SerovalPluginNode,
  validate: Partial<Record<string, Validator<unknown>>>,
): PluginFieldCheck[] {
  const info: unknown = node.s;
  if (info == null || typeof info !== 'object') {
    throw new SerovalMalformedNodeError(node, 'plugin payload must be an object');
  }
  const checks: PluginFieldCheck[] = [];
  for (const field of Object.keys(validate)) {
    const check = validate[field];
    if (check) {
      checks.push([Reflect.get(info, field), field, check]);
    }
  }
  return checks;
}

function deserializePlugin(
  ctx: DeserializerContext,
  depth: number,
  node: SerovalPluginNode,
): unknown {
  const currentPlugins = ctx.base.plugins;
  if (currentPlugins) {
    const tag = deserializeString(node.c);
    for (let i = 0, len = currentPlugins.length; i < len; i++) {
      const plugin = currentPlugins[i];
      if (plugin.tag === tag) {
        const checks = plugin.validate ? getPluginFieldChecks(node, plugin.validate) : undefined;
        const result: unknown = plugin.deserialize(
          node.s,
          {
            deserialize: (current) => {
              const value = deserialize(ctx, depth, current);
              if (checks) {
                for (const [fieldNode, field, check] of checks) {
                  if (fieldNode === current && !check(value)) {
                    throw new SerovalPluginValidationError(tag, field);
                  }
                }
              }
              return value as never;
            },
          },
          {
            id: node.i,
          },
        );
        if (isForeignThenable(result)) {
          throw new SerovalMalformedNodeError(node, 'a plugin cannot return a thenable');
        }
        return assignIndexedValue(ctx, node.i, result);
      }
    }
  }
  throw new SerovalMissingPluginError(node.c);
}

function deserializePromiseConstructor(
  ctx: DeserializerContext,
  node: SerovalPromiseConstructorNode,
): unknown {
  const value = assignIndexedValue(
    ctx,
    node.i,
    assignIndexedValue(ctx, node.s, PROMISE_CONSTRUCTOR()).p,
  );
  assignNodeType(ctx, node.s, SerovalNodeType.PromiseConstructor);
  ctx.base.pending?.add(node.s);
  return value;
}

function deserializePromiseFulfill(
  ctx: DeserializerContext,
  depth: number,
  node: SerovalPromiseResolveNode | SerovalPromiseRejectNode,
): unknown {
  const deferred = ctx.base.refs.get(node.i) as PromiseConstructorResolver | undefined;
  if (deferred) {
    validateNodeType(ctx, node, node.i, SerovalNodeType.PromiseConstructor);
    ctx.base.settlements.push({
      resolver: deferred,
      success: node.t === SerovalNodeType.PromiseSuccess,
      value: deserialize(ctx, depth, node.a[1]),
      node: node.a[1],
      id: node.i,
    });
    return NIL;
  }
  throw new SerovalMissingInstanceError('Promise');
}

function deserializeIteratorFactoryInstance(
  ctx: DeserializerContext,
  depth: number,
  node: SerovalIteratorFactoryInstanceNode,
): unknown {
  deserialize(ctx, depth, node.a[0]);
  const source = deserialize(ctx, depth, node.a[1]);
  // `node.a[1]` is any node the input picked. Check the value itself rather
  // than the type recorded for its id: in vanilla mode an unmarked id can be
  // reused, so a plain object could sit behind an id marked as a Sequence.
  if (!isSequence(source)) {
    throw new SerovalMalformedNodeError(node.a[1], 'source must be a sequence');
  }
  return sequenceToIterator(source);
}

function deserializeAsyncIteratorFactoryInstance(
  ctx: DeserializerContext,
  depth: number,
  node: SerovalAsyncIteratorFactoryInstanceNode,
): unknown {
  deserialize(ctx, depth, node.a[0]);
  const source = deserialize(ctx, depth, node.a[1]);
  // `node.a[1]` is any node the input picked. Check the value itself rather
  // than the type recorded for its id: in vanilla mode an unmarked id can be
  // reused, so another value could sit behind an id marked as a stream. This
  // stops a fake stream from having its `on` invoked below.
  if (!isStream(source)) {
    throw new SerovalMalformedNodeError(node.a[1], 'source must be a stream');
  }
  return streamToAsyncIterable(source);
}

function deserializeStreamConstructor(
  ctx: DeserializerContext,
  depth: number,
  node: SerovalStreamConstructorNode,
): unknown {
  // Anything but the exact live marker builds a replay receiver.
  const result = assignIndexedValue(ctx, node.i, new Stream<unknown>(node.l === 1 ? 1 : NIL));
  assignNodeType(ctx, node.i, SerovalNodeType.StreamConstructor);
  ctx.base.pending?.add(node.i);
  const items = node.a;
  validateNodeList(node, items);
  const len = items.length;
  if (len) {
    for (let i = 0; i < len; i++) {
      deserialize(ctx, depth, items[i]);
    }
  }
  return result;
}

function deserializeStreamCall(
  ctx: DeserializerContext,
  depth: number,
  node: SerovalStreamNextNode | SerovalStreamThrowNode | SerovalStreamReturnNode,
  method: keyof StreamListener<unknown>,
): unknown {
  const deferred = ctx.base.refs.get(node.i) as Stream<unknown> | undefined;
  if (deferred) {
    validateNodeType(ctx, node, node.i, SerovalNodeType.StreamConstructor);
    deferred[method](deserialize(ctx, depth, node.f));
    if (method !== 'next') {
      ctx.base.pending?.delete(node.i);
    }
    return NIL;
  }
  throw new SerovalMissingInstanceError('Stream');
}

function deserializeIteratorFactory(
  ctx: DeserializerContext,
  depth: number,
  node: SerovalIteratorFactoryNode,
): unknown {
  assignIndexedValue(ctx, node.i, NIL);
  deserialize(ctx, depth, node.f);
  return NIL;
}

function deserializeAsyncIteratorFactory(
  ctx: DeserializerContext,
  depth: number,
  node: SerovalAsyncIteratorFactoryNode,
): unknown {
  assignIndexedValue(ctx, node.i, NIL);
  deserialize(ctx, depth, node.a[1]);
  return NIL;
}

function isSequenceIndex(value: unknown, size: number): boolean {
  return Number.isInteger(value) && (value as number) >= -1 && (value as number) < size;
}

function deserializeSequence(
  ctx: DeserializerContext,
  depth: number,
  node: SerovalSequenceNode,
): Sequence {
  validateNodeList(node, node.a);
  // The iterator stops only when its index passes the done index, so both
  // indices must be integers within the list.
  const size = node.a.length;
  if (!(isSequenceIndex(node.s, size) && isSequenceIndex(node.l, size))) {
    throw new SerovalMalformedNodeError(node, 'start and end must be integers within the list');
  }
  const result = assignIndexedValue(ctx, node.i, createSequence([], node.s, node.l));
  // Mark the id so an IteratorFactoryInstance can validate its source node type.
  assignNodeType(ctx, node.i, SerovalNodeType.Sequence);
  for (let i = 0; i < size; i++) {
    result.v[i] = deserialize(ctx, depth, node.a[i]);
  }
  return result;
}

function deserialize(ctx: DeserializerContext, depth: number, node: SerovalNode): unknown {
  if (depth > ctx.base.depthLimit) {
    throw new SerovalDepthLimitError(ctx.base.depthLimit);
  }
  depth += 1;
  switch (node.t) {
    case SerovalNodeType.Constant:
      return deserializeKnownValue(node, CONSTANT_VAL, node.s);
    case SerovalNodeType.Number:
      // oxlint-disable-next-line no-unnecessary-type-conversion -- Untrusted nodes can hold any value.
      return Number(node.s);
    case SerovalNodeType.String:
      // oxlint-disable-next-line no-unnecessary-type-conversion -- Untrusted nodes can hold any value.
      return deserializeString(String(node.s));
    case SerovalNodeType.BigInt:
      // oxlint-disable-next-line no-unnecessary-type-conversion -- Untrusted nodes can hold any value.
      if (String(node.s).length > MAX_BIGINT_LENGTH) {
        throw new SerovalMalformedNodeError(node, 'value is too long');
      }
      return BigInt(node.s);
    case SerovalNodeType.IndexedValue:
      return deserializeIndexedValue(ctx, node);
    case SerovalNodeType.Reference:
      return deserializeReference(ctx, node);
    case SerovalNodeType.Array:
      return deserializeArray(ctx, depth, node);
    case SerovalNodeType.Object:
    case SerovalNodeType.NullConstructor:
      return deserializeObject(ctx, depth, node);
    case SerovalNodeType.Date:
      return deserializeDate(ctx, node);
    case SerovalNodeType.RegExp:
      return deserializeRegExp(ctx, node);
    case SerovalNodeType.Set:
      return deserializeSet(ctx, depth, node);
    case SerovalNodeType.Map:
      return deserializeMap(ctx, depth, node);
    case SerovalNodeType.ArrayBuffer:
      return deserializeArrayBuffer(ctx, node);
    case SerovalNodeType.BigIntTypedArray:
      return deserializeView(
        ctx,
        depth,
        node,
        deserializeKnownValue(
          node,
          BIG_INT_TYPED_ARRAY_CONSTRUCTOR,
          node.s,
        ) as unknown as Int8ArrayConstructor,
      );
    case SerovalNodeType.TypedArray:
      return deserializeView(
        ctx,
        depth,
        node,
        deserializeKnownValue(node, TYPED_ARRAY_CONSTRUCTOR, node.s) as Int8ArrayConstructor,
      );
    case SerovalNodeType.DataView:
      return deserializeView(ctx, depth, node);
    case SerovalNodeType.AggregateError:
      return deserializeAggregateError(ctx, depth, node);
    case SerovalNodeType.Error:
      return deserializeError(ctx, depth, node);
    case SerovalNodeType.Promise:
      return deserializePromise(ctx, depth, node);
    case SerovalNodeType.WKSymbol:
      // The parser gives a well-known symbol an id and refers to it by that
      // id when it appears again, so the symbol must be stored under it.
      return assignIndexedValue(ctx, node.i, deserializeKnownValue(node, SYMBOL_REF, node.s));
    case SerovalNodeType.Boxed:
      return deserializeBoxed(ctx, depth, node);
    case SerovalNodeType.Plugin:
      return deserializePlugin(ctx, depth, node);
    case SerovalNodeType.PromiseConstructor:
      return deserializePromiseConstructor(ctx, node);
    case SerovalNodeType.PromiseSuccess:
    case SerovalNodeType.PromiseFailure:
      return deserializePromiseFulfill(ctx, depth, node);
    case SerovalNodeType.IteratorFactoryInstance:
      return deserializeIteratorFactoryInstance(ctx, depth, node);
    case SerovalNodeType.AsyncIteratorFactoryInstance:
      return deserializeAsyncIteratorFactoryInstance(ctx, depth, node);
    case SerovalNodeType.StreamConstructor:
      return deserializeStreamConstructor(ctx, depth, node);
    case SerovalNodeType.StreamNext:
      return deserializeStreamCall(ctx, depth, node, 'next');
    case SerovalNodeType.StreamThrow:
      return deserializeStreamCall(ctx, depth, node, 'throw');
    case SerovalNodeType.StreamReturn:
      return deserializeStreamCall(ctx, depth, node, 'return');
    case SerovalNodeType.IteratorFactory:
      return deserializeIteratorFactory(ctx, depth, node);
    case SerovalNodeType.AsyncIteratorFactory:
      return deserializeAsyncIteratorFactory(ctx, depth, node);
    // case SerovalNodeType.SpecialReference:
    case SerovalNodeType.Sequence:
      return deserializeSequence(ctx, depth, node);
    case SerovalNodeType.Temporal:
      return deserializeTemporal(ctx, node);
    default:
      throw new SerovalUnsupportedNodeError(node, 'unknown node type');
  }
}

function settlePromises(ctx: DeserializerContext): void {
  const settlements = ctx.base.settlements;
  // A value can gain a `then` method after its promise node, such as a
  // property later in the same object. Check every value once the whole
  // tree is built, and settle none while one of them is a thenable.
  for (const settlement of settlements) {
    if (isThenable(settlement.value)) {
      throw new SerovalMalformedNodeError(
        settlement.node,
        'a promise cannot resolve to a thenable',
      );
    }
  }
  for (const settlement of settlements) {
    if (settlement.success) {
      settlement.resolver.s(settlement.value);
    } else {
      settlement.resolver.f(settlement.value);
    }
    if (settlement.id !== NIL) {
      ctx.base.pending?.delete(settlement.id);
    }
  }
}

export function deserializeTop(ctx: DeserializerContext, node: SerovalNode): unknown {
  // Each call, including each record of a session, gets its own budget. The
  // calls that share `refs` also share `maxSessionRegExpEscapes`.
  ctx.base.regexpPropertyEscapes = MAX_REGEXP_PROPERTY_ESCAPES;
  ctx.base.settlements = [];
  try {
    const result = deserialize(ctx, 0, node);
    settlePromises(ctx);
    return result;
  } catch (error) {
    throw new SerovalDeserializationError(error);
  } finally {
    ctx.base.settlements = [];
  }
}

/**
 * Rejects every pending promise and throws into every open stream tracked
 * by `ctx.base.pending`, then drops the bookkeeping so the context no longer
 * accepts deferred values. Does nothing once the bookkeeping is gone.
 */
export function abortDeferred(ctx: DeserializerContext, reason: unknown): void {
  const pending = ctx.base.pending;
  if (pending) {
    ctx.base.pending = NIL;
    const refs = ctx.base.refs;
    const errors: unknown[] = [];
    for (const id of pending) {
      try {
        const value = refs.get(id);
        if (refs.types.get(id) === SerovalNodeType.PromiseConstructor) {
          (value as PromiseConstructorResolver).f(reason);
        } else {
          (value as Stream<unknown>).throw(reason);
        }
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) {
      throw errors[0];
    }
  }
}
