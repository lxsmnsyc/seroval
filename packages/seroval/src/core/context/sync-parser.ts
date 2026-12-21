import {
  assertArrayHoles,
  createArrayNode,
  createBigIntNode,
  createBoxedNode,
  createDateNode,
  createErrorNode,
  createIteratorFactoryInstanceNode,
  createNumberNode,
  createPluginNode,
  createRegExpNode,
  createSequenceNode,
  createSetNode,
  createStreamConstructorNode,
  createStreamEventNode,
  createStringNode,
  createTemporalNode,
  createViewNode,
} from '../base-primitives';
import type { BigIntTypedArrayValue, TypedArrayValue } from '../constants';
import { NIL, SerovalNodeType } from '../constants';
import { getArrayProperties } from '../utils/array-properties';
import { SerovalDepthLimitError, SerovalParserError, SerovalUnsupportedTypeError } from '../errors';
import { FALSE_NODE, NULL_NODE, TRUE_NODE, UNDEFINED_NODE } from '../literals';
import { type LiveStream, isLiveStream } from '../live-stream';
import { OpaqueReference } from '../opaque-reference';
import type { Plugin } from '../plugin';
import { type Sequence, createSequenceFromIterable, isSequence } from '../sequence';
import { SpecialReference } from '../special-reference';
import { Stream } from '../stream';
import { serializeString } from '../string';
import {
  SYM_ASYNC_ITERATOR,
  SYM_IS_CONCAT_SPREADABLE,
  SYM_ITERATOR,
  SYM_TO_STRING_TAG,
} from '../symbols';
import type {
  SerovalAggregateErrorNode,
  SerovalArrayNode,
  SerovalBigIntTypedArrayNode,
  SerovalBoxedNode,
  SerovalDataViewNode,
  SerovalErrorNode,
  SerovalMapNode,
  SerovalNode,
  SerovalNodeWithID,
  SerovalNullConstructorNode,
  SerovalObjectNode,
  SerovalObjectRecordKey,
  SerovalObjectRecordNode,
  SerovalPluginNode,
  SerovalPromiseConstructorNode,
  SerovalSequenceNode,
  SerovalSetNode,
  SerovalTypedArrayNode,
} from '../types';
import { getErrorOptions } from '../utils/error';
import type { BaseParserContext, BaseParserContextOptions } from './parser';
import type { StreamParsePluginContext } from './stream-parser';
import {
  ObjectKind,
  addErrorPath,
  createArrayBufferNode,
  createBaseParserContext,
  createIndexForValue,
  createMapNode,
  createObjectNode,
  createPromiseConstructorNode,
  getArrayBufferView,
  getObjectClass,
  getObjectKind,
  getObjectPlugins,
  getReferenceNode,
  getTemporalType,
  markParserRef,
  parseAsyncIteratorFactory,
  parseIteratorFactory,
  parseMapSentinel,
  parseSpecialReference,
  parseWellKnownSymbol,
  rollbackRefs,
} from './parser';
type ObjectLikeNode = SerovalObjectNode | SerovalNullConstructorNode;

export type SyncParserContextOptions = BaseParserContextOptions;

export const enum ParserMode {
  Sync = 1,
  Stream = 2,
}

export interface SyncParserContext {
  type: ParserMode.Sync;
  base: BaseParserContext;
}

export function createSyncParserContext(options: SyncParserContextOptions): SyncParserContext {
  return {
    type: ParserMode.Sync,
    base: createBaseParserContext(options),
  };
}

export interface SyncParsePluginContext {
  parse<T>(current: T): SerovalNode;
}

export interface StreamParserContextOptions extends SyncParserContextOptions {
  /**
   * Receives each parsed record. Returning a promise defers the next record,
   * and the acceptance of the source event that produced it, until the
   * promise settles.
   */
  onParse: (node: SerovalNode, initial: boolean) => void | PromiseLike<void>;
  onError?: (error: unknown) => void;
  onDone?: () => void;
}

