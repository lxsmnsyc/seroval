import type { SerovalTemporalValue } from '../core/base-primitives';
import { ALL_ENABLED, Feature } from '../core/compat';
import {
  type BigIntTypedArrayValue,
  DEFAULT_DEPTH_LIMIT,
  getBigIntTypedArrayTag,
  getTypedArrayTag,
  INV_SYMBOL_REF,
  isWellKnownSymbol,
  NIL,
  SerovalConstant,
  SerovalObjectFlags,
  SerovalTemporalType,
  type TypedArrayValue,
} from '../core/constants';
import { addErrorPath, getObjectClass, unwrapPathError } from '../core/context/parser';
import {
  SerovalDepthLimitError,
  SerovalUnknownTypedArrayError,
  SerovalUnsupportedTypeError,
} from '../core/errors';
import { isLiveStream, type LiveStream } from '../core/live-stream';
import { OpaqueReference } from '../core/opaque-reference';
import { getReferenceID } from '../core/reference';
import { type PluginWithBinaryMode, getPlainObjectPlugins } from '../core/plugin';
import { createSequenceFromIterable, isSequence, type Sequence } from '../core/sequence';
import { createStream, isStream, type Stream } from '../core/stream';
import {
  SYM_ASYNC_ITERATOR,
  SYM_IS_CONCAT_SPREADABLE,
  SYM_ITERATOR,
  SYM_TO_STRING_TAG,
} from '../core/symbols';
import { getArrayProperties } from '../core/utils/array-properties';
import { getErrorConstructor, getErrorOptions } from '../core/utils/error';
import { getObjectFlag } from '../core/utils/get-object-flag';
import {
  BIGINT_NEGATIVE_FLAG,
  type ByteWriter,
  createByteWriter,
  encodeBigint,
  flushBytes,
  NATIVE_LITTLE_ENDIAN,
  reserveBytes,
  writeByte,
  writeBytes,
  writeInt,
  writeNumber,
  writeString,
  writeUint,
} from './encoder';
import { SerovalBinaryType, SerovalEndianness } from './nodes';

// Same as the default `maxArrayBufferLength` of the deserializer.
const MAX_TYPED_ARRAY_LENGTH = 1_000_000;

export type Cleanup = () => void;

export interface BinarySerializerPluginContext {
  /** Registers a function that runs once serialization ends or is aborted. */
  addCleanup(cleanup: Cleanup): void;
  /**
   * Turns an async iterable into a stream that the serializer can send. The
   * serializer stops pulling from the source and calls its `return` method
   * when serialization ends or is aborted.
   */
  streamSource<T>(source: AsyncIterable<T>): Stream<T>;
}

/**
 * Receives each serialized chunk. Returning a promise holds back the
 * acceptance of the live stream event behind the chunk until the promise
 * settles. Other chunks are not delayed.
 */
export type BinarySerializeCallback = (bytes: Uint8Array) => void | PromiseLike<void>;

export interface SerializerContext {
  alive: boolean;
  pending: number;
  depthLimit: number;
  compactArrayBufferViews: boolean;
  refs: Map<unknown, number>;
  features: number;
  plugins?: PluginWithBinaryMode<any, any, any>[];
  // The plugins tested for plain objects.
  // oxlint-disable-next-line no-explicit-any -- Plugin is invariant, so any is needed to hold every plugin.
  plainObjectPlugins?: PluginWithBinaryMode<any, any, any>[];
  onSerialize: BinarySerializeCallback;
  onDone(): void;
  onError(error: unknown): void;
  cleanups: Cleanup[];
  // Streams made by `ctx.streamSource`, and the iterable each one reads.
  // They are sent by pulling the iterable, see `serializeAsyncSource`.
  sources: WeakMap<Stream<unknown>, AsyncIterable<unknown>>;
  // Nodes written since the last flush.
  writer: ByteWriter;

  pluginContext: BinarySerializerPluginContext;
}

export interface SerializerContextOptions {
  features?: number;
  disabledFeatures?: number;
  depthLimit?: number;
  /**
   * Sends only the bytes each typed array or `DataView` covers, instead of
   * its whole backing `ArrayBuffer`. Views of one buffer then get separate
   * buffers on the receiving side.
   */
  compactArrayBufferViews?: boolean;
  refs: Map<unknown, number>;
  plugins?: PluginWithBinaryMode<any, any, any>[];
  onSerialize: BinarySerializeCallback;
  onDone(): void;
  onError(error: unknown): void;
}

function registerCleanup(this: (() => void)[], cleanup: Cleanup) {
  this.push(cleanup);
}

// The stream only stands for the iterable in the plugin's data. The iterable
// is read when the stream is serialized, one value per accepted chunk.
function createStreamSource<T>(
  this: WeakMap<Stream<unknown>, AsyncIterable<unknown>>,
  source: AsyncIterable<T>,
): Stream<T> {
  const stream = createStream<T>();
  this.set(stream, source);
  return stream;
}

// Runs every cleanup even if one throws, and returns the first error.
function runCleanups(ctx: SerializerContext): { error: unknown } | undefined {
  const cleanups = ctx.cleanups;
  ctx.cleanups = [];
  let failure: { error: unknown } | undefined;
  for (let i = 0, len = cleanups.length; i < len; i++) {
    try {
      cleanups[i]();
    } catch (error) {
      failure ??= { error };
    }
  }
  return failure;
}

export function createSerializerContext(options: SerializerContextOptions): SerializerContext {
  const cleanups: Cleanup[] = [];
  const sources = new WeakMap<Stream<unknown>, AsyncIterable<unknown>>();

  return {
    alive: true,
    pending: 0,
    refs: options.refs ?? new Map(),
    // oxlint-disable-next-line prefer-nullish-coalescing -- A zero limit falls back to the default.
    depthLimit: options.depthLimit || DEFAULT_DEPTH_LIMIT,
    features: options.features ?? ALL_ENABLED ^ (options.disabledFeatures || 0),
    onSerialize: options.onSerialize,
    onDone: options.onDone,
    onError: options.onError,
    plugins: options.plugins,
    plainObjectPlugins: getPlainObjectPlugins(options.plugins),
    compactArrayBufferViews: !!options.compactArrayBufferViews,
    cleanups,
    sources,
    writer: createByteWriter(),

    pluginContext: {
      addCleanup: registerCleanup.bind(cleanups),
      streamSource: createStreamSource.bind(sources) as <T>(source: AsyncIterable<T>) => Stream<T>,
    },
  };
}

function pushPendingState(ctx: SerializerContext): void {
  ctx.pending++;
}

function popPendingState(ctx: SerializerContext): void {
  if (--ctx.pending <= 0) {
    finishSerialize(ctx);
  }
}

let CURRENT_DEPTH = 0;

function serializeWithDepth<T>(ctx: SerializerContext, depth: number, current: T): number {
  const prevDepth = CURRENT_DEPTH;
  CURRENT_DEPTH = depth;
  try {
    return serialize(ctx, current);
  } finally {
    CURRENT_DEPTH = prevDepth;
  }
}

function serializeWithError<T>(
  ctx: SerializerContext,
  depth: number,
  current: T,
): number | undefined {
  try {
    return serializeWithDepth(ctx, depth, current);
  } catch (err) {
    reportError(ctx, err);
    return NIL;
  }
}

/**
 * Reports a value that failed, after it sends the nodes written so far. Those
 * nodes already have ids in `refs`, so with refs shared between payloads, a
 * later payload can refer to them. They must reach the reader first.
 */
function reportError(ctx: SerializerContext, error: unknown): void {
  const alive = ctx.alive;
  send(ctx);
  // A write that fails reports its own error and stops serialization.
  if (alive === ctx.alive) {
    // A wrapper made only to carry a path around an error of the user is not
    // for the user: `onError` gets what was thrown, as in the stream mode.
    ctx.onError(unwrapPathError(error));
  }
}

function createID(ctx: SerializerContext, value: unknown): number {
  const id = ctx.refs.size + 1;
  ctx.refs.set(value, id);
  return id;
}

// Node sizes, in bytes, excluding variable-length payloads.
const BYTE = 1;
const UINT = 4;
const NUMBER = 8;

/**
 * Reserves `size` bytes for a node, then writes its type and first reference.
 * Every node is written in one go once the values it references have been
 * written, so nodes never interleave.
 */
function writeNode(
  ctx: SerializerContext,
  type: SerovalBinaryType,
  ref: number,
  size: number,
): ByteWriter {
  const writer = ctx.writer;
  reserveBytes(writer, BYTE + UINT + size);
  writer.bytes[writer.offset++] = type;
  writeUint(writer, ref);
  return writer;
}

function writeRefNode(
  ctx: SerializerContext,
  type: SerovalBinaryType,
  ref: number,
  value: number,
): void {
  writeUint(writeNode(ctx, type, ref, UINT), value);
}

function writeByteNode(
  ctx: SerializerContext,
  type: SerovalBinaryType,
  ref: number,
  value: number,
): void {
  writeByte(writeNode(ctx, type, ref, BYTE), value);
}

function writeUintNode(
  ctx: SerializerContext,
  type: SerovalBinaryType,
  ref: number,
  value: number,
): void {
  writeUint(writeNode(ctx, type, ref, UINT), value);
}

function writePairNode(
  ctx: SerializerContext,
  type: SerovalBinaryType,
  ref: number,
  first: number,
  second: number,
): void {
  const writer = writeNode(ctx, type, ref, UINT + UINT);
  writeUint(writer, first);
  writeUint(writer, second);
}

/**
 * Sends the nodes written so far as one chunk. Serialization writes nodes
 * synchronously and flushes once it hands control back: at the end of the
 * root, and after each settled Promise or stream event.
 */
function flush(ctx: SerializerContext): void | PromiseLike<void> {
  const bytes = flushBytes(ctx.writer);
  if (bytes) {
    return ctx.onSerialize(bytes);
  }
}

// A write failed: the transport is gone, so nothing more can be delivered.
// The error is reported even after `onDone`, since the last chunk can fail
// after the value has settled.
function failWrite(ctx: SerializerContext, error: unknown): void {
  ctx.onError(error);
  stopSerialize(ctx);
}

/**
 * Flushes, and handles a failed write. `onSerialize` may throw, or return a
 * promise that rejects when the peer disconnects. Left alone, that rejection
 * is unhandled and stops the process by default.
 */
function send(ctx: SerializerContext): void {
  let result: void | PromiseLike<void>;
  try {
    result = flush(ctx);
  } catch (error) {
    failWrite(ctx, error);
    return;
  }
  if (result && typeof result.then === 'function') {
    result.then(undefined, failWrite.bind(null, ctx));
  }
}

function serializePending(ctx: SerializerContext, source: number, amount: number): void {
  writeUintNode(ctx, SerovalBinaryType.Pending, source, amount);
}

// `refs` is keyed by the value being serialized, so a constant must be keyed
// by its runtime value and never by its `SerovalConstant` tag, otherwise the
// numbers 0-7 would collide with the tags of `null`, `true`, `NaN` and friends.
// `-0` gets a sentinel because a Map cannot tell `-0` and `0` apart.
const NEG_ZERO_KEY = {};