export interface StreamParserContext {
  type: ParserMode.Stream;
  base: BaseParserContext;
  state: StreamParserState;
}
export interface OutputRecord {
  // `undefined` while the value is still being parsed, or if that failed.
  node: SerovalNode | undefined;
  initial: boolean;
  // Releases the live stream event behind this record once it is emitted.
  accept: (() => void) | undefined;
  // Size of the refs map before this record was parsed. Ids from here on
  // belong to this record or later ones.
  refs: number;
}

export interface StreamParserState {
  // Life cycle
  alive: boolean;
  // Number of pending things
  pending: number;
  // Depth of synchronous parsing/output/terminal callback frames. Records are
  // held until their containing parse is queued; terminal reason release waits
  // until all frames that can register late cleanup have unwound.
  parsing: number;
  // Records waiting to be emitted, in order, from `head` on. Advancing an
  // index keeps each removal constant-time, unlike `shift`.
  queue: (OutputRecord | undefined)[];
  head: number;
  // An output callback returned a promise that has not settled yet.
  writing: boolean;
  inFlight: OutputRecord | undefined;
  // Events a replay stream delivered while its parent value was still being
  // parsed. They parse once that parent has its record queued.
  deferred: (() => void)[];
  // Why the parse stopped early, handed to live stream sources on cleanup.
  reason: unknown;
  // The first synchronous step is running, so a failure can still reach the
  // caller as a thrown error.
  starting: boolean;
  // Callbacks
  onParse: ((node: SerovalNode, initial: boolean) => void | PromiseLike<void>) | undefined;
  onError?: (error: unknown) => void;
  onDone?: () => void;

  cleanups: (() => void)[];

  // Plugin contexts by parse depth.
  pluginContexts: StreamParsePluginContext[];

  // Streaming-mode behavior, set by `createStreamParserContext` so that
  // synchronous consumers never bundle it.
  stream: (ctx: StreamParserContext, depth: number, id: number, current: Stream<unknown>) => void;
  live: (ctx: StreamParserContext, depth: number, id: number, current: LiveStream<unknown>) => void;
  promise: (
    ctx: StreamParserContext,
    resolver: number,
    depth: number,
    current: Promise<unknown>,
  ) => void;
  iterable: (
    ctx: StreamParserContext,
    depth: number,
    id: number,
    current: AsyncIterable<unknown>,
  ) => void;
  plugin: (
    ctx: StreamParserContext,
    depth: number,
    id: number,
    current: unknown,
    // oxlint-disable-next-line no-explicit-any -- Plugin is invariant, so any is needed to hold every plugin.
    plugins: Plugin<any, any>[],
  ) => SerovalPluginNode | undefined;
}

type SOSParserContext = SyncParserContext | StreamParserContext;

function parseArray(
  ctx: SOSParserContext,
  depth: number,
  id: number,
  current: unknown[],
): SerovalArrayNode {
  assertArrayHoles(current);
  const len = current.length;
  const nodes = new Array<SerovalNode | 0>(len);
  let i = 0;
  try {
    for (; i < len; i++) {
      if (i in current) {
        nodes[i] = parseSOS(ctx, depth, current[i]);
      } else {
        nodes[i] = 0;
      }
    }
  } catch (error) {
    throw addErrorPath(error, i);
  }
  const properties = getArrayProperties(current);
  return createArrayNode(
    id,
    current,
    nodes,
    properties ? parseProperties(ctx, depth, properties) : NIL,
  );
}

/**
 * The values behind the iterator symbols get the symbol as their path
 * segment, as in `$.items["Symbol.iterator"][2]`.
 */
function parseIteratorEntry(
  ctx: SOSParserContext,
  depth: number,
  properties: Record<string | symbol, unknown>,
): SerovalNode {
  try {
    return parseSOS(
      ctx,
      depth,
      createSequenceFromIterable(properties as unknown as Iterable<unknown>),
    );
  } catch (error) {
    throw addErrorPath(error, 'Symbol.iterator');
  }
}

function parseAsyncIteratorEntry(
  ctx: SOSParserContext,
  depth: number,
  properties: Record<string | symbol, unknown>,
): SerovalNode {
  try {
    return parseAsyncIterable(ctx, depth, properties as unknown as AsyncIterable<unknown>);
  } catch (error) {
    throw addErrorPath(error, 'Symbol.asyncIterator');
  }
}