function serializeConstant(ctx: SerializerContext, key: unknown, value: SerovalConstant) {
  const id = createID(ctx, key);
  writeByteNode(ctx, SerovalBinaryType.Constant, id, value);
  return id;
}

function serializeNumber(ctx: SerializerContext, value: number) {
  switch (value) {
    case Number.POSITIVE_INFINITY:
      return serializeConstant(ctx, value, SerovalConstant.Inf);
    case Number.NEGATIVE_INFINITY:
      return serializeConstant(ctx, value, SerovalConstant.NegInf);
  }
  if (value !== value) {
    return serializeConstant(ctx, value, SerovalConstant.Nan);
  }
  if (Object.is(value, -0)) {
    return serializeConstant(ctx, NEG_ZERO_KEY, SerovalConstant.NegZero);
  }
  const id = createID(ctx, value);
  writeNumber(writeNode(ctx, SerovalBinaryType.Number, id, NUMBER), value);
  return id;
}

function serializeString(ctx: SerializerContext, value: string) {
  const id = createID(ctx, value);
  writeString(writeNode(ctx, SerovalBinaryType.String, id, 0), value);
  return id;
}

function serializeBigInt(ctx: SerializerContext, value: bigint) {
  const id = createID(ctx, value);
  const negative = value < 0n;
  const bytes = encodeBigint(negative ? -value : value);
  const writer = writeNode(ctx, SerovalBinaryType.BigInt, id, UINT + bytes.length);
  writeUint(writer, negative ? bytes.length + BIGINT_NEGATIVE_FLAG : bytes.length);
  writeBytes(writer, bytes);
  return id;
}

function serializeWellKnownSymbol(ctx: SerializerContext, value: symbol) {
  if (isWellKnownSymbol(value)) {
    const id = createID(ctx, value);
    writeByteNode(ctx, SerovalBinaryType.WKSymbol, id, INV_SYMBOL_REF[value]);
    return id;
  }
  // TODO allow plugins to support symbols?
  throw new SerovalUnsupportedTypeError(value);
}

// Extensible values need no flag, so the node is only sent for the others.
function serializeObjectFlag(ctx: SerializerContext, id: number, value: object): void {
  const flag = getObjectFlag(value);
  if (flag !== SerovalObjectFlags.None) {
    writeByteNode(ctx, SerovalBinaryType.ObjectFlag, id, flag);
  }
}

function serializeArray(ctx: SerializerContext, value: unknown[]) {
  const id = createID(ctx, value);
  const len = value.length;
  writeUintNode(ctx, SerovalBinaryType.Array, id, len);

  let pending = 0;
  let i = 0;
  try {
    for (; i < len; i++) {
      if (i in value) {
        const item = serialize(ctx, value[i]);
        const writer = writeNode(ctx, SerovalBinaryType.ArrayAssign, id, UINT + UINT);
        writeUint(writer, i);
        writeUint(writer, item);
        pending++;
      }
    }
  } catch (error) {
    throw addErrorPath(error, i);
  }
  const properties = getArrayProperties(value);
  if (properties) {
    pending += serializeArrayProperties(ctx, id, properties);
  }
  serializePending(ctx, id, pending);
  serializeObjectFlag(ctx, id, value);
  return id;
}

// The keys of an array that are not indices. Only string keys, so none of the
// symbols that `serializeProperties` checks for.
function serializeArrayProperties(
  ctx: SerializerContext,
  id: number,
  properties: Record<string, unknown>,
): number {
  const keys = Object.keys(properties);
  const len = keys.length;
  let i = 0;
  try {
    for (; i < len; i++) {
      const key = keys[i];
      serializeProperty(ctx, id, serialize(ctx, key), properties[key]);
    }
  } catch (error) {
    throw addErrorPath(error, keys[i]);
  }
  return len;
}

function serializeStreamNext(ctx: SerializerContext, depth: number, id: number, value: unknown) {
  if (ctx.alive) {
    const serialized = serializeWithError(ctx, depth, value);
    if (serialized) {
      writeRefNode(ctx, SerovalBinaryType.StreamNext, id, serialized);
    }
    send(ctx);
  }
}

function serializeStreamThrow(ctx: SerializerContext, depth: number, id: number, value: unknown) {
  if (ctx.alive) {
    const serialized = serializeWithError(ctx, depth, value);
    if (serialized) {
      writeRefNode(ctx, SerovalBinaryType.StreamThrow, id, serialized);
    }
    send(ctx);
  }
  popPendingState(ctx);
}

function serializeStreamReturn(ctx: SerializerContext, depth: number, id: number, value: unknown) {
  if (ctx.alive) {
    const serialized = serializeWithError(ctx, depth, value);
    if (serialized) {
      writeRefNode(ctx, SerovalBinaryType.StreamReturn, id, serialized);
    }
    send(ctx);
  }
  popPendingState(ctx);
}

function serializeStream(ctx: SerializerContext, current: Stream<unknown>) {
  const id = createID(ctx, current);
  pushPendingState(ctx);
  writeByteNode(ctx, SerovalBinaryType.Stream, id, 0);

  const prevDepth = CURRENT_DEPTH;

  const unsubscribe = current.on({
    next: serializeStreamNext.bind(null, ctx, prevDepth, id),
    throw: serializeStreamThrow.bind(null, ctx, prevDepth, id),
    return: serializeStreamReturn.bind(null, ctx, prevDepth, id),
  });
  // A stream that ended while subscribing has already released its slot.
  if (ctx.alive) {
    ctx.cleanups.push(unsubscribe);
  }
  return id;
}

type LiveEventType =
  | SerovalBinaryType.StreamNext
  | SerovalBinaryType.StreamThrow
  | SerovalBinaryType.StreamReturn;

// Sends one live stream event. The event is accepted, which lets the producer
// continue, only after `onSerialize` has accepted the chunk. Returns the error
// that stopped the stream, if any.
function serializeLiveEvent(
  ctx: SerializerContext,
  depth: number,
  id: number,
  type: LiveEventType,
  value: unknown,
  accept: () => void,
): unknown {
  if (!ctx.alive) {
    return NIL;
  }
  let serialized: number;
  try {
    serialized = serializeWithDepth(ctx, depth, value);
  } catch (error) {
    reportError(ctx, error);
    // The stream is cancelled with what was thrown, not a path wrapper.
    return unwrapPathError(error);
  }
  writeRefNode(ctx, type, id, serialized);
  let result: void | PromiseLike<void>;
  try {
    result = flush(ctx);
  } catch (error) {
    failWrite(ctx, error);
    return error;
  }
  if (result && typeof result.then === 'function') {
    result.then(accept, failWrite.bind(null, ctx));
  } else {
    accept();
  }
  return NIL;
}

function serializeLiveStream(ctx: SerializerContext, current: LiveStream<unknown>) {
  const id = createID(ctx, current);
  pushPendingState(ctx);
  writeByteNode(ctx, SerovalBinaryType.Stream, id, 1);

  const depth = CURRENT_DEPTH;

  const cancel = current.pump({
    next: serializeLiveEvent.bind(null, ctx, depth, id, SerovalBinaryType.StreamNext),
    throw: serializeLiveEvent.bind(null, ctx, depth, id, SerovalBinaryType.StreamThrow),
    return: serializeLiveEvent.bind(null, ctx, depth, id, SerovalBinaryType.StreamReturn),
    done() {
      popPendingState(ctx);
    },
    error(reason) {
      if (ctx.alive) {
        ctx.onError(reason);
        popPendingState(ctx);
      }
    },
  });
  ctx.cleanups.push(() => cancel());
  return id;
}

function noop(): void {
  // Nothing to do once the last event is sent.
}

/**
 * Sends an async iterable as a stream. The next value is pulled only after
 * `onSerialize` has accepted the chunk of the previous one, as the JSON stream
 * mode does. `identity` is the value the stream's id is registered under.
 */
function serializeAsyncSource(
  ctx: SerializerContext,
  identity: unknown,
  source: AsyncIterable<unknown>,
): number {
  const id = createID(ctx, identity);
  pushPendingState(ctx);
  writeByteNode(ctx, SerovalBinaryType.Stream, id, 0);

  const depth = CURRENT_DEPTH;
  const iterator = source[SYM_ASYNC_ITERATOR]();
  let active = true;

  // Ends the stream without another event. The iterator is returned once.
  function stop(): void {
    if (active) {
      active = false;
      Promise.resolve()
        .then(async () => {
          await iterator.return?.();
        })
        .catch(noop);
    }
  }

  function end(type: LiveEventType, value: unknown): void {
    active = false;
    serializeLiveEvent(ctx, depth, id, type, value, noop);
    popPendingState(ctx);
  }

  function onResult(result: IteratorResult<unknown>): void {
    if (!active) {
      return;
    }
    if (result.done) {
      end(SerovalBinaryType.StreamReturn, result.value);
    } else if (
      serializeLiveEvent(ctx, depth, id, SerovalBinaryType.StreamNext, result.value, pull) !== NIL
    ) {
      // The value was never sent, so stop the source, as the JSON stream mode
      // does. The error is already reported, and the stream never ends.
      stop();
      popPendingState(ctx);
    }
  }

  function onFailure(error: unknown): void {
    if (active) {
      end(SerovalBinaryType.StreamThrow, error);
    }
  }

  function pull(): void {
    if (!active || !ctx.alive) {
      return;
    }
    // `next` may throw, or return a result that is not a promise. Both are
    // handled after the current traversal, like a settled promise.
    new Promise<IteratorResult<unknown>>((resolve) => {
      resolve(iterator.next());
    }).then(onResult, onFailure);
  }

  ctx.cleanups.push(stop);
  pull();
  return id;
}

function serializeSequence(ctx: SerializerContext, value: Sequence) {
  const id = createID(ctx, value);
  const writer = writeNode(ctx, SerovalBinaryType.Sequence, id, UINT + UINT);
  writeInt(writer, value.t);
  writeInt(writer, value.d);
  const length = value.v.length;
  let i = 0;
  try {
    for (; i < length; i++) {
      const item = serialize(ctx, value.v[i]);
      writeRefNode(ctx, SerovalBinaryType.SequencePush, id, item);
    }
  } catch (error) {
    throw addErrorPath(error, i);
  }
  serializePending(ctx, id, length);
  return id;
}

function serializeIterator(ctx: SerializerContext, sequence: Sequence) {
  const id = createID(ctx, {});
  const source = serialize(ctx, sequence);
  writeRefNode(ctx, SerovalBinaryType.Iterator, id, source);
  return id;
}

function serializeAsyncIterator(ctx: SerializerContext, iterable: AsyncIterable<unknown>) {
  const id = createID(ctx, {});
  const source = serializeAsyncSource(ctx, {}, iterable);
  writeRefNode(ctx, SerovalBinaryType.AsyncIterator, id, source);
  return id;
}

function serializeProperty(ctx: SerializerContext, id: number, key: number, value: unknown): void {
  const serialized = serialize(ctx, value);
  writePairNode(ctx, SerovalBinaryType.ObjectAssign, id, key, serialized);
}