function parseProperties(
  ctx: SOSParserContext,
  depth: number,
  properties: Record<string | symbol, unknown>,
): SerovalObjectRecordNode {
  const keys = Object.keys(properties);
  const len = keys.length;
  // Sized up front: `push` from empty over-allocates the backing store for
  // every object, and the length is already known.
  const keyNodes = new Array<SerovalObjectRecordKey>(len);
  const valueNodes = new Array<SerovalNode>(len);
  let i = 0;
  try {
    for (let key: string; i < len; i++) {
      key = keys[i];
      keyNodes[i] = serializeString(key);
      valueNodes[i] = parseSOS(ctx, depth, properties[key]);
    }
  } catch (error) {
    // The key is read again here so the loop needs no variable for it.
    throw addErrorPath(error, keys[i]);
  }
  // Check special properties, symbols in this case
  if (SYM_ITERATOR in properties) {
    keyNodes.push(parseWellKnownSymbol(ctx.base, SYM_ITERATOR));
    valueNodes.push(
      createIteratorFactoryInstanceNode(
        SerovalNodeType.IteratorFactoryInstance,
        parseIteratorFactory(ctx.base),
        parseIteratorEntry(ctx, depth, properties) as SerovalNodeWithID,
      ),
    );
  }
  if (SYM_ASYNC_ITERATOR in properties) {
    keyNodes.push(parseWellKnownSymbol(ctx.base, SYM_ASYNC_ITERATOR));
    valueNodes.push(
      createIteratorFactoryInstanceNode(
        SerovalNodeType.AsyncIteratorFactoryInstance,
        parseAsyncIteratorFactory(ctx.base),
        parseAsyncIteratorEntry(ctx, depth, properties) as SerovalNodeWithID,
      ),
    );
  }
  if (SYM_TO_STRING_TAG in properties) {
    keyNodes.push(parseWellKnownSymbol(ctx.base, SYM_TO_STRING_TAG));
    valueNodes.push(createStringNode(properties[SYM_TO_STRING_TAG] as string));
  }
  if (SYM_IS_CONCAT_SPREADABLE in properties) {
    keyNodes.push(parseWellKnownSymbol(ctx.base, SYM_IS_CONCAT_SPREADABLE));
    valueNodes.push(properties[SYM_IS_CONCAT_SPREADABLE] ? TRUE_NODE : FALSE_NODE);
  }
  return {
    k: keyNodes,
    v: valueNodes,
  };
}

function parseAsyncIterable(
  ctx: SOSParserContext,
  depth: number,
  current: AsyncIterable<unknown>,
): SerovalNode {
  // Only the stream mode can send the values later. The other sync modes
  // would send a stream that never gets them, so they throw, as for a promise.
  if (ctx.type !== ParserMode.Stream) {
    throw new SerovalUnsupportedTypeError(current);
  }
  // The node only needs an id; the parser drives the iterator.
  const id = createIndexForValue(ctx.base, {});
  const result = createStreamConstructorNode(
    id,
    parseSpecialReference(ctx.base, SpecialReference.StreamConstructor),
    [],
  );
  ctx.state.iterable(ctx, depth, id, current);
  return result;
}

function parsePlainObject(
  ctx: SOSParserContext,
  depth: number,
  id: number,
  current: Record<string, unknown>,
  empty: boolean,
): ObjectLikeNode {
  return createObjectNode(id, current, empty, parseProperties(ctx, depth, current));
}

function parseBoxed(
  ctx: SOSParserContext,
  depth: number,
  id: number,
  current: object,
): SerovalBoxedNode {
  try {
    return createBoxedNode(id, parseSOS(ctx, depth, current.valueOf()));
  } catch (error) {
    throw addErrorPath(error, 'valueOf');
  }
}