function serializeProperties(ctx: SerializerContext, id: number, properties: object) {
  const keys = Object.keys(properties);
  let pending = keys.length;
  let i = 0;
  try {
    for (; i < pending; i++) {
      const key = keys[i];
      serializeProperty(ctx, id, serialize(ctx, key), (properties as Record<string, unknown>)[key]);
    }
  } catch (error) {
    throw addErrorPath(error, keys[i]);
  }

  // Check special properties, symbols in this case
  if (SYM_ITERATOR in properties) {
    const key = serialize(ctx, SYM_ITERATOR);
    let value: number;
    try {
      value = serializeIterator(
        ctx,
        createSequenceFromIterable(properties as unknown as Iterable<unknown>),
      );
    } catch (error) {
      throw addErrorPath(error, 'Symbol.iterator');
    }
    writePairNode(ctx, SerovalBinaryType.ObjectAssign, id, key, value);
    pending++;
  }
  if (SYM_ASYNC_ITERATOR in properties) {
    const key = serialize(ctx, SYM_ASYNC_ITERATOR);
    let value: number;
    try {
      value = serializeAsyncIterator(ctx, properties as unknown as AsyncIterable<unknown>);
    } catch (error) {
      throw addErrorPath(error, 'Symbol.asyncIterator');
    }
    writePairNode(ctx, SerovalBinaryType.ObjectAssign, id, key, value);
    pending++;
  }
  if (SYM_TO_STRING_TAG in properties) {
    serializeProperty(ctx, id, serialize(ctx, SYM_TO_STRING_TAG), properties[SYM_TO_STRING_TAG]);
    pending++;
  }
  if (SYM_IS_CONCAT_SPREADABLE in properties) {
    serializeProperty(
      ctx,
      id,
      serialize(ctx, SYM_IS_CONCAT_SPREADABLE),
      properties[SYM_IS_CONCAT_SPREADABLE],
    );
    pending++;
  }

  serializePending(ctx, id, pending);
}

function serializePlainObject(ctx: SerializerContext, value: object, empty: boolean) {
  const id = createID(ctx, value);
  writeNode(ctx, empty ? SerovalBinaryType.NullConstructor : SerovalBinaryType.Object, id, 0);
  serializeProperties(ctx, id, value);
  serializeObjectFlag(ctx, id, value);
  return id;
}

function serializeDate(ctx: SerializerContext, value: Date) {
  const id = createID(ctx, value);
  writeNumber(writeNode(ctx, SerovalBinaryType.Date, id, NUMBER), value.getTime());
  return id;
}

function serializeError(ctx: SerializerContext, value: Error) {
  const id = createID(ctx, value);
  // The message can be any value. The decoder takes only a string, so it is
  // converted here, as the JSON modes do.
  // oxlint-disable-next-line typescript/no-unnecessary-type-conversion -- `message` can be reassigned to any value.
  const message = serialize(ctx, '' + value.message);
  const writer = writeNode(ctx, SerovalBinaryType.Error, id, BYTE + UINT);
  writeByte(writer, getErrorConstructor(value));
  writeUint(writer, message);
  serializeErrorProperties(ctx, id, value, false);
  return id;
}

// Errors always end with a `Pending` node, even with no extra properties, so
// the decoder can tell when the error is complete.
function serializeErrorProperties(
  ctx: SerializerContext,
  id: number,
  value: Error,
  aggregate: boolean,
): void {
  const properties = getErrorOptions(value, ctx.features, aggregate);
  if (properties) {
    serializeProperties(ctx, id, properties);
  } else {
    serializePending(ctx, id, 0);
  }
}

function serializeBoxed(ctx: SerializerContext, value: object) {
  const id = createID(ctx, value);
  let boxed: number;
  try {
    boxed = serialize(ctx, value.valueOf());
  } catch (error) {
    throw addErrorPath(error, 'valueOf');
  }
  writeRefNode(ctx, SerovalBinaryType.Boxed, id, boxed);
  return id;
}

function serializeArrayBuffer(ctx: SerializerContext, value: ArrayBuffer) {
  const id = createID(ctx, value);
  const arr = new Uint8Array(value);
  const writer = writeNode(ctx, SerovalBinaryType.ArrayBuffer, id, UINT + arr.length);
  writeUint(writer, arr.length);
  writeBytes(writer, arr);
  return id;
}

// With `compactArrayBufferViews`, a view sends a copy of only the bytes it
// covers, which starts at offset 0. Otherwise it sends its whole buffer.
function serializeViewBuffer(
  ctx: SerializerContext,
  value: ArrayBufferView,
  compact: boolean,
): number {
  try {
    return serialize(
      ctx,
      compact
        ? value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
        : value.buffer,
    );
  } catch (error) {
    throw addErrorPath(error, 'buffer');
  }
}

function serializeTypedArray(
  ctx: SerializerContext,
  value: TypedArrayValue,
  compact = ctx.compactArrayBufferViews,
) {
  if (value.length > MAX_TYPED_ARRAY_LENGTH) {
    throw new SerovalUnsupportedTypeError(value);
  }
  const id = createID(ctx, value);
  const buffer = serializeViewBuffer(ctx, value, compact);
  const writer = writeNode(ctx, SerovalBinaryType.TypedArray, id, BYTE + UINT + UINT + UINT);
  writeByte(writer, getTypedArrayTag(value));
  writeUint(writer, buffer);
  writeUint(writer, compact ? 0 : value.byteOffset);
  writeUint(writer, value.length);
  return id;
}

function serializeBigIntTypedArray(
  ctx: SerializerContext,
  value: BigIntTypedArrayValue,
  compact = ctx.compactArrayBufferViews,
) {
  if (value.length > MAX_TYPED_ARRAY_LENGTH) {
    throw new SerovalUnsupportedTypeError(value);
  }
  const id = createID(ctx, value);
  const buffer = serializeViewBuffer(ctx, value, compact);
  const writer = writeNode(ctx, SerovalBinaryType.BigIntTypedArray, id, BYTE + UINT + UINT + UINT);
  writeByte(writer, getBigIntTypedArrayTag(value));
  writeUint(writer, buffer);
  writeUint(writer, compact ? 0 : value.byteOffset);
  writeUint(writer, value.length);
  return id;
}