function parseView(
  ctx: SOSParserContext,
  depth: number,
  type: SerovalNodeType.TypedArray | SerovalNodeType.BigIntTypedArray | SerovalNodeType.DataView,
  id: number,
  current: TypedArrayValue | BigIntTypedArrayValue | DataView,
): SerovalTypedArrayNode | SerovalBigIntTypedArrayNode | SerovalDataViewNode {
  const view = getArrayBufferView(ctx.base, current, type === SerovalNodeType.DataView);
  try {
    return createViewNode(type, id, current, view, parseSOS(ctx, depth, view.buffer));
  } catch (error) {
    throw addErrorPath(error, 'buffer');
  }
}

function parseError(
  ctx: SOSParserContext,
  depth: number,
  type: SerovalNodeType.Error | SerovalNodeType.AggregateError,
  id: number,
  current: Error,
): SerovalErrorNode | SerovalAggregateErrorNode {
  const options = getErrorOptions(
    current,
    ctx.base.features,
    type === SerovalNodeType.AggregateError,
  );
  return createErrorNode(type, id, current, options ? parseProperties(ctx, depth, options) : NIL);
}

function parseMap(
  ctx: SOSParserContext,
  depth: number,
  id: number,
  current: Map<unknown, unknown>,
): SerovalMapNode {
  const sentinel = parseMapSentinel(ctx.base);
  const keyNodes = new Array<SerovalNode>(current.size);
  const valueNodes = new Array<SerovalNode>(current.size);
  let i = 0;
  try {
    for (const [key, value] of current.entries()) {
      keyNodes[i] = parseSOS(ctx, depth, key);
      valueNodes[i] = parseSOS(ctx, depth, value);
      i++;
    }
  } catch (error) {
    // The key node of the failing entry is not set yet when its key threw.
    throw addErrorPath(error, i, i in keyNodes ? 'value' : 'key');
  }
  return createMapNode(id, current, sentinel, keyNodes, valueNodes);
}

function parseSet(
  ctx: SOSParserContext,
  depth: number,
  id: number,
  current: Set<unknown>,
): SerovalSetNode {
  const items = new Array<SerovalNode>(current.size);
  let i = 0;
  try {
    for (const item of current.keys()) {
      items[i] = parseSOS(ctx, depth, item);
      i++;
    }
  } catch (error) {
    throw addErrorPath(error, i);
  }
  return createSetNode(id, current, items);
}

/**
 * Sends the events of a stream that has ended, so the copy gets all of them.
 * A stream that is still open throws, because the other sync modes cannot
 * send its later events.
 */
function parseEndedStream(
  ctx: SOSParserContext,
  depth: number,
  id: number,
  current: Stream<unknown>,
): SerovalNode[] {
  const events = current.endedEvents();
  if (!events) {
    throw new SerovalUnsupportedTypeError(current);
  }
  const values = events.values;
  const last = values.length - 1;
  const sequence = new Array<SerovalNode>(values.length);
  if (last >= 0) {
    markParserRef(ctx.base, id);
  }
  let i = 0;
  try {
    for (; i <= last; i++) {
      sequence[i] = createStreamEventNode(
        i < last
          ? SerovalNodeType.StreamNext
          : events.success
            ? SerovalNodeType.StreamReturn
            : SerovalNodeType.StreamThrow,
        id,
        parseSOS(ctx, depth, values[i]),
      );
    }
  } catch (error) {
    throw addErrorPath(error, i);
  }
  return sequence;
}

function parseStream(
  ctx: SOSParserContext,
  depth: number,
  id: number,
  current: Stream<unknown>,
): SerovalNode {
  const reference = parseSpecialReference(ctx.base, SpecialReference.StreamConstructor);
  if (ctx.type === ParserMode.Stream) {
    const result = createStreamConstructorNode(id, reference, []);
    ctx.state.stream(ctx, depth, id, current);
    return result;
  }
  return createStreamConstructorNode(id, reference, parseEndedStream(ctx, depth, id, current));
}

function parseLiveStream(
  ctx: SOSParserContext,
  depth: number,
  id: number,
  current: LiveStream<unknown>,
): SerovalNode {
  // Reading a live stream takes its events from the producer, and only the
  // stream mode can send them later, so the other sync modes throw.
  if (ctx.type !== ParserMode.Stream) {
    throw new SerovalUnsupportedTypeError(current);
  }
  // Its factory subscribes while the root record is evaluated.
  const result = createStreamConstructorNode(
    id,
    parseSpecialReference(ctx.base, SpecialReference.StreamConstructor),
    [],
    1,
  );
  ctx.state.live(ctx, depth, id, current);
  return result;
}