function serializeDataView(
  ctx: SerializerContext,
  value: DataView,
  compact = ctx.compactArrayBufferViews,
) {
  if (value.byteLength > MAX_TYPED_ARRAY_LENGTH) {
    throw new SerovalUnsupportedTypeError(value);
  }
  const id = createID(ctx, value);
  const buffer = serializeViewBuffer(ctx, value, compact);
  const writer = writeNode(ctx, SerovalBinaryType.DataView, id, UINT + UINT + UINT);
  writeUint(writer, buffer);
  writeUint(writer, compact ? 0 : value.byteOffset);
  writeUint(writer, value.byteLength);
  return id;
}

function serializeMap(ctx: SerializerContext, value: Map<unknown, unknown>) {
  const id = createID(ctx, value);
  writeNode(ctx, SerovalBinaryType.Map, id, 0);
  let i = 0;
  // Which half of the failing entry threw.
  let side: 'key' | 'value' = 'key';
  try {
    for (const [key, val] of value.entries()) {
      side = 'key';
      const serializedKey = serialize(ctx, key);
      side = 'value';
      const serializedValue = serialize(ctx, val);
      writePairNode(ctx, SerovalBinaryType.MapSet, id, serializedKey, serializedValue);
      i++;
    }
  } catch (error) {
    throw addErrorPath(error, i, side);
  }
  serializePending(ctx, id, value.size);
  serializeObjectFlag(ctx, id, value);
  return id;
}

function serializeSet(ctx: SerializerContext, value: Set<unknown>) {
  const id = createID(ctx, value);
  writeNode(ctx, SerovalBinaryType.Set, id, 0);
  let i = 0;
  try {
    for (const key of value.keys()) {
      const serialized = serialize(ctx, key);
      writeRefNode(ctx, SerovalBinaryType.SetAdd, id, serialized);
      i++;
    }
  } catch (error) {
    throw addErrorPath(error, i);
  }
  serializePending(ctx, id, value.size);
  serializeObjectFlag(ctx, id, value);
  return id;
}

function serializePromiseSuccess(
  ctx: SerializerContext,
  depth: number,
  id: number,
  value: unknown,
) {
  if (ctx.alive) {
    const serialized = serializeWithError(ctx, depth, value);
    if (serialized) {
      writeRefNode(ctx, SerovalBinaryType.PromiseSuccess, id, serialized);
    }
    send(ctx);
  }
  popPendingState(ctx);
}

function serializePromiseFailure(
  ctx: SerializerContext,
  depth: number,
  id: number,
  value: unknown,
) {
  if (ctx.alive) {
    const serialized = serializeWithError(ctx, depth, value);
    if (serialized) {
      writeRefNode(ctx, SerovalBinaryType.PromiseFailure, id, serialized);
    }
    send(ctx);
  }
  popPendingState(ctx);
}

function serializePromise(ctx: SerializerContext, value: Promise<unknown>) {
  const id = createID(ctx, value);
  writeNode(ctx, SerovalBinaryType.Promise, id, 0);
  const prevDepth = CURRENT_DEPTH;
  pushPendingState(ctx);
  value.then(
    serializePromiseSuccess.bind(null, ctx, prevDepth, id),
    serializePromiseFailure.bind(null, ctx, prevDepth, id),
  );
  return id;
}

function serializeRegExp(ctx: SerializerContext, value: RegExp) {
  const id = createID(ctx, value);
  const source = serialize(ctx, value.source);
  const flags = serialize(ctx, value.flags);
  writePairNode(ctx, SerovalBinaryType.RegExp, id, source, flags);
  return id;
}

function serializeAggregateError(ctx: SerializerContext, value: AggregateError) {
  const id = createID(ctx, value);
  // oxlint-disable-next-line typescript/no-unnecessary-type-conversion -- `message` can be reassigned to any value.
  const message = serialize(ctx, '' + value.message);
  writeRefNode(ctx, SerovalBinaryType.AggregateError, id, message);
  serializeErrorProperties(ctx, id, value, true);
  return id;
}

function serializeTemporal(
  ctx: SerializerContext,
  value: SerovalTemporalValue,
  type: SerovalTemporalType,
) {
  const id = createID(ctx, value);
  const iso = serialize(ctx, value.toString());
  const writer = writeNode(ctx, SerovalBinaryType.Temporal, id, BYTE + UINT);
  writeByte(writer, type);
  writeUint(writer, iso);
  return id;
}

// Matches the typed arrays that `getTypedArrayTag` can name, subclasses
// included.
function isTypedArray(value: object): value is TypedArrayValue {
  return (
    value instanceof Int8Array ||
    value instanceof Int16Array ||
    value instanceof Int32Array ||
    value instanceof Uint8Array ||
    value instanceof Uint16Array ||
    value instanceof Uint32Array ||
    value instanceof Uint8ClampedArray ||
    value instanceof Float32Array ||
    value instanceof Float64Array
  );
}