function parsePromise(
  ctx: SOSParserContext,
  depth: number,
  id: number,
  current: Promise<unknown>,
): SerovalPromiseConstructorNode {
  // Only the stream mode can send the settled value later. The other sync
  // modes would send a promise that never settles.
  if (ctx.type !== ParserMode.Stream) {
    throw new SerovalUnsupportedTypeError(current);
  }
  // Creates a unique reference for the promise resolver
  const resolver = createIndexForValue(ctx.base, {});
  ctx.state.promise(ctx, resolver, depth, current);
  return createPromiseConstructorNode(ctx.base, id, resolver);
}

function parsePluginSync(
  ctx: SyncParserContext,
  depth: number,
  id: number,
  current: unknown,
  // oxlint-disable-next-line no-explicit-any -- Plugin is invariant, so any is needed to hold every plugin.
  currentPlugins: Plugin<any, any>[],
): SerovalPluginNode | undefined {
  for (let i = 0, len = currentPlugins.length; i < len; i++) {
    const plugin = currentPlugins[i];
    if (plugin.parse.sync && plugin.test(current)) {
      return createPluginNode(
        id,
        plugin.tag,
        // oxlint-disable-next-line no-unsafe-argument -- Plugin info is any because plugins are stored as Plugin<any, any>.
        plugin.parse.sync(
          current,
          { parse: (value) => parseSOS(ctx, depth, value) },
          {
            id,
          },
        ),
      );
    }
  }
  return NIL;
}

function parsePlugin(
  ctx: SOSParserContext,
  depth: number,
  id: number,
  current: unknown,
  // oxlint-disable-next-line no-explicit-any -- Plugin is invariant, so any is needed to hold every plugin.
  currentPlugins: Plugin<any, any>[] | undefined,
): SerovalPluginNode | undefined {
  if (currentPlugins) {
    return ctx.type === ParserMode.Sync
      ? parsePluginSync(ctx, depth, id, current, currentPlugins)
      : ctx.state.plugin(ctx, depth, id, current, currentPlugins);
  }
  return NIL;
}

function parseSequence(
  ctx: SOSParserContext,
  depth: number,
  id: number,
  current: Sequence,
): SerovalSequenceNode {
  const len = current.v.length;
  const nodes = new Array<SerovalNode>(len);
  let i = 0;
  try {
    for (; i < len; i++) {
      nodes[i] = parseSOS(ctx, depth, current.v[i]);
    }
  } catch (error) {
    throw addErrorPath(error, i);
  }
  return createSequenceNode(id, nodes, current.t, current.d);
}

function parseObjectPhase2(
  ctx: SOSParserContext,
  depth: number,
  id: number,
  current: object,
  currentClass: unknown,
): SerovalNode {
  // Plain objects dominate real payloads; skip the classifier for them.
  if (currentClass === Object) {
    return parsePlainObject(ctx, depth, id, current as Record<string, unknown>, false);
  }
  switch (getObjectKind(current, currentClass, ctx.base.features)) {
    case ObjectKind.NullObject:
      return parsePlainObject(ctx, depth, id, current as Record<string, unknown>, true);
    case ObjectKind.Date:
      return createDateNode(id, current as unknown as Date);
    case ObjectKind.Error:
      return parseError(ctx, depth, SerovalNodeType.Error, id, current as unknown as Error);
    case ObjectKind.AggregateError:
      return parseError(
        ctx,
        depth,
        SerovalNodeType.AggregateError,
        id,
        current as unknown as AggregateError,
      );
    case ObjectKind.Boxed:
      return parseBoxed(ctx, depth, id, current);
    case ObjectKind.ArrayBuffer:
      return createArrayBufferNode(ctx.base, id, current as unknown as ArrayBuffer);
    case ObjectKind.TypedArray:
      return parseView(
        ctx,
        depth,
        SerovalNodeType.TypedArray,
        id,
        current as unknown as TypedArrayValue,
      );
    case ObjectKind.BigIntTypedArray:
      return parseView(
        ctx,
        depth,
        SerovalNodeType.BigIntTypedArray,
        id,
        current as unknown as BigIntTypedArrayValue,
      );
    case ObjectKind.DataView:
      return parseView(ctx, depth, SerovalNodeType.DataView, id, current as unknown as DataView);
    case ObjectKind.Map:
      return parseMap(ctx, depth, id, current as unknown as Map<unknown, unknown>);
    case ObjectKind.Set:
      return parseSet(ctx, depth, id, current as unknown as Set<unknown>);
    case ObjectKind.Promise:
      return parsePromise(ctx, depth, id, current as unknown as Promise<unknown>);
    case ObjectKind.RegExp:
      return createRegExpNode(id, current as unknown as RegExp);
    case ObjectKind.Temporal:
      return createTemporalNode(
        id,
        getTemporalType(currentClass)!,
        currentClass as { prototype: Temporal.Instant },
        current as unknown as Temporal.Instant,
      );
    case ObjectKind.Iterable:
      // Generator objects have no global constructor despite existing
      return parsePlainObject(ctx, depth, id, current as Record<string, unknown>, !!currentClass);
    default:
      throw new SerovalUnsupportedTypeError(current);
  }
}

function parseObject(
  ctx: SOSParserContext,
  depth: number,
  id: number,
  current: object,
): SerovalNode {
  if (Array.isArray(current)) {
    return parseArray(ctx, depth, id, current);
  }
  if (isLiveStream(current)) {
    return parseLiveStream(ctx, depth, id, current);
  }
  if (current instanceof Stream) {
    return parseStream(ctx, depth, id, current);
  }
  if (isSequence(current)) {
    return parseSequence(ctx, depth, id, current);
  }
  const currentClass = getObjectClass(current);
  if (currentClass === OpaqueReference) {
    return parseSOS(ctx, depth, (current as OpaqueReference<unknown, unknown>).replacement);
  }
  const parsed = parsePlugin(
    ctx,
    depth,
    id,
    current,
    getObjectPlugins(ctx.base, current, currentClass),
  );
  if (parsed) {
    return parsed;
  }
  return parseObjectPhase2(ctx, depth, id, current, currentClass);
}

function parseFunction(ctx: SOSParserContext, depth: number, current: unknown): SerovalNode {
  const ref = getReferenceNode(ctx.base, current);
  if (typeof ref !== 'number') {
    return ref;
  }
  const plugin = parsePlugin(ctx, depth, ref, current, ctx.base.plugins);
  if (plugin) {
    return plugin;
  }
  throw new SerovalUnsupportedTypeError(current);
}

export function parseSOS(ctx: SOSParserContext, depth: number, current: unknown): SerovalNode {
  if (depth >= ctx.base.depthLimit) {
    throw new SerovalDepthLimitError(ctx.base.depthLimit);
  }
  switch (typeof current) {
    case 'boolean':
      return current ? TRUE_NODE : FALSE_NODE;
    case 'undefined':
      return UNDEFINED_NODE;
    case 'string':
      return createStringNode(current);
    case 'number':
      return createNumberNode(current);
    case 'bigint':
      return createBigIntNode(current);
    case 'object': {
      if (current) {
        const ref = getReferenceNode(ctx.base, current);
        return typeof ref === 'number' ? parseObject(ctx, depth + 1, ref, current) : ref;
      }
      return NULL_NODE;
    }
    case 'symbol':
      return parseWellKnownSymbol(ctx.base, current);
    case 'function': {
      return parseFunction(ctx, depth, current);
    }
    default:
      throw new SerovalUnsupportedTypeError(current);
  }
}

export function parseTop(ctx: SyncParserContext, current: unknown): SerovalNode {
  const refs = ctx.base.refs;
  const size = refs.size;
  try {
    return parseSOS(ctx, 0, current);
  } catch (error) {
    rollbackRefs(refs, size);
    throw error instanceof SerovalParserError ? error : new SerovalParserError(error);
  }
}