function serializeObjectPhase2(
  ctx: SerializerContext,
  current: object,
  currentClass: unknown,
): number {
  switch (currentClass) {
    case Object:
      return serializePlainObject(ctx, current as Record<string, unknown>, false);
    case NIL:
      return serializePlainObject(ctx, current as Record<string, unknown>, true);
    case Date:
      return serializeDate(ctx, current as Date);
    case Error:
    case EvalError:
    case RangeError:
    case ReferenceError:
    case SyntaxError:
    case TypeError:
    case URIError:
      return serializeError(ctx, current as unknown as Error);
    case Number:
    case Boolean:
    case String:
    case BigInt:
      return serializeBoxed(ctx, current);
    case ArrayBuffer:
      return serializeArrayBuffer(ctx, current as unknown as ArrayBuffer);
    case Int8Array:
    case Int16Array:
    case Int32Array:
    case Uint8Array:
    case Uint16Array:
    case Uint32Array:
    case Uint8ClampedArray:
    case Float32Array:
    case Float64Array:
      return serializeTypedArray(ctx, current as unknown as TypedArrayValue);
    case DataView:
      return serializeDataView(ctx, current as unknown as DataView);
    case Map:
      return serializeMap(ctx, current as unknown as Map<unknown, unknown>);
    case Set:
      return serializeSet(ctx, current as unknown as Set<unknown>);
    default:
      break;
  }
  // Promises
  if (currentClass === Promise || current instanceof Promise) {
    return serializePromise(ctx, current as unknown as Promise<unknown>);
  }
  const currentFeatures = ctx.features;
  if (currentFeatures & Feature.RegExp && currentClass === RegExp) {
    return serializeRegExp(ctx, current as unknown as RegExp);
  }
  // BigInt Typed Arrays
  if (currentFeatures & Feature.BigIntTypedArray) {
    switch (currentClass) {
      case BigInt64Array:
      case BigUint64Array:
        return serializeBigIntTypedArray(ctx, current as unknown as BigIntTypedArrayValue);
      default:
        break;
    }
  }
  if (
    currentFeatures & Feature.AggregateError &&
    typeof AggregateError !== 'undefined' &&
    (currentClass === AggregateError || current instanceof AggregateError)
  ) {
    return serializeAggregateError(ctx, current as unknown as AggregateError);
  }
  if (currentFeatures & Feature.Temporal && typeof Temporal !== 'undefined') {
    switch (currentClass) {
      case Temporal.Duration:
        return serializeTemporal(
          ctx,
          current as unknown as Temporal.Duration,
          SerovalTemporalType.Duration,
        );
      case Temporal.Instant:
        return serializeTemporal(
          ctx,
          current as unknown as Temporal.Instant,
          SerovalTemporalType.Instant,
        );
      case Temporal.PlainDate:
        return serializeTemporal(
          ctx,
          current as unknown as Temporal.PlainDate,
          SerovalTemporalType.PlainDate,
        );
      case Temporal.PlainDateTime:
        return serializeTemporal(
          ctx,
          current as unknown as Temporal.PlainDateTime,
          SerovalTemporalType.PlainDateTime,
        );
      case Temporal.PlainMonthDay:
        return serializeTemporal(
          ctx,
          current as unknown as Temporal.PlainMonthDay,
          SerovalTemporalType.PlainMonthDay,
        );
      case Temporal.PlainTime:
        return serializeTemporal(
          ctx,
          current as unknown as Temporal.PlainTime,
          SerovalTemporalType.PlainTime,
        );
      case Temporal.PlainYearMonth:
        return serializeTemporal(
          ctx,
          current as unknown as Temporal.PlainYearMonth,
          SerovalTemporalType.PlainYearMonth,
        );
      case Temporal.ZonedDateTime:
        return serializeTemporal(
          ctx,
          current as unknown as Temporal.ZonedDateTime,
          SerovalTemporalType.ZonedDateTime,
        );
    }
  }
  // Slow path. We only need to handle Errors and Iterators
  // since they have very broad implementations.
  if (current instanceof Error) {
    return serializeError(ctx, current);
  }
  // A subclass of a typed array, such as Node's `Buffer`, is sent as its base
  // class. The iterator path below would send one property per element, many
  // times the size, and skip the typed array length limit. Only the view's
  // own bytes are sent: small Buffers share one pool of memory, and sending
  // the whole pool would send other Buffers' contents.
  if (ArrayBuffer.isView(current)) {
    if (current instanceof DataView) {
      return serializeDataView(ctx, current, true);
    }
    if (isTypedArray(current)) {
      return serializeTypedArray(ctx, current, true);
    }
    if (current instanceof BigInt64Array || current instanceof BigUint64Array) {
      if (currentFeatures & Feature.BigIntTypedArray) {
        return serializeBigIntTypedArray(ctx, current, true);
      }
    } else {
      // A view with no tag, such as `Float16Array`, fails as in the JSON
      // modes instead of being sent as a plain object.
      throw new SerovalUnknownTypedArrayError();
    }
  }
  // Generator functions don't have a global constructor
  // despite existing
  if (SYM_ITERATOR in current || SYM_ASYNC_ITERATOR in current) {
    return serializePlainObject(ctx, current, !!currentClass);
  }
  throw new SerovalUnsupportedTypeError(current);
}

function serializePlugin(
  ctx: SerializerContext,
  value: object,
  // oxlint-disable-next-line no-explicit-any -- Plugin is invariant, so any is needed to hold every plugin.
  plugins: PluginWithBinaryMode<any, any, any>[] | undefined,
) {
  if (plugins) {
    for (let i = 0, len = plugins.length; i < len; i++) {
      const current = plugins[i];
      if (current.test(value)) {
        const id = createID(ctx, value);
        const tag = serialize(ctx, current.tag);
        const payload = serialize(ctx, current.binary.serialize(value, ctx.pluginContext));
        writePairNode(ctx, SerovalBinaryType.Plugin, id, tag, payload);
        return id;
      }
    }
  }
  return undefined;
}

function serializeObject(ctx: SerializerContext, value: object): number {
  const prevDepth = CURRENT_DEPTH;
  CURRENT_DEPTH += 1;
  try {
    if (Array.isArray(value)) {
      return serializeArray(ctx, value);
    }
    if (isStream(value)) {
      if (isLiveStream(value)) {
        return serializeLiveStream(ctx, value as unknown as LiveStream<unknown>);
      }
      const source = ctx.sources.get(value);
      if (source) {
        return serializeAsyncSource(ctx, value, source);
      }
      return serializeStream(ctx, value);
    }
    if (isSequence(value)) {
      return serializeSequence(ctx, value);
    }
    const currentClass = getObjectClass(value);
    if (currentClass === OpaqueReference) {
      return serialize(ctx, (value as OpaqueReference<unknown, unknown>).replacement);
    }
    // Plain objects skip the plugins that set `skipPlainObjects`, like the
    // parsers. The prototype check keeps class instances whose prototype has
    // no own `constructor` from skipping them.
    const serialized = serializePlugin(
      ctx,
      value,
      currentClass === Object && Object.getPrototypeOf(value) === Object.prototype
        ? ctx.plainObjectPlugins
        : ctx.plugins,
    );
    if (serialized != null) {
      return serialized;
    }
    return serializeObjectPhase2(ctx, value, currentClass);
  } finally {
    CURRENT_DEPTH = prevDepth;
  }
}

function serializeReference(ctx: SerializerContext, value: unknown, key: string) {
  const id = createID(ctx, value);
  const serialized = serialize(ctx, key);
  writeRefNode(ctx, SerovalBinaryType.Reference, id, serialized);
  return id;
}

function serializeFunction(ctx: SerializerContext, current: Function) {
  const plugin = serializePlugin(ctx, current, ctx.plugins);
  if (plugin) {
    return plugin;
  }
  throw new SerovalUnsupportedTypeError(current);
}

function serialize<T>(ctx: SerializerContext, current: T): number {
  if (CURRENT_DEPTH >= ctx.depthLimit) {
    throw new SerovalDepthLimitError(ctx.depthLimit);
  }
  // `-0` must not reuse the id of `0`: both are the same Map key. It is
  // stored under its own key, so a repeated `-0` reuses its first id instead
  // of being registered again, which would hand out an id twice.
  const currentID = ctx.refs.get(Object.is(current, -0) ? NEG_ZERO_KEY : current);
  if (currentID != null) {
    return currentID;
  }
  // A value registered with `createReference` is sent by its key, the same
  // as in the other modes. The receiving side must register the same key.
  if (
    (typeof current === 'object' && current) ||
    typeof current === 'function' ||
    typeof current === 'symbol'
  ) {
    const key = getReferenceID(current);
    if (key !== undefined) {
      return serializeReference(ctx, current, key);
    }
  }
  switch (typeof current) {
    case 'boolean':
      return serializeConstant(
        ctx,
        current,
        current ? SerovalConstant.True : SerovalConstant.False,
      );
    case 'undefined':
      return serializeConstant(ctx, current, SerovalConstant.Undefined);
    case 'number':
      return serializeNumber(ctx, current);
    case 'string':
      return serializeString(ctx, current as string);
    case 'bigint':
      return serializeBigInt(ctx, current as bigint);
    case 'object': {
      if (current) {
        return serializeObject(ctx, current);
      }
      return serializeConstant(ctx, current, SerovalConstant.Null);
    }
    case 'symbol':
      return serializeWellKnownSymbol(ctx, current);
    case 'function': {
      return serializeFunction(ctx, current);
    }
    default:
      throw new SerovalUnsupportedTypeError(current);
  }
}

const ENDIANNESS = NATIVE_LITTLE_ENDIAN ? SerovalEndianness.LE : SerovalEndianness.BE;

export function startSerialize<T>(ctx: SerializerContext, value: T) {
  const writer = ctx.writer;
  reserveBytes(writer, BYTE + BYTE);
  writeByte(writer, SerovalBinaryType.Preamble);
  writeByte(writer, ENDIANNESS);
  // Hold a pending slot for the duration of the root traversal: a source that
  // completes synchronously (an already-finished Stream, for example) would
  // otherwise end the serialization before the root node is written.
  pushPendingState(ctx);
  const serialized = serializeWithError(ctx, 0, value);
  if (serialized) {
    reserveBytes(writer, BYTE + UINT);
    writeByte(writer, SerovalBinaryType.Root);
    writeUint(writer, serialized);
    send(ctx);

    popPendingState(ctx);
  } else {
    // Nodes written before the failure are still sent.
    send(ctx);
    // The root failed and was reported through `onError`. Sources that already
    // started would otherwise keep running with no root to attach to.
    stopSerialize(ctx);
  }
}

// Serialization finished normally: every pending value has settled.
function finishSerialize(ctx: SerializerContext): void {
  if (ctx.alive) {
    ctx.alive = false;
    const failure = runCleanups(ctx);
    if (failure) {
      ctx.onError(failure.error);
    } else {
      ctx.onDone();
    }
  }
}

// Serialization ended early. Sources are stopped and `onDone` is not called.
// A cleanup error is not reported, so it cannot hide the error that caused
// the stop.
function stopSerialize(ctx: SerializerContext): void {
  if (ctx.alive) {
    ctx.alive = false;
    runCleanups(ctx);
  }
}

/**
 * Aborts serialization. Pending sources are stopped and their cleanups run.
 * `onDone` is not called. A cleanup error is reported through `onError`.
 */
export function endSerialize(ctx: SerializerContext): void {
  if (ctx.alive) {
    ctx.alive = false;
    const failure = runCleanups(ctx);
    if (failure) {
      ctx.onError(failure.error);
    }
  }
}
