import { ALL_ENABLED, Feature } from '../core/compat';
import {
  BIG_INT_TYPED_ARRAY_CONSTRUCTOR,
  type BigIntTypedArrayTag,
  CONSTANT_VAL,
  ERROR_CONSTRUCTOR,
  type ErrorConstructorTag,
  type SerovalConstant,
  SerovalObjectFlags,
  SerovalTemporalType,
  SYMBOL_REF,
  type Symbols,
  TYPED_ARRAY_CONSTRUCTOR,
  type TypedArrayTag,
} from '../core/constants';
import { getDevMessage, getProdMessage } from '../core/error-catalog';
import { PROMISE_CONSTRUCTOR, type PromiseConstructorResolver } from '../core/constructors';
import {
  SerovalArrayBufferLimitError,
  SerovalArrayLengthLimitError,
  SerovalBinaryWorkLimitError,
  SerovalDeserializationError,
  SerovalError,
  SerovalMalformedBinarySourceError,
  SerovalMalformedBinaryTypeError,
  SerovalMissingBinaryRefError,
  SerovalMissingPluginError,
  SerovalPluginValidationError,
  SerovalUnexpectedBinaryTypeError,
  SerovalUnknownBinaryTypeError,
} from '../core/errors';
import type { PluginWithBinaryMode } from '../core/plugin';
import { isIdInRange } from '../core/id-range';
import { getReference } from '../core/reference';
import { createSequence, type Sequence, sequenceToIterator } from '../core/sequence';
import { Stream, streamToAsyncIterable } from '../core/stream';
import {
  SYM_ASYNC_ITERATOR,
  SYM_IS_CONCAT_SPREADABLE,
  SYM_ITERATOR,
  SYM_TO_STRING_TAG,
} from '../core/symbols';
import { isArrayIndexKey } from '../core/utils/array-properties';
import { constructError } from '../core/utils/error';
import { isForeignThenable, isThenMethod, isThenable } from '../core/utils/thenable';
import type { Validator } from '../core/validator';
import {
  BIGINT_LENGTH_MASK,
  BIGINT_NEGATIVE_FLAG,
  STRING_LENGTH_MASK,
  decodeBigint,
  decodeString,
  decodeStringUTF16,
} from './encoder';
import { SerovalBinaryType, SerovalEndianness } from './nodes';

const MAX_REGEXP_SOURCE_LENGTH = 20_000;
// Each escape such as `\p{L}` or `\p{RGI_Emoji}` can cost the engine a large
// share of a millisecond to build, so one payload builds only a few dozen.
// Same limit as JSON mode.
const MAX_REGEXP_PROPERTY_ESCAPES = 32;
// Default for all the payloads that share a reference map. Same as JSON mode.
const DEFAULT_MAX_SESSION_REGEXP_ESCAPES = 1024;
const REGEXP_PROPERTY_ESCAPE = /\\[pP]\{/g;
// The emoji properties of strings (`\p{RGI_Emoji}` and its sequences, `v`
// mode only) cost the engine many times more than other property escapes,
// so each one takes this many units of the budget. Same as JSON mode.
const REGEXP_EMOJI_ESCAPE_COST = 16;
const REGEXP_EMOJI_ESCAPE = /\\p\{RGI_Emoji/g;

// Same as the default `maxArrayBufferLength` of the deserializer.
const MAX_TYPED_ARRAY_LENGTH = 1_000_000;
// Same default as `maxBase64Length` in JSON mode, counted in bytes.
const DEFAULT_MAX_ARRAY_BUFFER_LENGTH = 1_000_000;
// An Array node states its length, and holes cost no bytes, so a few bytes
// could claim an array that takes a consumer minutes to loop over.
const DEFAULT_MAX_ARRAY_LENGTH = 1_000_000;
// Holes a payload may declare before each one must be paid for with a byte
// of input. Small sparse arrays such as `[1, , 3]` stay within it.
const FREE_ARRAY_HOLES = 64;
// Steps that subtree waits may take per byte of input, past a free amount.
// An honest payload walks each node about twice, and every node takes bytes.
const WALK_STEPS_PER_BYTE = 4;
const FREE_WALK_STEPS = 65_536;
// Bytes of strings and buffers that plugins may get again, per byte of input,
// past a free amount. Equal strings share one node, so honest payloads repeat
// some, such as many URLs with the same address.
const REPEATED_PLUGIN_BYTES_PER_BYTE = 64;
const DEFAULT_MAX_REPEATED_PLUGIN_BYTES = 64 * 1024 * 1024;
// The size from which each reference to a string or buffer counts, and not
// only the first one in a plugin's payload.
const MIN_REPEATED_INPUT_SIZE = 128;
// Counts stop here, so that they never become Infinity or NaN.
const MAX_PLUGIN_WORK = Number.MAX_SAFE_INTEGER;
// What one entry costs when the count reads what a promise or a stream
// delivered, as its readers do.
const PLUGIN_ENTRY_BYTES = 16;
// How many of the values that every reader of a promise or a stream came
// through are kept.
const MAX_PLUGIN_PASSED = 32;
// How many groups of readers a promise or a stream keeps. Readers that came
// through different promises and streams are told apart up to this number.
const MAX_PLUGIN_GROUPS = 64;
const NO_IDS: number[] = [];
const NO_ITEMS: [number, number][] = [];

// The join state of a container: how many child assignments are still
// outstanding, and a resolver that fires once the count reaches zero.
// Most writes take one value, so they are queued without wrapping.
type QueuedAssignment =
  | {
      many: false;
      ref: number;
      apply: (value: unknown) => void;
      reached?: PromiseConstructorResolver;
    }
  | {
      many: true;
      refs: number[];
      apply: (values: unknown[]) => void;
      reached?: PromiseConstructorResolver;
    };

// A stream event that waits for its value, or behind one that does.
interface StreamEvent {
  value: number;
  // The event ends the stream.
  final: boolean;
  send: (target: Stream<unknown>, value: unknown) => void;
}

const ignoreRejection = (): void => {};

// Takes the place of a queued write once it has been applied.
const DRAINED: QueuedAssignment = {
  many: false,
  ref: 0,
  apply() {},
};

// Takes the place of a queued stream event once it has been sent.
const SENT: StreamEvent = {
  value: 0,
  final: false,
  send() {},
};

interface PendingState {
  count: number;
  // Set once the container's `Pending` node is read. Assignments after it,
  // or a second `Pending`, are malformed.
  declared: boolean;
  // Assignments waiting on a Plugin value. They release the count later, so
  // a payload may end while they are still running.
  inflight: number;
  // Set once every assignment has been applied.
  settled: boolean;
  // Assignment nodes read for the container. Its `Pending` node must state
  // the same amount.
  received: number;
  // Keys and indices already assigned to the container. The serializer writes
  // each one once, so a second assignment to the same slot is malformed. It
  // would also let a later chunk overwrite a value a plugin already validated,
  // after the validators ran but before the plugin reads the field again.
  assignedSlots: Set<unknown> | undefined;
  // Assignments waiting behind one that waits on a plugin, so they apply in
  // wire order. Set while the queue drains. A plain list keeps a queued write
  // as small as its node, even when the plugin never resolves.
  queue: QueuedAssignment[] | undefined;
  // The queued write whose value is being waited for. Every write before it
  // has been applied.
  current: QueuedAssignment | undefined;
  // The declared length of an Array, which every index must stay below. -1
  // for the other containers.
  length: number;
  // The `ObjectAssign` nodes received for an Array, which fill no slot.
  properties: number;
  // The value and the flag its `ObjectFlag` node named. It is applied when the
  // container settles, before anything that waits for it can hand it over.
  flag: { target: object; flag: SerovalObjectFlags } | undefined;
  // The component whose search goes on once the container settles.
  search: Component | undefined;
  // Created only when something waits for the container to settle.
  resolver: PromiseConstructorResolver | undefined;
  // Set when the payload that declared the container failed before the
  // container settled. Its waits then fail too, and it takes no more nodes,
  // so a later payload of the session cannot wait on it forever.
  failure: { reason: unknown } | undefined;
}

// Settled containers that all reach each other, or a single id, and the state
// of the search for open containers below it.
interface Component {
  // Set once this component was merged into another one.
  parent: Component | undefined;
  ids: number[];
  // Ids whose children are not all known to be complete, and the index of the
  // first child that is not.
  todo: { id: number; at: number }[];
  // What the search of this component waits for: an open container, or
  // another component. Following `blockedBy` never leads back here, because
  // components in a cycle are merged.
  open: PendingState | undefined;
  blockedBy: Component | undefined;
  // Components that this one blocks.
  blocking: Component[];
  // Waits that end once this component is complete.
  waits: PromiseConstructorResolver[];
  // Why the last search failed.
  failure: { reason: unknown } | undefined;
}

// What lies below a container that a plugin got and that takes no more
// children.
interface PluginRecord {
  // Bytes of the strings and buffers that the container leads to through
  // values that never change, each counted as often as it leads there.
  bytes: number;
  // The children that are not such values, each with how often the
  // container names it: what leads to a promise or a stream, to a plugin
  // value that was not built, or back to a container that holds this one.
  items: [number, number][] | undefined;
}

// Readers of a promise or a stream that plugins got, or the readers that
// wait at a container with nothing to read below it.
interface PluginReaders {
  // How many readers came to it.
  count: number;
  // Values that every one of them came through. A reader does not read a
  // value again that it is in, so what it gets here is counted without them.
  passed: number[];
  // For a promise or a stream: the promises and streams in `passed`, which
  // tell its groups apart.
  key: string;
  // For a promise or a stream: what one of these readers reads from
  // everything delivered so far. Dropped when `passed` gets shorter.
  weight: PluginHistoryWeight | undefined;
}

interface PluginHistoryWeight {
  bytes: number;
  // Set when a reader comes to something there that can still change, so
  // each reader has to go through it.
  leads: boolean;
}

// What a count of `readPluginInputs` found.
interface PluginRead {
  // Something below the value can still take children.
  partial: boolean;
  // A reader finds bytes below the value, or may find some later.
  sized: boolean;
  // The bytes that one reader reads.
  found: number;
  // A reader comes to something that can still change.
  leads: boolean;
}

// A container, a promise or a stream that the count of a plugin's inputs is
// in.
interface PluginFrame {
  id: number;
  // The children to go into, each with how often it is named.
  todo: [number, number][];
  index: number;
  // The readers that are in it, and how often its holder names it.
  times: number;
  count: number;
  // How often one reader of the count is in it.
  ways: number;
  // What its record takes.
  bytes: number;
  items: Map<number, number> | undefined;
  // Set when a plugin already got it before this count.
  again: boolean;
  // Set when the count goes through all children of a container that takes
  // no more, so what it finds is kept.
  build: boolean;
  // Set when a reader finds bytes below it, or may find some later.
  sized: boolean;
  // Set when something below it can still take children.
  partial: boolean;
  // For a promise or a stream that a plugin gets for the first time: what
  // it delivered so far.
  history: Map<number, number> | undefined;
}

function createPluginFrame(
  id: number,
  todo: [number, number][],
  holder: PluginFrame | undefined,
  count: number,
  again: boolean,
  build: boolean,
): PluginFrame {
  return {
    id,
    todo,
    index: 0,
    times: holder ? capPluginWork(holder.times * count) : 0,
    count,
    ways: holder ? capPluginWork(holder.ways * count) : 1,
    bytes: 0,
    items: undefined,
    again,
    build,
    sized: false,
    partial: false,
    history: undefined,
  };
}

// What one plugin's data holds by the count of `extendPluginReach`, or what
// lies below a value that plugins got more than once.
interface PluginReach {
  // Bytes of the strings and buffers below the value.
  bytes: number;
  // How many times a plugin got the value again.
  repeats: number;
  // Ids that are already counted, so a value that comes again, or that points
  // back at its stream, adds nothing.
  seen: Set<number>;
  // Set for the data of a plugin, which gets its values for the first time.
  payload: boolean;
}

export interface ReferenceMap {
  // Map id to its deserialized value. Identity is known synchronously for
  // every node except a Plugin, so the value is stored raw - no promise, no
  // box - and read back synchronously via `getRefSync`.
  values: Map<number, unknown>;
  // Ids whose identity is not yet known: a Plugin whose `deserialize` has not
  // returned. Its promise resolves to the raw value, which is also written
  // into `values` on completion.
  deferred: Map<number, Promise<unknown>>;
  // Map id to its encoded type
  types: Map<number, SerovalBinaryType>;
  // Resolvers for Promise nodes: the real, user-facing settle.
  promiseResolvers: Map<number, PromiseConstructorResolver>;
  // Join state for containers: outstanding child count plus its resolver.
  // Disjoint from `promiseResolvers` - a Promise is never a container and a
  // container is never a Promise - so neither one has to be told apart from
  // the other by its node type.
  pendingResolvers: Map<number, PendingState>;
  // How many containers in `pendingResolvers` have not settled yet. While it
  // is zero, every subtree is complete and nothing has to be awaited.
  unsettled: number;
  // Maps a container id to the ids it holds, so a subtree can be awaited
  children: Map<number, number[]>;
  // Ids whose whole subtree is known to be settled. A settled container takes
  // no more assignments, so this never has to be undone, and later waits skip
  // these ids instead of walking them again.
  complete: Set<number>;
  // What the searches for open containers learned about the ids that are not
  // in `complete` yet.
  components: Map<number, Component>;
  // Ids whose subtree holds no open container. A closed container takes no
  // more assignments, so this never has to be undone either.
  closed: Set<number>;
  // Set once an assignment names an id that is not declared yet. Such an id
  // can later be declared as anything, so a closed container may then hold a
  // value declared after it, such as a plugin that waits on that container.
  forwardRefs: boolean;
  // Bytes received by every payload that uses this map, and the steps that
  // subtree waits took. The steps may not outgrow the bytes, so many small
  // nodes cannot make the waits walk one large subtree again and again.
  inputBytes: number;
  walkSteps: number;
  // The same for the count of `extendPluginReach`, which has its own limits.
  reachWalkSteps: number;
  reachedPluginBytes: number;
  reachInputs: Set<number>;
  reachBuffers: Set<ArrayBufferLike>;
  reachWeights: Map<number, PluginReach>;
  // The plugin data that holds an open promise or stream, by its id.
  reachWaiters: Map<number, Set<PluginReach>>;
  // Unicode property escapes that the RegExp nodes of every payload used.
  regexpEscapes: number;
  // Ids that an earlier plugin's payload reached, and the bytes of strings
  // and buffers handed to plugins again. A plugin parses or copies what it
  // gets, so one long string shared by many plugin values would be parsed once
  // per value.
  pluginInputs: Set<number>;
  // Buffers that a plugin got, on their own or through a view.
  pluginBuffers: Set<ArrayBufferLike>;
  // Bytes of the BigInt nodes. A bigint does not tell its own size.
  bigintSizes: Map<number, number>;
  repeatedPluginBytes: number;
  // The steps of the counts that were paid for as such bytes.
  paidWalkSteps: number;
  // What lies below each container that a plugin got and that takes no more
  // children. A reader that reaches the container again is counted from it.
  pluginRecords: Map<number, PluginRecord>;
  // The readers of each Promise or Stream that a plugin got while it could
  // still deliver a value, so that the value is counted when it arrives.
  // Readers that came by different ways are kept apart, in a few groups.
  pluginListeners: Map<number, PluginReaders[]>;
  // The readers that wait at a container with nothing to read below it.
  pluginReaders: Map<number, PluginReaders>;
  // For each Promise or Stream that a plugin got: the values it delivered
  // that a reader has to go into, each with how often it was delivered.
  pluginHistory: Map<number, Map<number, number>>;
  // The values below which a reader finds bytes, or may find some later.
  pluginSized: Set<number>;
  // For a value that is not one of those: the containers that name it and
  // the promises and streams that delivered it.
  pluginParents: Map<number, Set<number>>;
  // Containers that got a size below them while readers waited there.
  pluginReleases: number[];
  // Set once the input passed a work limit. The counts are then unfinished.
  limited: boolean;
  // For a plugin value that was not built when a reader came to it: how often
  // plugins get it once it is built.
  pluginLate: Map<number, number>;
  // Values that each Promise settled with and each Stream sent. They are not
  // in `children`, because waits do not go past a Promise or a Stream.
  delivered: Map<number, Set<number>>;
  // For a stream: the values that it sent again, once for each time after
  // the first. A reader of the stream gets each of them.
  resent: Map<number, number[]>;
  // Promises that settled and streams that ended, which deliver no more.
  finished: Set<number>;
}

export function createReferenceMap(): ReferenceMap {
  return {
    values: new Map(),
    deferred: new Map(),
    types: new Map(),
    promiseResolvers: new Map(),
    pendingResolvers: new Map(),
    unsettled: 0,
    children: new Map(),
    complete: new Set(),
    components: new Map(),
    closed: new Set(),
    forwardRefs: false,
    inputBytes: 0,
    walkSteps: 0,
    reachWalkSteps: 0,
    reachedPluginBytes: 0,
    reachInputs: new Set(),
    reachBuffers: new Set(),
    reachWeights: new Map(),
    reachWaiters: new Map(),
    regexpEscapes: 0,
    pluginInputs: new Set(),
    pluginBuffers: new Set(),
    bigintSizes: new Map(),
    repeatedPluginBytes: 0,
    paidWalkSteps: 0,
    pluginRecords: new Map(),
    pluginListeners: new Map(),
    pluginReaders: new Map(),
    pluginHistory: new Map(),
    pluginSized: new Set(),
    pluginParents: new Map(),
    pluginReleases: [],
    limited: false,
    pluginLate: new Map(),
    delivered: new Map(),
    resent: new Map(),
    finished: new Set(),
  };
}

export interface DeserializerContextOptions {
  read(): Promise<Uint8Array | undefined>;
  onError(error: unknown): void;
  refs?: ReferenceMap;
  plugins?: PluginWithBinaryMode<any, any, any>[];
  disabledFeatures?: number;
  features?: number;
  /** Largest `ArrayBuffer`, in bytes, that the payload may hold. */
  maxArrayBufferLength?: number;
  /** Largest array length that the payload may hold. */
  maxArrayLength?: number;
  /**
   * Most Unicode property escapes, such as `\p{L}`, that the RegExp values of
   * all payloads with the same `refs` may hold. Emoji sequence properties
   * count as 16. Defaults to 1,024.
   */
  maxSessionRegExpEscapes?: number;
  /**
   * Bytes of strings and buffers that plugins may get again, on top of 64
   * for each byte received. Raise it for one plugin value that holds a large
   * graph whose values link to each other. Defaults to 64 MiB.
   */
  maxRepeatedPluginBytes?: number;
  /**
   * Stops decoding when aborted. The root value, if it is not decoded yet, and
   * every unsettled promise and open stream are rejected with the reason.
   */
  signal?: AbortSignal;
}

/** The result of {@link deserializeStart}. */
export interface DeserializeResult<T> {
  value: T;
  /** Promises and streams in the value that have not settled or ended yet. */
  readonly pending: number;
}

export interface DeserializerContext {
  read(): Promise<Uint8Array | undefined>;
  onError(error: unknown): void;
  refs: ReferenceMap;
  plugins?: PluginWithBinaryMode<any, any, any>[];
  maxArrayBufferLength: number;
  maxArrayLength: number;
  maxSessionRegExpEscapes: number;
  maxRepeatedPluginBytes: number;
  signal: AbortSignal | undefined;
  root: {
    resolver: PromiseConstructorResolver;
    found: boolean;
    // Set by the payload's `Root` node. A payload has one.
    read: boolean;
  };
  done: boolean;
  // The bytes being parsed, a view over them, and the read position.
  buffer: Uint8Array;
  view: DataView;
  offset: number;
  littleEndian: boolean;
  // Chunks read but not yet joined into `buffer`, and their total size.
  // Joining once per read target keeps many small chunks from being copied
  // over and over.
  chunks: Uint8Array[];
  chunkSize: number;
  // Holds the bytes of many small chunks, which come before `chunks`. It has
  // room to grow, and `stagedSize` bytes of it are in use.
  staged: Uint8Array;
  stagedSize: number;
  features: number;
  // Values created by this payload that must settle before it ends.
  containers: number[];
  openPromises: Set<number>;
  openStreams: Set<number>;
  // Promises and streams whose last node was read but whose value is still
  // being built. They are settled or ended with the error if the payload
  // fails before that.
  settlingPromises: Set<number>;
  endingStreams: Set<number>;
  // Events per stream that wait for a value to be complete. Later events
  // queue behind them, so they arrive in wire order.
  streamQueues: Map<number, StreamEvent[]>;
  aborted: boolean;
  // The container whose `Pending` node was the last node read. It is held
  // open until the next node, which may be its `ObjectFlag`.
  closing: PendingState | undefined;
  // Waits on a subtree that are still running, so a second wait on the same
  // id joins the first instead of walking the subtree again.
  subtreeWaits: Map<number, Promise<void>>;
  // Unicode property escapes the payload's RegExp nodes may still use.
  regexpPropertyEscapes: number;
  // Array holes the payload may still declare. A hole costs no bytes on the
  // wire but a slot in memory, so their total is capped by `maxArrayLength`.
  arrayHoles: number;
  // Bytes the payload received so far. Holes past `FREE_ARRAY_HOLES` must
  // not outnumber them.
  inputBytes: number;
}

// Chunks smaller than this on average are copied together once there are
// `MAX_SMALL_CHUNKS` of them.
const SMALL_CHUNK_SIZE = 1024;
const MAX_SMALL_CHUNKS = 64;

const EMPTY_BYTES = new Uint8Array(0);

// An invalid option is a mistake in how the API is called, so it stays a
// standard error that carries its catalog code.
function assertLimitOption(option: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    const error = new RangeError(
      import.meta.env.PROD ? getProdMessage('SRV026') : getDevMessage('SRV026', { option, value }),
    );
    throw Object.assign(error, { code: 'SRV026' });
  }
}

export function createDeserializerContext(
  options: DeserializerContextOptions,
): DeserializerContext {
  const maxArrayBufferLength = options.maxArrayBufferLength ?? DEFAULT_MAX_ARRAY_BUFFER_LENGTH;
  assertLimitOption('maxArrayBufferLength', maxArrayBufferLength);
  const maxArrayLength = options.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH;
  assertLimitOption('maxArrayLength', maxArrayLength);
  const maxSessionRegExpEscapes =
    options.maxSessionRegExpEscapes ?? DEFAULT_MAX_SESSION_REGEXP_ESCAPES;
  assertLimitOption('maxSessionRegExpEscapes', maxSessionRegExpEscapes);
  const maxRepeatedPluginBytes =
    options.maxRepeatedPluginBytes ?? DEFAULT_MAX_REPEATED_PLUGIN_BYTES;
  assertLimitOption('maxRepeatedPluginBytes', maxRepeatedPluginBytes);
  const ctx: DeserializerContext = {
    read: options.read,
    // The work limit stops the payload wherever it is reported. A count that
    // stopped half way leaves values that later nodes would hand over uncounted.
    onError(error) {
      if (error instanceof SerovalBinaryWorkLimitError) {
        // Several values can report the limit that stopped the payload.
        if (!ctx.aborted) {
          options.onError(error);
          abortDeserialize(ctx, error);
        }
        return;
      }
      options.onError(error);
    },
    refs: options.refs || createReferenceMap(),
    plugins: options.plugins,
    maxArrayBufferLength,
    maxArrayLength,
    maxSessionRegExpEscapes,
    maxRepeatedPluginBytes,
    signal: options.signal,
    features: options.features ?? ALL_ENABLED ^ (options.disabledFeatures || 0),
    done: false,
    buffer: EMPTY_BYTES,
    view: new DataView(EMPTY_BYTES.buffer),
    offset: 0,
    littleEndian: true,
    chunks: [],
    chunkSize: 0,
    staged: EMPTY_BYTES,
    stagedSize: 0,
    containers: [],
    openPromises: new Set(),
    openStreams: new Set(),
    settlingPromises: new Set(),
    endingStreams: new Set(),
    streamQueues: new Map(),
    aborted: false,
    closing: undefined,
    subtreeWaits: new Map(),
    regexpPropertyEscapes: MAX_REGEXP_PROPERTY_ESCAPES,
    arrayHoles: maxArrayLength,
    inputBytes: 0,
    root: {
      resolver: PROMISE_CONSTRUCTOR(),
      found: false,
      read: false,
    },
  };
  return ctx;
}

async function readChunk(ctx: DeserializerContext) {
  pushDeserializeChunk(ctx, await ctx.read());
}

function bufferedBytes(ctx: DeserializerContext): number {
  return ctx.buffer.length - ctx.offset;
}

function availableBytes(ctx: DeserializerContext): number {
  return bufferedBytes(ctx) + ctx.stagedSize + ctx.chunkSize;
}

function setBuffer(ctx: DeserializerContext, buffer: Uint8Array): void {
  ctx.buffer = buffer;
  ctx.view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  ctx.offset = 0;
}

function clearChunks(ctx: DeserializerContext): void {
  ctx.chunks = [];
  ctx.chunkSize = 0;
  ctx.staged = EMPTY_BYTES;
  ctx.stagedSize = 0;
}

// A chunk costs a few hundred bytes of memory on top of its contents, so many
// tiny chunks would take far more memory than the bytes received. Once there
// are many of them, their bytes move to `staged`. It doubles when full, so
// each byte is copied a constant number of times on average.
function stageSmallChunks(ctx: DeserializerContext): void {
  const chunks = ctx.chunks;
  if (chunks.length < MAX_SMALL_CHUNKS || ctx.chunkSize >= chunks.length * SMALL_CHUNK_SIZE) {
    return;
  }
  const size = ctx.stagedSize + ctx.chunkSize;
  if (size > ctx.staged.length) {
    const grown = new Uint8Array(Math.max(size, ctx.staged.length * 2));
    grown.set(ctx.staged.subarray(0, ctx.stagedSize));
    ctx.staged = grown;
  }
  let offset = ctx.stagedSize;
  for (const chunk of chunks) {
    ctx.staged.set(chunk, offset);
    offset += chunk.length;
  }
  ctx.stagedSize = size;
  ctx.chunks = [];
  ctx.chunkSize = 0;
}

// Joins the unread bytes and the chunks read so far into one buffer. A
// single chunk with nothing left over is used as is.
function joinChunks(ctx: DeserializerContext): void {
  const chunks = ctx.chunks;
  const rest = bufferedBytes(ctx);
  if (rest === 0 && ctx.stagedSize === 0 && chunks.length === 1) {
    setBuffer(ctx, chunks[0]);
  } else {
    const result = new Uint8Array(rest + ctx.stagedSize + ctx.chunkSize);
    result.set(ctx.buffer.subarray(ctx.offset));
    result.set(ctx.staged.subarray(0, ctx.stagedSize), rest);
    let offset = rest + ctx.stagedSize;
    for (let i = 0, len = chunks.length; i < len; i++) {
      result.set(chunks[i], offset);
      offset += chunks[i].length;
    }
    setBuffer(ctx, result);
  }
  clearChunks(ctx);
}

// Makes the next `length` bytes contiguous. Returns false if they have not
// been read yet.
function ensureBuffered(ctx: DeserializerContext, length: number): boolean {
  if (bufferedBytes(ctx) >= length) {
    return true;
  }
  if (availableBytes(ctx) >= length) {
    joinChunks(ctx);
    return true;
  }
  return false;
}

// The functions below read from the buffer. `drain` checks that the whole
// node is buffered before it is parsed, so they never run past the end.

function readBytes(ctx: DeserializerContext, length: number): Uint8Array {
  const start = ctx.offset;
  ctx.offset += length;
  return ctx.buffer.subarray(start, ctx.offset);
}

function deserializeKnownValue<T extends Record<string, unknown>, K extends keyof T>(
  type: SerovalBinaryType,
  record: T,
  key: K,
): T[K] {
  if (Object.hasOwn(record, key)) {
    return record[key];
  }
  throw new SerovalMalformedBinaryTypeError(type);
}

function deserializeByte(ctx: DeserializerContext): number {
  return ctx.buffer[ctx.offset++];
}

function deserializeUint(ctx: DeserializerContext): number {
  const value = ctx.view.getUint32(ctx.offset, ctx.littleEndian);
  ctx.offset += 4;
  return value;
}

function deserializeInt(ctx: DeserializerContext): number {
  const value = ctx.view.getInt32(ctx.offset, ctx.littleEndian);
  ctx.offset += 4;
  return value;
}

function deserializeNumberValue(ctx: DeserializerContext): number {
  const value = ctx.view.getFloat64(ctx.offset, ctx.littleEndian);
  ctx.offset += 8;
  return value;
}

function deserializePreamble(ctx: DeserializerContext): void {
  switch (deserializeByte(ctx) as SerovalEndianness) {
    case SerovalEndianness.LE:
      ctx.littleEndian = true;
      break;
    case SerovalEndianness.BE:
      ctx.littleEndian = false;
      break;
    default:
      throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.Preamble);
  }
}

// Reads a byte that is only ever `0` or `1`.
function deserializeBit(ctx: DeserializerContext, type: SerovalBinaryType): number {
  const value = deserializeByte(ctx);
  if (value > 1) {
    throw new SerovalMalformedBinaryTypeError(type);
  }
  return value;
}

function upsert(ctx: DeserializerContext, id: number, value: unknown) {
  ctx.refs.values.set(id, value);
}

function deserializeId(ctx: DeserializerContext, type: SerovalBinaryType): number {
  // parse ID
  const id = deserializeUint(ctx);
  // Ids stay close to the count already declared, so that input cannot pick
  // ids that share one bucket of the tables keyed by id.
  if (!isIdInRange(id, ctx.refs.types.size)) {
    throw new SerovalMalformedBinaryTypeError(type);
  }
  // An id is declared once. Redeclaring it would swap the value behind refs
  // that were already validated against the first declaration.
  if (ctx.refs.types.has(id)) {
    throw new SerovalMalformedBinaryTypeError(type);
  }
  // Mark id
  ctx.refs.types.set(id, type);
  return id;
}

// Reads the id of a value that a node holds. The value may not be declared
// yet, as when a plugin's payload holds the plugin's own value, but its id
// must be in the range a declaration accepts: these ids also end up in tables
// keyed by id.
function deserializeValueRef(ctx: DeserializerContext, type: SerovalBinaryType): number {
  const ref = deserializeUint(ctx);
  if (!isIdInRange(ref, ctx.refs.types.size)) {
    throw new SerovalMalformedBinaryTypeError(type);
  }
  return ref;
}

function deserializeRef(
  ctx: DeserializerContext,
  type: SerovalBinaryType,
  expected: SerovalBinaryType,
) {
  const ref = deserializeUint(ctx);
  if (expected != null) {
    const marker = ctx.refs.types.get(ref);
    if (marker == null) {
      throw new SerovalMalformedBinaryTypeError(type);
    }
    if (marker !== expected) {
      throw new SerovalUnexpectedBinaryTypeError(type, expected, marker);
    }
  }
  return ref;
}

/**
 * Same as {@link deserializeRef}, for the nodes that legitimately accept more
 * than one target type. Untrusted input must never be able to aim an operation
 * node at a node type the serializer would never pair it with.
 */
function deserializeRefOf(
  ctx: DeserializerContext,
  type: SerovalBinaryType,
  expected: SerovalBinaryType[],
) {
  const ref = deserializeUint(ctx);
  const marker = ctx.refs.types.get(ref);
  if (marker == null) {
    throw new SerovalMalformedBinaryTypeError(type);
  }
  if (expected.indexOf(marker) === -1) {
    throw new SerovalUnexpectedBinaryTypeError(type, expected[0], marker);
  }
  return ref;
}

// The serializer only emits properties for these node types.
const PROPERTY_TARGETS = [
  SerovalBinaryType.Array,
  SerovalBinaryType.Object,
  SerovalBinaryType.NullConstructor,
  SerovalBinaryType.Error,
  SerovalBinaryType.AggregateError,
];

// ...and only tracks object flags for these.
const FLAG_TARGETS = [
  SerovalBinaryType.Object,
  SerovalBinaryType.NullConstructor,
  SerovalBinaryType.Array,
  SerovalBinaryType.Map,
  SerovalBinaryType.Set,
];

// ...and only counts pending sub-nodes for these. A Promise must not be in
// this list: its resolver lives in the same table and settling it here would
// hand the consumer `true` instead of the serialized value.
const PENDING_TARGETS = [
  SerovalBinaryType.Object,
  SerovalBinaryType.NullConstructor,
  SerovalBinaryType.Array,
  SerovalBinaryType.Sequence,
  SerovalBinaryType.Map,
  SerovalBinaryType.Set,
  SerovalBinaryType.Error,
  SerovalBinaryType.AggregateError,
];

function trackChild(ctx: DeserializerContext, parent: number, child: number): void {
  if (!ctx.refs.types.has(child)) {
    ctx.refs.forwardRefs = true;
  }
  const current = ctx.refs.children.get(parent);
  if (current) {
    current.push(child);
  } else {
    ctx.refs.children.set(parent, [child]);
  }
}

// Tells without a search that no container reachable from `id` is open. False
// means that a search has to find out.
function isKnownComplete(refs: ReferenceMap, id: number): boolean {
  return (
    refs.unsettled === 0 ||
    refs.complete.has(id) ||
    // Not a container, and holds none.
    (!refs.pendingResolvers.has(id) && !refs.children.has(id))
  );
}

function getMerged(component: Component): Component {
  let current = component;
  while (current.parent) {
    // Shorten the chain for the next lookup.
    current.parent = current.parent.parent ?? current.parent;
    current = current.parent;
  }
  return current;
}

function getComponent(refs: ReferenceMap, id: number): Component {
  const known = refs.components.get(id);
  if (known) {
    return getMerged(known);
  }
  const component: Component = {
    parent: undefined,
    ids: [id],
    todo: [{ id, at: 0 }],
    open: undefined,
    blockedBy: undefined,
    blocking: [],
    waits: [],
    failure: undefined,
  };
  refs.components.set(id, component);
  return component;
}

// Appends the shorter list to the longer one and returns that one, so many
// merges copy each item only a few times.
function joinLists<T>(left: T[], right: T[]): T[] {
  const [target, source] = left.length < right.length ? [right, left] : [left, right];
  for (const item of source) {
    target.push(item);
  }
  return target;
}

// Tells if the search of `from` waits for `target`, directly or not.
function isBlockedBy(refs: ReferenceMap, from: Component, target: Component): boolean {
  let current = from;
  while (current.blockedBy) {
    chargeWalk(refs, 1);
    current = getMerged(current.blockedBy);
    if (current === target) {
      return true;
    }
  }
  return false;
}

// Merges `from`, and every component on the way from it to `target`.
function mergeCycle(target: Component, from: Component): void {
  let current = from;
  while (current !== target) {
    const next = getMerged(current.blockedBy!);
    current.parent = target;
    current.blockedBy = undefined;
    target.ids = joinLists(target.ids, current.ids);
    target.todo = joinLists(target.todo, current.todo);
    target.blocking = joinLists(target.blocking, current.blocking);
    target.waits = joinLists(target.waits, current.waits);
    current = next;
  }
}

// Clears what the components that waited for `component` wait for, and returns
// them.
function releaseBlocked(component: Component): Component[] {
  const released: Component[] = [];
  for (const item of component.blocking) {
    const blocked = getMerged(item);
    if (blocked !== component && blocked.blockedBy && getMerged(blocked.blockedBy) === component) {
      blocked.blockedBy = undefined;
      released.push(blocked);
    }
  }
  component.blocking = [];
  return released;
}

// Ends every wait on the component, and on those it blocks, with an error. A
// later wait searches again from where this one stopped.
function failSearch(start: Component, reason: unknown): void {
  const queue = [start];
  for (const component of queue) {
    component.open = undefined;
    component.failure = { reason };
    for (const wait of component.waits) {
      wait.f(reason);
    }
    component.waits = [];
    for (const blocked of releaseBlocked(component)) {
      queue.push(blocked);
    }
  }
}

// Goes on with the search of one component until it is complete or blocked.
// Returns the components to go on with next.
function searchComponent(refs: ReferenceMap, component: Component): Component[] {
  while (component.todo.length > 0) {
    chargeWalk(refs, 1);
    const item = component.todo[component.todo.length - 1];
    const entry = refs.pendingResolvers.get(item.id);
    if (entry && !entry.settled) {
      if (entry.failure) {
        throw entry.failure.reason;
      }
      component.open = entry;
      entry.search = component;
      return [];
    }
    const children = refs.children.get(item.id);
    if (!children || item.at === children.length) {
      component.todo.pop();
      continue;
    }
    const child = children[item.at];
    // A settled container does not hold a child that is not declared: the
    // write that named it failed.
    if (!refs.types.has(child) || isKnownComplete(refs, child)) {
      item.at++;
      continue;
    }
    const next = getComponent(refs, child);
    if (next === component) {
      item.at++;
      continue;
    }
    // Only a component that blocks another one can be part of a cycle.
    if (component.blocking.length > 0 && isBlockedBy(refs, next, component)) {
      item.at++;
      mergeCycle(component, next);
      continue;
    }
    component.blockedBy = next;
    next.blocking.push(component);
    return next.open || next.blockedBy ? [] : [next];
  }
  for (const id of component.ids) {
    refs.complete.add(id);
    refs.components.delete(id);
  }
  for (const wait of component.waits) {
    wait.s(undefined);
  }
  return releaseBlocked(component);
}

/**
 * Searches for open containers below a component, until it is complete or
 * something blocks it.
 *
 * Many values can wait on one large value, so all searches share what they
 * learn. A settled container takes no more children, which makes every finding
 * final: a complete child stays complete, and containers that reach each other
 * are merged for good. A search that meets an open container stops there, and
 * goes on from the same place once that container settles. Each link between
 * two containers is therefore followed once, however many values wait and
 * however many containers settle one by one.
 */
function runSearch(refs: ReferenceMap, start: Component): void {
  const queue = [start];
  while (queue.length > 0) {
    const component = queue.pop()!;
    component.failure = undefined;
    try {
      for (const next of searchComponent(refs, component)) {
        queue.push(next);
      }
    } catch (error) {
      failSearch(component, error);
    }
  }
}

// Goes on with the search that an open container blocked, now that it settled.
function resumeSearch(refs: ReferenceMap, entry: PendingState): void {
  const component = entry.search;
  if (component) {
    entry.search = undefined;
    // A search that failed since then no longer waits for the container.
    if (component.open === entry) {
      component.open = undefined;
      runSearch(refs, component);
    }
  }
}

// Tells if a container reachable from `id` has not settled, or if finding out
// failed. A wait on `id` then reports the failure.
function isSubtreeOpen(refs: ReferenceMap, id: number): boolean {
  if (isKnownComplete(refs, id)) {
    return false;
  }
  const component = getComponent(refs, id);
  if (!component.open && !component.blockedBy) {
    runSearch(refs, component);
  }
  return !refs.complete.has(id);
}

/**
 * Waits until every container reachable from `id` has applied all of its
 * assignments. A node's ref resolves with its *shell* as early as possible so
 * that cycles can be built at all, which means a freshly resolved container
 * may still be empty; this is how a consumer waits for the real thing.
 *
 * Promise and Stream nodes are deliberately not awaited: they are the parts of
 * the format that are meant to stay open after the value is handed over.
 *
 * `owner` is the plugin id whose payload is being materialized, if any. A
 * container inside that payload holding the plugin's own value can never
 * settle - that value is what we are building - so it is stepped over. A
 * payload of plugin A holding plugin B whose payload holds A is beyond that
 * guard and is not supported.
 *
 * Returns `undefined` when there is nothing to wait for. Waits on the same id
 * share one promise.
 */
// Returns the wait itself, with no async frame of its own, so a plugin that
// waits on a value that never settles holds only its own frame.
function awaitSubtree(
  ctx: DeserializerContext,
  id: number,
  owner?: number,
): Promise<void> | undefined {
  if (!isSubtreeOpen(ctx.refs, id)) {
    return undefined;
  }
  // Every container in a plugin's payload was closed before the Plugin node,
  // and a closed container takes no more assignments, so none can hold the
  // plugin and its wait can be shared. Only an assignment that named an id
  // before its declaration can make a closed container hold it. The wait then
  // steps over the containers that hold its own value, so it cannot be
  // shared.
  if (owner != null && ctx.refs.forwardRefs) {
    return walkOwnPayload(ctx, id, owner);
  }
  let wait = ctx.subtreeWaits.get(id);
  if (!wait) {
    const component = getComponent(ctx.refs, id);
    if (component.failure) {
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- The wait fails with the reason the search failed with, as given.
      return Promise.reject(component.failure.reason);
    }
    const resolver = PROMISE_CONSTRUCTOR();
    component.waits.push(resolver);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The search resolves it with nothing.
    wait = resolver.p as Promise<void>;
    ctx.subtreeWaits.set(id, wait);
  }
  return wait;
}

function chargeWalk(refs: ReferenceMap, steps: number): void {
  refs.walkSteps += steps;
  if (refs.limited || refs.walkSteps > refs.inputBytes * WALK_STEPS_PER_BYTE + FREE_WALK_STEPS) {
    // A count that stopped half way leaves the session's counts unfinished,
    // so every later count of the same references stops too.
    refs.limited = true;
    throw new SerovalBinaryWorkLimitError();
  }
}

// The size of a string, a buffer or a bigint that a plugin would parse or copy.
function getPluginInputSize(ctx: DeserializerContext, id: number): number {
  const value = ctx.refs.values.get(id);
  switch (ctx.refs.types.get(id)) {
    case SerovalBinaryType.String:
    case SerovalBinaryType.ArrayBuffer:
    case SerovalBinaryType.TypedArray:
    case SerovalBinaryType.BigIntTypedArray:
    case SerovalBinaryType.DataView:
      return getByteSize(value);
    case SerovalBinaryType.BigInt:
      return ctx.refs.bigintSizes.get(id) ?? 0;
    case SerovalBinaryType.Plugin:
      // A nested plugin hands on the value it built, which may be a string or
      // a buffer it got from its own payload. What another value holds is
      // counted through that payload, see `isPluginValueLeaf`.
      return value instanceof Error ? getByteSize(value.message) : getByteSize(value);
    default:
      // The strings and buffers of any other node are nodes of their own.
      return 0;
  }
}

/**
 * Tells whether the count stops at the value that the plugin `id` built. A
 * string or a buffer has its own size, and a number or another value that
 * holds nothing has none. Any other value can hold what the plugin was given,
 * in a field, in a list or as it is. A reader of such a value is counted as a
 * reader of the plugin's data. A plugin that puts its data into its value
 * more than once multiplies it by itself, which is not counted.
 */
function isPluginValueLeaf(refs: ReferenceMap, id: number): boolean {
  const value = refs.values.get(id);
  switch (typeof value) {
    case 'object':
      return value === null || value instanceof ArrayBuffer || ArrayBuffer.isView(value);
    case 'function':
    case 'bigint':
    case 'symbol':
      // A bigint or the description of a symbol can be made of the data.
      return false;
    default:
      return true;
  }
}

function getByteSize(value: unknown): number {
  if (typeof value === 'string') {
    return value.length;
  }
  // A view counts the bytes it shows, so many small views may share a buffer.
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return value.byteLength;
  }
  return 0;
}

function getInputBuffer(ctx: DeserializerContext, id: number): ArrayBufferLike | undefined {
  const value = ctx.refs.values.get(id);
  if (ArrayBuffer.isView(value)) {
    return value.buffer;
  }
  return value instanceof ArrayBuffer ? value : undefined;
}

function capPluginWork(value: number): number {
  return value < MAX_PLUGIN_WORK ? value : MAX_PLUGIN_WORK;
}

function addRepeatedPluginBytes(ctx: DeserializerContext, bytes: number): void {
  const refs = ctx.refs;
  refs.repeatedPluginBytes = capPluginWork(refs.repeatedPluginBytes + bytes);
  if (
    refs.limited ||
    refs.repeatedPluginBytes >
      refs.inputBytes * REPEATED_PLUGIN_BYTES_PER_BYTE + ctx.maxRepeatedPluginBytes
  ) {
    refs.limited = true;
    throw new SerovalBinaryWorkLimitError();
  }
}

function compareIds(a: number, b: number): number {
  return a - b;
}

function canDeliver(ctx: DeserializerContext, id: number): boolean {
  const type = ctx.refs.types.get(id);
  return (
    (type === SerovalBinaryType.Promise || type === SerovalBinaryType.Stream) &&
    !ctx.refs.finished.has(id)
  );
}

// Notes that `holder` names `id` `count` times more.
function addPluginItem(holder: PluginFrame, id: number, count: number): void {
  if (holder.items) {
    holder.items.set(id, capPluginWork((holder.items.get(id) ?? 0) + count));
  } else {
    holder.items = new Map([[id, count]]);
  }
}

// Notes that a reader of `parent` comes to `id`. While `id` has nothing to
// read below it, the parent is kept to be told when that changes. Otherwise
// the parent leads to bytes too, whatever the count saw on its way.
function addPluginParent(refs: ReferenceMap, id: number, parent: number): void {
  if (refs.pluginSized.has(id)) {
    markPluginSized(refs, parent);
    return;
  }
  const parents = refs.pluginParents.get(id);
  if (parents) {
    parents.add(parent);
  } else {
    refs.pluginParents.set(id, new Set([parent]));
  }
}

/**
 * Notes that a reader of `id` finds bytes below it, or may find some later.
 * The same then holds for everything that leads to `id`. The readers that
 * wait at one of those values are listed, to be sent on by
 * `releasePluginReaders`. A value is noted once, so all calls together follow
 * each reference once.
 */
function markPluginSized(refs: ReferenceMap, id: number): void {
  if (refs.pluginSized.has(id)) {
    return;
  }
  refs.pluginSized.add(id);
  const queue = [id];
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    if (refs.pluginReaders.has(current)) {
      refs.pluginReleases.push(current);
    }
    const parents = refs.pluginParents.get(current);
    if (parents) {
      refs.pluginParents.delete(current);
      for (const parent of parents) {
        if (!refs.pluginSized.has(parent)) {
          refs.pluginSized.add(parent);
          queue.push(parent);
        }
      }
    }
  }
}

// Tells whether `id` is a value that never changes and that holds no bytes,
// such as a number or a list of numbers. A reader finds nothing to count in
// it, now or later.
function isPluginNothing(ctx: DeserializerContext, id: number): boolean {
  const refs = ctx.refs;
  const type = refs.types.get(id);
  if (
    type === undefined ||
    type === SerovalBinaryType.Promise ||
    type === SerovalBinaryType.Stream
  ) {
    return false;
  }
  if (type === SerovalBinaryType.Plugin) {
    if (!refs.values.has(id)) {
      return false;
    }
    if (isPluginValueLeaf(refs, id)) {
      return getPluginInputSize(ctx, id) === 0;
    }
    // Otherwise it holds what its data holds, as a container does.
  }
  if (refs.pendingResolvers.get(id)?.declared === false) {
    return false;
  }
  if (refs.children.has(id)) {
    const record = refs.pluginRecords.get(id);
    return record !== undefined && !record.items && record.bytes === 0;
  }
  return getPluginInputSize(ctx, id) === 0;
}

// Counts a string, a buffer or another value that holds nothing, for `times`
// readers. Returns its size.
function chargePluginLeaf(
  ctx: DeserializerContext,
  again: boolean,
  id: number,
  times: number,
): number {
  const refs = ctx.refs;
  const size = getPluginInputSize(ctx, id);
  let less = 0;
  if (!refs.pluginInputs.has(id)) {
    refs.pluginInputs.add(id);
    // A plugin gets the value for the first time, unless it is a new view of
    // a buffer that a plugin already got.
    const buffer = getInputBuffer(ctx, id);
    if (!buffer || !refs.pluginBuffers.has(buffer)) {
      less = 1;
    }
    if (buffer) {
      refs.pluginBuffers.add(buffer);
    }
  } else if (size < MIN_REPEATED_INPUT_SIZE && !again) {
    // A short value costs about as much as the entry that names it again,
    // but only one reader pays for that entry, and only where the entry
    // itself is new.
    less = 1;
  }
  if (size > 0 && times > less) {
    addRepeatedPluginBytes(ctx, capPluginWork(size * (times - less)));
  }
  return size;
}

/**
 * Counts `root` and everything a plugin can read from it, for `times` readers
 * that come to it at once. The count goes where a reader goes that copies
 * what it is given: into a container each time something names it, and into
 * what a promise or a stream delivered. A value that a plugin gets for the
 * first time is free once. Every other time counts, whether a payload names a
 * long string again or names a container again that holds it, and containers
 * named again inside each other multiply.
 *
 * A reference back to a container that the reader is in closes a cycle. A
 * reader that follows it never ends, so it is not followed and not counted.
 * The readers of this count are in every value of `inside` as well.
 *
 * A reader that comes to a promise or a stream that can still deliver is
 * noted there, with values it is in. What the promise or stream delivers
 * later is counted for every reader noted, by a count that is inside the
 * values that all of them came through. The readers which that count meets
 * at other promises and streams are noted with those values only, which is
 * never more than a reader really is in. So a value is left out only where
 * no reader reads it, and the count is never below what the readers read.
 *
 * What lies below a container that takes no more children is kept:
 *
 * - The bytes it leads to through values that never change are counted from
 *   the kept number, and only the children that lead elsewhere are gone
 *   through again.
 * - A child that one container names many times is gone through once, for
 *   that many readers.
 * - While nothing with a size lies below a kept container, its readers wait
 *   there. They are sent on, by `releasePluginReaders`, once a promise or a
 *   stream below it delivers something with a size. So values without a size
 *   that lead to each other through many streams cost one step each.
 *
 * `paid` is set where only the readers of a promise or a stream do the work,
 * which is then paid for as bytes read again.
 */
function readPluginInputs(
  ctx: DeserializerContext,
  root: number,
  times: number,
  inside: number[] | undefined,
  paid: boolean,
): PluginRead {
  const refs = ctx.refs;
  const total = createPluginFrame(root, NO_ITEMS, undefined, 1, false, false);
  total.times = times;
  const within = inside ? new Set(inside) : undefined;
  const stack: PluginFrame[] = [];
  const walking = new Set<number>();
  // The promises and streams that the count is in.
  let crossed = 0;
  let found = 0;
  let leads = false;

  function chargeEntries(entries: number): void {
    // What a promise or a stream delivered is read by its readers alone, so
    // that work is paid for as bytes read again.
    if (paid || crossed > 0) {
      refs.paidWalkSteps += entries;
      addRepeatedPluginBytes(ctx, capPluginWork(entries * PLUGIN_ENTRY_BYTES));
    } else {
      chargeWalk(refs, entries);
    }
  }

  // Tells whether every reader of this count is in `id`.
  function isPassed(id: number): boolean {
    return walking.has(id) || within?.has(id) === true;
  }

  // Lists values that the readers of this count are in, the nearest first.
  // Those are the ones that a delivered value names most.
  function listPassed(): number[] {
    const passed: number[] = [];
    for (let i = stack.length - 1; i >= 0 && passed.length < MAX_PLUGIN_PASSED; i--) {
      passed.push(stack[i].id);
    }
    if (inside) {
      for (let i = 0; i < inside.length && passed.length < MAX_PLUGIN_PASSED; i++) {
        passed.push(inside[i]);
      }
    }
    return passed;
  }

  // Keeps only the values in `readers.passed` that the readers of this count
  // are in too.
  function narrowPassed(readers: PluginReaders): void {
    const passed = readers.passed;
    let kept = 0;
    for (const value of passed) {
      if (isPassed(value)) {
        passed[kept] = value;
        kept++;
      }
    }
    if (kept < passed.length) {
      passed.length = kept;
      readers.weight = undefined;
    }
  }

  // Notes `readers` more readers that wait at the container `id`.
  function addReaders(id: number, readers: number): void {
    leads = true;
    if (readers === 0) {
      return;
    }
    const known = refs.pluginReaders.get(id);
    if (known) {
      known.count = capPluginWork(known.count + readers);
      chargeEntries(1 + (known.passed.length >> 2));
      narrowPassed(known);
      return;
    }
    const passed = listPassed();
    chargeEntries(1 + (passed.length >> 2));
    refs.pluginReaders.set(id, { count: readers, passed, key: '', weight: undefined });
  }

  // Names the promises and streams among `passed`.
  function createGroupKey(passed: number[]): string {
    const sources: number[] = [];
    for (const value of passed) {
      const type = refs.types.get(value);
      if (type === SerovalBinaryType.Promise || type === SerovalBinaryType.Stream) {
        sources.push(value);
      }
    }
    return sources.sort(compareIds).join(',');
  }

  /**
   * Notes `readers` more readers at the promise or stream `id`, and returns
   * the group they are in.
   *
   * A delivered value is counted for each group, without the values that the
   * whole group is in. Readers that came through the same promises and
   * streams are one group, which keeps only the values that all of them are
   * in. Readers that came through other ones are another group: a reader
   * that came through a stream does not come to it again, and a group that
   * forgot that would count such a reader each time round. Past a number of
   * groups, the readers join the group they share most with. So a group
   * never names a value that one of its readers is not in.
   */
  function joinListeners(id: number, readers: number): PluginReaders | undefined {
    leads = true;
    if (readers === 0) {
      return undefined;
    }
    let groups = refs.pluginListeners.get(id);
    if (!groups) {
      groups = [];
      refs.pluginListeners.set(id, groups);
    }
    const passed = listPassed();
    const key = createGroupKey(passed);
    chargeEntries(1 + ((passed.length + groups.length) >> 2));
    for (const group of groups) {
      if (group.key === key) {
        group.count = capPluginWork(group.count + readers);
        narrowPassed(group);
        return group;
      }
    }
    if (groups.length < MAX_PLUGIN_GROUPS) {
      const group: PluginReaders = { count: readers, passed, key, weight: undefined };
      groups.push(group);
      return group;
    }
    let nearest = groups[0];
    let shared = -1;
    let lookups = 0;
    for (const group of groups) {
      let overlap = 0;
      lookups += group.passed.length;
      for (const value of group.passed) {
        if (isPassed(value)) {
          overlap++;
        }
      }
      if (overlap > shared) {
        nearest = group;
        shared = overlap;
      }
    }
    chargeEntries(lookups >> 2);
    nearest.count = capPluginWork(nearest.count + readers);
    narrowPassed(nearest);
    nearest.key = createGroupKey(nearest.passed);
    return nearest;
  }

  // What one reader of `group` reads from what `id` delivered so far.
  function weighHistory(
    id: number,
    group: PluginReaders,
    history: Map<number, number>,
  ): PluginHistoryWeight {
    const weight: PluginHistoryWeight = { bytes: 0, leads: false };
    const cuts = [id];
    for (const value of group.passed) {
      cuts.push(value);
    }
    chargeEntries(history.size + 1);
    for (const [value, count] of history) {
      // A count for no reader: it only looks.
      const read = readPluginInputs(ctx, value, 0, cuts, true);
      weight.bytes = capPluginWork(weight.bytes + capPluginWork(read.found * count));
      if (read.leads) {
        weight.leads = true;
        break;
      }
    }
    group.weight = weight;
    return weight;
  }

  // Tells whether `id` holds nothing that the count has to go into.
  function isLeaf(id: number, type: SerovalBinaryType): boolean {
    if (type === SerovalBinaryType.Plugin) {
      // A plugin gets the value that a nested plugin built. The count goes on
      // into that plugin's data when the value can hold it.
      return refs.values.has(id) && isPluginValueLeaf(refs, id);
    }
    return (
      type !== SerovalBinaryType.Promise &&
      type !== SerovalBinaryType.Stream &&
      !refs.children.has(id) &&
      refs.pendingResolvers.get(id)?.declared !== false
    );
  }

  // Starts on the children of `id`, which `holder` names `count` times. The
  // strings and buffers among them are counted here. The others are listed
  // with how often each one is named.
  function enter(
    holder: PluginFrame,
    id: number,
    count: number,
    children: Iterable<number>,
    size: number,
    build: boolean,
  ): PluginFrame {
    chargeEntries(size + 1);
    const again = refs.pluginInputs.has(id) || holder.again;
    const frame = createPluginFrame(id, NO_ITEMS, holder, count, again, build);
    if (refs.types.get(id) === SerovalBinaryType.Plugin) {
      // The value of a plugin, read as the data it was built from. The message
      // of an error is text of its own.
      const bytes = chargePluginLeaf(ctx, holder.again, id, frame.times);
      frame.bytes = bytes;
      found = capPluginWork(found + capPluginWork(bytes * frame.ways));
    }
    refs.pluginInputs.add(id);
    let todo: Map<number, number> | undefined;
    for (const child of children) {
      const type = refs.types.get(child);
      if (type !== undefined && isLeaf(child, type)) {
        const bytes = chargePluginLeaf(ctx, again, child, frame.times);
        frame.bytes = capPluginWork(frame.bytes + bytes);
        found = capPluginWork(found + capPluginWork(bytes * frame.ways));
      } else if (todo) {
        todo.set(child, (todo.get(child) ?? 0) + 1);
      } else {
        todo = new Map([[child, 1]]);
      }
    }
    if (todo) {
      frame.todo = Array.from(todo);
    }
    frame.sized = frame.bytes > 0;
    walking.add(id);
    stack.push(frame);
    return frame;
  }

  // Counts the `count` references to `id` that `holder` holds.
  function visit(holder: PluginFrame, id: number, count: number): void {
    const readers = capPluginWork(holder.times * count);
    const ways = capPluginWork(holder.ways * count);
    if (isPassed(id)) {
      // A reader that is in the value does not read it again. Another reader
      // of the holder may not be in it.
      addPluginItem(holder, id, count);
      holder.sized ||= refs.pluginSized.has(id);
      return;
    }
    const type = refs.types.get(id);
    if (type === undefined) {
      // An id that is not declared can be declared as anything later.
      leads = true;
      holder.partial = true;
      holder.sized = true;
      addPluginItem(holder, id, count);
      return;
    }
    if (isLeaf(id, type)) {
      // Only what a kept list still names: the others are counted by `enter`.
      const bytes = chargePluginLeaf(ctx, holder.again, id, readers);
      holder.bytes = capPluginWork(holder.bytes + capPluginWork(bytes * count));
      found = capPluginWork(found + capPluginWork(bytes * ways));
      holder.sized ||= bytes > 0;
      return;
    }
    if (type === SerovalBinaryType.Plugin && !refs.values.has(id)) {
      // The value is not built yet: the plugin whose data this is, or one
      // named after it. It counts once it is built.
      refs.pluginLate.set(id, capPluginWork((refs.pluginLate.get(id) ?? 0) + readers));
      leads = true;
      holder.sized = true;
      addPluginItem(holder, id, count);
      return;
    }
    const below = refs.children.get(id);
    if (type === SerovalBinaryType.Promise || type === SerovalBinaryType.Stream) {
      addPluginItem(holder, id, count);
      const group = canDeliver(ctx, id) ? joinListeners(id, readers) : undefined;
      // What it delivered so far is read like the children of a container.
      // More can come, so nothing is kept for it.
      const history = refs.pluginHistory.get(id);
      if (history) {
        holder.sized ||= refs.pluginSized.has(id);
        if (group) {
          // While what it delivered leads nowhere else, each reader of the
          // group reads the same, so it is not gone through again for every
          // value that holds the promise or stream.
          const weight = group.weight ?? weighHistory(id, group, history);
          if (!weight.leads) {
            // Weighing can find the first bytes below it.
            holder.sized ||= refs.pluginSized.has(id) || weight.bytes > 0;
            chargeEntries(1);
            addRepeatedPluginBytes(ctx, capPluginWork(weight.bytes * readers));
            found = capPluginWork(found + capPluginWork(weight.bytes * ways));
            return;
          }
        }
        chargeEntries(history.size + 1);
        const frame = createPluginFrame(id, Array.from(history), holder, count, true, false);
        frame.sized = refs.pluginSized.has(id);
        walking.add(id);
        crossed++;
        stack.push(frame);
        return;
      }
      // No plugin got it before, so what it delivered was not counted.
      const delivered = refs.delivered.get(id);
      const resent = refs.resent.get(id);
      const values: number[] = [];
      chargeEntries(
        (below ? below.length : 0) +
          (delivered ? delivered.size : 0) +
          (resent ? resent.length : 0),
      );
      if (below) {
        for (const child of below) {
          values.push(child);
        }
      }
      if (delivered) {
        for (const value of delivered) {
          values.push(value);
        }
      }
      if (resent) {
        for (const value of resent) {
          values.push(value);
        }
      }
      const kept = new Map<number, number>();
      for (const value of values) {
        kept.set(value, (kept.get(value) ?? 0) + 1);
      }
      refs.pluginHistory.set(id, kept);
      enter(holder, id, count, values, values.length, false).history = kept;
      crossed++;
      return;
    }
    // A container that is declared but not closed still takes assignments.
    const open = refs.pendingResolvers.get(id)?.declared === false;
    const record = open ? undefined : refs.pluginRecords.get(id);
    if (!record) {
      if (open) {
        leads = true;
        holder.partial = true;
        holder.sized = true;
        addPluginItem(holder, id, count);
      }
      const children = below ?? NO_IDS;
      enter(holder, id, count, children, children.length, !open);
      return;
    }
    chargeEntries(1);
    if (record.bytes > 0) {
      // A light container costs about as much as the entry that names it
      // again, but only one reader pays for each such entry.
      const again =
        record.bytes < MIN_REPEATED_INPUT_SIZE && !holder.again ? readers - count : readers;
      if (again > 0) {
        addRepeatedPluginBytes(ctx, capPluginWork(record.bytes * again));
      }
      found = capPluginWork(found + capPluginWork(record.bytes * ways));
      holder.sized = true;
    }
    if (!record.items) {
      holder.bytes = capPluginWork(holder.bytes + capPluginWork(record.bytes * count));
      return;
    }
    addPluginItem(holder, id, count);
    if (!refs.pluginSized.has(id)) {
      // Nothing to read below it so far. The readers wait here.
      addReaders(id, readers);
      return;
    }
    holder.sized = true;
    chargeEntries(record.items.length);
    const frame = createPluginFrame(id, record.items, holder, count, true, false);
    frame.sized = true;
    walking.add(id);
    stack.push(frame);
  }

  visit(total, root, 1);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame.index < frame.todo.length) {
      const [child, count] = frame.todo[frame.index];
      frame.index++;
      visit(frame, child, count);
      continue;
    }
    stack.pop();
    walking.delete(frame.id);
    const holder = stack.length > 0 ? stack[stack.length - 1] : total;
    holder.partial ||= frame.partial;
    holder.sized ||= frame.sized;
    if (frame.build) {
      refs.pluginRecords.set(frame.id, {
        bytes: frame.bytes,
        items: frame.items ? Array.from(frame.items) : undefined,
      });
      if (!frame.items) {
        // It never changes, so its bytes are part of what the holder keeps.
        holder.bytes = capPluginWork(holder.bytes + capPluginWork(frame.bytes * frame.count));
        continue;
      }
      addPluginItem(holder, frame.id, frame.count);
    }
    if (frame.items) {
      chargeEntries(frame.items.size);
      for (const item of frame.items.keys()) {
        addPluginParent(refs, item, frame.id);
      }
    }
    if (refs.pluginHistory.has(frame.id)) {
      crossed--;
    }
    if (frame.history) {
      // What holds nothing to count is not gone through by the next reader.
      for (const value of frame.history.keys()) {
        if (isPluginNothing(ctx, value)) {
          frame.history.delete(value);
        }
      }
    }
    if (frame.sized) {
      markPluginSized(refs, frame.id);
    }
  }
  return { partial: total.partial, sized: total.sized, found, leads };
}

/**
 * Sends on the readers that waited at a container with nothing to read below
 * it, now that there is something. They go through it as they would have
 * when they came to it, and read what was delivered since.
 */
function releasePluginReaders(ctx: DeserializerContext): void {
  const refs = ctx.refs;
  for (let id = refs.pluginReleases.pop(); id !== undefined; id = refs.pluginReleases.pop()) {
    const readers = refs.pluginReaders.get(id);
    if (readers) {
      refs.pluginReaders.delete(id);
      readPluginInputs(ctx, id, readers.count, readers.passed, true);
    }
  }
}

// Counts the value of a plugin for the plugin data that named it before it
// was built. The first time a plugin gets it is free.
function chargeLatePlugin(ctx: DeserializerContext, id: number): void {
  const refs = ctx.refs;
  const times = refs.pluginLate.get(id);
  if (times === undefined) {
    return;
  }
  refs.pluginLate.delete(id);
  if (!isPluginValueLeaf(refs, id)) {
    // The value can hold the plugin's data, which those readers then read.
    readPluginInputs(ctx, id, times, undefined, true);
    releasePluginReaders(ctx);
    return;
  }
  const size = getPluginInputSize(ctx, id);
  if (size > 0 && times > 1) {
    addRepeatedPluginBytes(ctx, capPluginWork(size * (times - 1)));
  }
}

/*
 * A second count, kept as it was before containers named again were counted.
 * It takes each plugin's data as the set of values it reaches, cycles
 * included, and counts a value again when another plugin gets it or when its
 * data names a long string or buffer again. The count above leaves out what
 * a value reaches only through a reference back to a container that holds
 * it. This one does not, so between them nothing that either counts is
 * missed. Each has its own limits of the same size.
 */

function chargeReachWalk(refs: ReferenceMap, steps: number): void {
  refs.reachWalkSteps += steps;
  if (
    refs.limited ||
    refs.reachWalkSteps > refs.inputBytes * WALK_STEPS_PER_BYTE + FREE_WALK_STEPS
  ) {
    refs.limited = true;
    throw new SerovalBinaryWorkLimitError();
  }
}

function addReachedPluginBytes(ctx: DeserializerContext, bytes: number): void {
  const refs = ctx.refs;
  refs.reachedPluginBytes = capPluginWork(refs.reachedPluginBytes + bytes);
  if (
    refs.limited ||
    refs.reachedPluginBytes >
      refs.inputBytes * REPEATED_PLUGIN_BYTES_PER_BYTE + ctx.maxRepeatedPluginBytes
  ) {
    refs.limited = true;
    throw new SerovalBinaryWorkLimitError();
  }
}

// Counts another reference to a value that `reach` already holds. Short ones
// cost about as much as the entry itself.
function chargeReachRepeat(ctx: DeserializerContext, reach: PluginReach, id: number): void {
  let input: number | undefined = id;
  switch (ctx.refs.types.get(id)) {
    case SerovalBinaryType.Boxed:
    case SerovalBinaryType.Error:
    case SerovalBinaryType.AggregateError:
    case SerovalBinaryType.RegExp:
      // The first child is the text or number that the value is made of.
      input = ctx.refs.children.get(id)?.[0];
      break;
    default:
      break;
  }
  const size = input === undefined ? 0 : getPluginInputSize(ctx, input);
  if (size >= MIN_REPEATED_INPUT_SIZE) {
    reach.bytes += size;
    if (reach.payload) {
      addReachedPluginBytes(ctx, size);
    }
  }
}

// Counts the ids in `queue`, and everything a plugin can read from them, that
// `reach` does not hold yet.
function extendPluginReach(ctx: DeserializerContext, reach: PluginReach, queue: number[]): void {
  const refs = ctx.refs;
  const { seen, payload } = reach;
  for (const id of queue) {
    seen.add(id);
  }
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    if (payload && refs.reachInputs.has(current)) {
      // An earlier plugin got the value. It is charged by its weight and not
      // walked again, so many plugin values may share one large value.
      const weight = getPluginReach(ctx, current);
      weight.repeats++;
      addReachedPluginBytes(ctx, weight.bytes);
      continue;
    }
    const size = getPluginInputSize(ctx, current);
    reach.bytes += size;
    const type = refs.types.get(current);
    if (payload) {
      refs.reachInputs.add(current);
      // A new view of a buffer that a plugin already got repeats its bytes.
      const buffer = getInputBuffer(ctx, current);
      if (buffer) {
        if (refs.reachBuffers.has(buffer)) {
          addReachedPluginBytes(ctx, size);
        }
        refs.reachBuffers.add(buffer);
      }
    }
    // A plugin gets the value a nested plugin built, not that plugin's data.
    // What such a value holds of its data is counted by `readPluginInputs`
    // alone: here a chain of plugin values would be walked once for each of
    // them.
    if (type === SerovalBinaryType.Plugin) {
      continue;
    }
    if (canDeliver(ctx, current)) {
      const waiters = refs.reachWaiters.get(current);
      if (waiters) {
        waiters.add(reach);
      } else {
        refs.reachWaiters.set(current, new Set([reach]));
      }
    }
    const children = refs.children.get(current);
    if (children) {
      chargeReachWalk(refs, children.length + 1);
      for (const child of children) {
        if (seen.has(child)) {
          chargeReachRepeat(ctx, reach, child);
        } else {
          seen.add(child);
          queue.push(child);
        }
      }
    }
    const delivered = refs.delivered.get(current);
    if (delivered) {
      chargeReachWalk(refs, delivered.size + 1);
      for (const value of delivered) {
        if (seen.has(value)) {
          chargeReachRepeat(ctx, reach, value);
        } else {
          seen.add(value);
          queue.push(value);
        }
      }
    }
  }
}

// The bytes of the strings and buffers that a value reaches. Only what its
// promises and streams deliver later is added, by `trackDelivery`.
function getPluginReach(ctx: DeserializerContext, id: number): PluginReach {
  const refs = ctx.refs;
  const cached = refs.reachWeights.get(id);
  if (cached) {
    return cached;
  }
  const weight: PluginReach = { bytes: 0, repeats: 0, seen: new Set(), payload: false };
  extendPluginReach(ctx, weight, [id]);
  // A value can name an id that is declared later, so its weight is not
  // known yet.
  for (const current of weight.seen) {
    if (!refs.types.has(current)) {
      return weight;
    }
  }
  refs.reachWeights.set(id, weight);
  return weight;
}

/**
 * Counts the strings and buffers in a plugin's payload that a plugin already
 * got. Their bytes may not outgrow the input, so a payload cannot make plugins
 * parse one long string thousands of times.
 */
function chargePluginInputs(ctx: DeserializerContext, options: number): void {
  const refs = ctx.refs;
  // Nothing is handed over once the references passed a limit.
  chargeWalk(refs, 0);
  if (readPluginInputs(ctx, options, 1, undefined, false).partial) {
    // The data can still change after the plugin got it, which no count
    // covers. Output of the serializer is complete before its Plugin node.
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.Plugin);
  }
  releasePluginReaders(ctx);
  extendPluginReach(ctx, { bytes: 0, repeats: 0, seen: new Set(), payload: true }, [options]);
}

/**
 * Counts a value that a promise settled with or a stream sent after a plugin
 * got that promise or stream. The plugin gets the value too, once for each
 * reader that came from a plugin's data to the promise or stream.
 */
function trackDelivery(
  ctx: DeserializerContext,
  source: number,
  value: number,
  final: boolean,
): void {
  const refs = ctx.refs;
  // Nothing is handed over once the references passed a limit.
  chargeWalk(refs, 0);
  // A stream can send one value many times. The released count takes it
  // once. This count takes it each time, as a reader of the stream does.
  let known = false;
  const delivered = refs.delivered.get(source);
  if (delivered) {
    known = delivered.has(value);
    delivered.add(value);
  } else {
    refs.delivered.set(source, new Set([value]));
  }
  if (known) {
    const again = refs.resent.get(source);
    if (again) {
      again.push(value);
    } else {
      refs.resent.set(source, [value]);
    }
  }
  const waiters = refs.reachWaiters.get(source);
  if (final) {
    refs.finished.add(source);
    refs.reachWaiters.delete(source);
  }
  if (waiters && !known) {
    chargeReachWalk(refs, waiters.size);
    for (const reach of waiters) {
      const before = reach.bytes;
      if (reach.seen.has(value)) {
        chargeReachRepeat(ctx, reach, value);
      } else {
        extendPluginReach(ctx, reach, [value]);
      }
      addReachedPluginBytes(ctx, (reach.bytes - before) * reach.repeats);
    }
  }
  // Until a plugin gets the source, nothing reads the value. The reader
  // that comes first goes through everything delivered up to then.
  const history = refs.pluginHistory.get(source);
  if (!history) {
    return;
  }
  // The value is part of what the source delivered before anything is
  // counted for it. A count below can come back to the source by a way that
  // does not pass it, and it has to find the value there.
  history.set(value, (history.get(value) ?? 0) + 1);
  // Each group of readers is in the source and in what all of the group
  // came through. With no reader yet, one count still learns what lies
  // below the value.
  const groups = refs.pluginListeners.get(source);
  let sized = false;
  if (!groups || groups.length === 0) {
    sized = readPluginInputs(ctx, value, 0, [source], true).sized;
  } else {
    for (const group of groups) {
      const inside = [source];
      for (const passed of group.passed) {
        inside.push(passed);
      }
      const read = readPluginInputs(ctx, value, group.count, inside, true);
      sized ||= read.sized;
      if (group.weight) {
        // The count was in the same values as the kept number is for.
        group.weight.bytes = capPluginWork(group.weight.bytes + read.found);
        group.weight.leads ||= read.leads;
      }
    }
  }
  if (isPluginNothing(ctx, value)) {
    // What holds nothing to count is not gone through by the next reader.
    history.delete(value);
  } else {
    addPluginParent(refs, value, source);
  }
  if (sized) {
    markPluginSized(refs, source);
  }
  releasePluginReaders(ctx);
}

function holdsRef(item: QueuedAssignment, id: number): boolean {
  return item.many ? item.refs.includes(id) : item.ref === id;
}

/**
 * Waits until a container that holds the value of the plugin `owner` has
 * applied every write it can before that value exists: those ahead of the
 * first write that needs it. The writes after it are applied once the plugin
 * is done, so the plugin's payload does not change while the plugin uses it.
 */
function waitBeforeOwner(
  ctx: DeserializerContext,
  entry: PendingState,
  owner: number,
): Promise<unknown> | undefined {
  if (!entry.failure && !entry.settled) {
    if (entry.current && holdsRef(entry.current, owner)) {
      return undefined;
    }
    if (entry.queue) {
      chargeWalk(ctx.refs, entry.queue.length);
      for (const item of entry.queue) {
        if (holdsRef(item, owner)) {
          item.reached ??= PROMISE_CONSTRUCTOR();
          return item.reached.p;
        }
      }
    }
  }
  // No write is left that needs the plugin's value, so the container settles
  // without it.
  return waitPending(entry);
}

// Waits like `awaitSubtree` for a payload that may hold the value of the
// plugin `owner`, which is still being built.
async function walkOwnPayload(ctx: DeserializerContext, id: number, owner: number): Promise<void> {
  const complete = ctx.refs.complete;
  const seen = new Set<number>([id]);
  const queue = [id];
  // A container stepped over by the owner guard may still be open, so the
  // walk proves nothing about it.
  let skipped = false;

  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    // Only containers have a pending resolver, so no node-type check is
    // needed to keep a Promise out of this wait.
    const entry = ctx.refs.pendingResolvers.get(current);
    if (entry) {
      const held = ctx.refs.children.get(current);
      let blocked = false;
      if (held) {
        chargeWalk(ctx.refs, held.length);
        blocked = held.indexOf(owner) !== -1;
      }
      skipped ||= blocked;
      const wait = blocked ? waitBeforeOwner(ctx, entry, owner) : waitPending(entry);
      if (wait) {
        await wait;
      }
    }
    // Re-read: more assignments may have been parsed while awaiting.
    const children = ctx.refs.children.get(current);
    if (children) {
      chargeWalk(ctx.refs, children.length + 1);
      for (let j = 0, len = children.length; j < len; j++) {
        const child = children[j];
        // A child that is not declared yet is not marked as seen: another
        // container can still get it once it is declared.
        if (!seen.has(child) && !complete.has(child) && ctx.refs.types.has(child)) {
          seen.add(child);
          queue.push(child);
        }
      }
    }
  }
  // Every container reached was settled, and a settled container takes no
  // more children, so each id walked heads a finished subtree.
  if (!skipped) {
    for (const walked of queue) {
      complete.add(walked);
    }
  }
}

// The value's identity is present the moment its node is parsed, and a ref is
// always declared before it is used, so the common read is synchronous.
function getRefSync(ctx: DeserializerContext, ref: number): unknown {
  const value = ctx.refs.values.get(ref);
  // `undefined` is also a valid value, so only then check that it is stored.
  if (value !== undefined || ctx.refs.values.has(ref)) {
    return value;
  }
  throw new SerovalMissingBinaryRefError(ref);
}

// Used only where a slot may hold a Plugin, whose identity resolves later.
// The value is boxed so a promise or thenable value is passed on as is and
// never adopted by `await`.
async function getRefAsync(ctx: DeserializerContext, ref: number): Promise<{ value: unknown }> {
  const pending = ctx.refs.deferred.get(ref);
  if (pending) {
    return { value: await pending };
  }
  return { value: getRefSync(ctx, ref) };
}

function invalidatePending(ctx: DeserializerContext, entry: PendingState) {
  if (entry.count === 0 && !entry.settled && !entry.failure) {
    entry.settled = true;
    ctx.refs.unsettled--;
    if (entry.flag) {
      applyObjectFlag(entry.flag.target, entry.flag.flag);
    }
    entry.resolver?.s(true);
    resumeSearch(ctx.refs, entry);
  }
}

// Returns a promise for a container that has not settled yet.
function waitPending(entry: PendingState): Promise<unknown> | undefined {
  if (entry.failure) {
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- The waits fail with the reason the payload failed with, as given.
    return Promise.reject(entry.failure.reason);
  }
  if (entry.settled) {
    return undefined;
  }
  entry.resolver ??= PROMISE_CONSTRUCTOR();
  return entry.resolver.p;
}

function popPendingState(ctx: DeserializerContext, id: number) {
  const entry = ctx.refs.pendingResolvers.get(id);
  if (entry) {
    entry.count -= 1;
    invalidatePending(ctx, entry);
  }
}

function trackInflight(ctx: DeserializerContext, id: number, delta: number) {
  const entry = ctx.refs.pendingResolvers.get(id);
  if (entry) {
    entry.inflight += delta;
  }
}

function createPending(ctx: DeserializerContext, id: number, length = -1) {
  ctx.refs.pendingResolvers.set(id, {
    count: 0,
    declared: false,
    inflight: 0,
    settled: false,
    search: undefined,
    resolver: undefined,
    received: 0,
    length,
    properties: 0,
    queue: undefined,
    current: undefined,
    assignedSlots: undefined,
    failure: undefined,
    flag: undefined,
  });
  ctx.refs.unsettled++;
  ctx.containers.push(id);
}

// Counts an assignment to a container, and rejects it if the container's
// `Pending` node was already read.
function openAssignment(
  ctx: DeserializerContext,
  type: SerovalBinaryType,
  id: number,
): PendingState {
  const entry = ctx.refs.pendingResolvers.get(id);
  if (!entry || entry.declared || entry.failure) {
    throw new SerovalMalformedBinaryTypeError(type);
  }
  entry.received++;
  return entry;
}

// Records an assignment to a container slot, and rejects a second assignment
// to the same one. The serializer emits each key and index once, so a repeat
// is malformed; it would also overwrite a value a plugin already validated.
function claimAssignmentSlot(type: SerovalBinaryType, entry: PendingState, slot: unknown): void {
  if (entry.assignedSlots) {
    if (entry.assignedSlots.has(slot)) {
      throw new SerovalMalformedBinaryTypeError(type);
    }
    entry.assignedSlots.add(slot);
  } else {
    entry.assignedSlots = new Set([slot]);
  }
}

function isSequenceIndex(value: number, size: number): boolean {
  return value >= -1 && value < size;
}

function deserializePending(ctx: DeserializerContext) {
  const id = deserializeRefOf(ctx, SerovalBinaryType.Pending, PENDING_TARGETS);
  const amount = deserializeUint(ctx);

  const entry = ctx.refs.pendingResolvers.get(id);
  if (!entry || entry.declared || entry.failure) {
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.Pending);
  }
  // The serializer sends every assignment of a container before its
  // `Pending` node, so the amount must match what was received. A smaller
  // amount would settle the container while assignments that wait on a
  // plugin are still running, and hand it over incomplete.
  if (amount !== entry.received) {
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.Pending);
  }
  const type = ctx.refs.types.get(id);
  if (type === SerovalBinaryType.Sequence) {
    // A sequence iterator stops only once its index passes the done index, so
    // both indices must point inside the values that were actually sent.
    const sequence = getRefSync(ctx, id) as Sequence;
    if (!isSequenceIndex(sequence.t, amount) || !isSequenceIndex(sequence.d, amount)) {
      throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.Sequence);
    }
  } else if (type === SerovalBinaryType.Array) {
    // The array was built empty and grew with its assignments. Each slot
    // that no assignment filled is a hole, which costs memory once the
    // array takes its declared length, so holes draw on a payload budget.
    // A reader that decodes many payloads gets a new budget for each, so
    // each hole must also be paid for with a byte of input. Memory then
    // grows with the input, as in JSON mode, which writes every slot.
    const holes = entry.length - (amount - entry.properties);
    if (holes > 0) {
      const used = ctx.maxArrayLength - ctx.arrayHoles;
      if (holes > ctx.arrayHoles || used + holes > ctx.inputBytes + FREE_ARRAY_HOLES) {
        throw new SerovalArrayLengthLimitError(ctx.maxArrayLength);
      }
      ctx.arrayHoles -= holes;
    }
    (getRefSync(ctx, id) as unknown[]).length = entry.length;
  }
  entry.declared = true;
  // One more than the assignments, which `releaseClosing` takes back.
  entry.count += amount + 1;
  ctx.closing = entry;
}

// Lets the container that was closed last settle, once the node after its
// `Pending` node is known.
function releaseClosing(ctx: DeserializerContext): void {
  const entry = ctx.closing;
  if (entry) {
    ctx.closing = undefined;
    entry.count -= 1;
    invalidatePending(ctx, entry);
  }
}

function deserializeConstant(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.Constant);
  const byte = deserializeByte(ctx) as SerovalConstant;
  upsert(ctx, id, deserializeKnownValue(SerovalBinaryType.Constant, CONSTANT_VAL, byte));
}

function deserializeNumber(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.Number);
  const value = deserializeNumberValue(ctx);
  upsert(ctx, id, value);
}

function deserializeString(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.String);
  // First, ensure that there's an encoded length
  const header = deserializeUint(ctx);
  const length = header & STRING_LENGTH_MASK;
  if (header === length) {
    upsert(ctx, id, decodeString(readBytes(ctx, length)));
    return;
  }
  // The flag says the bytes are UTF-16 code units, 2 bytes each.
  if (length % 2 !== 0) {
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.String);
  }
  const offset = ctx.offset;
  ctx.offset += length;
  upsert(ctx, id, decodeStringUTF16(ctx.view, offset, length / 2, ctx.littleEndian));
}

function deserializeBigint(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.BigInt);
  const length = deserializeUint(ctx);
  const size = length & BIGINT_LENGTH_MASK;
  const value = decodeBigintValue(readBytes(ctx, size));
  if (size > 0) {
    ctx.refs.bigintSizes.set(id, size);
  }
  upsert(ctx, id, (length & BIGINT_NEGATIVE_FLAG) === 0 ? value : -value);
}

function decodeBigintValue(bytes: Uint8Array): bigint {
  try {
    return decodeBigint(bytes);
  } catch {
    // The engine throws a `RangeError` for a value above its size limit.
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.BigInt);
  }
}

function deserializeWKSymbol(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.WKSymbol);
  const byte = deserializeByte(ctx) as Symbols;
  upsert(ctx, id, deserializeKnownValue(SerovalBinaryType.WKSymbol, SYMBOL_REF, byte));
}

function isValidKey(key: string): boolean {
  switch (key) {
    case 'constructor':
    case '__proto__':
    case 'prototype':
    case '__defineGetter__':
    case '__defineSetter__':
    case '__lookupGetter__':
    case '__lookupSetter__':
      // case 'then':
      return false;
    default:
      return true;
  }
}

function isValidSymbol(symbol: symbol): boolean {
  switch (symbol) {
    case SYM_ASYNC_ITERATOR:
    case SYM_IS_CONCAT_SPREADABLE:
    case SYM_TO_STRING_TAG:
    case SYM_ITERATOR:
      return true;
    default:
      return false;
  }
}

function assignProperty(
  object: Record<string | symbol, unknown>,
  key: string | symbol,
  value: unknown,
): void {
  // Checked on the decoded value when it is written, after any plugin it
  // waited on, so no node type and no later chunk can turn the object into a
  // thenable.
  if (isThenMethod(key, value)) {
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.ObjectAssign);
  }
  if (typeof key === 'string') {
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
  } else if (isValidSymbol(key)) {
    object[key] = value;
  }
}

// Applies one child assignment and releases its container's pending count.
// The value read is synchronous unless the value is a still-building Plugin,
// in which case the write is deferred until that plugin resolves. Either way
// the count is released - a failed assignment must not hang the container.
function runAssignment(
  ctx: DeserializerContext,
  container: number,
  valueRef: number,
  apply: (value: unknown) => void,
): void {
  const entry = ctx.refs.pendingResolvers.get(container);
  if (entry && (entry.queue || ctx.refs.deferred.has(valueRef))) {
    enqueueAssignment(ctx, container, entry, { many: false, ref: valueRef, apply });
    return;
  }
  try {
    apply(getRefSync(ctx, valueRef));
  } catch (err) {
    ctx.onError(err);
  } finally {
    popPendingState(ctx, container);
  }
}

function enqueueAssignment(
  ctx: DeserializerContext,
  container: number,
  entry: PendingState,
  item: QueuedAssignment,
): void {
  trackInflight(ctx, container, 1);
  if (entry.queue) {
    entry.queue.push(item);
  } else {
    entry.queue = [item];
    // The drain reports each write's error through `onError`.
    drainAssignments(ctx, container, entry, entry.queue).catch(ignoreRejection);
  }
}

function queueAssignment(
  ctx: DeserializerContext,
  container: number,
  valueRefs: number[],
  apply: (values: unknown[]) => void,
): void {
  const entry = ctx.refs.pendingResolvers.get(container);
  let deferred = false;
  for (const ref of valueRefs) {
    if (ctx.refs.deferred.has(ref)) {
      deferred = true;
    }
  }
  // A write that waits on a plugin also holds back every later write of the
  // container. Otherwise a Set, a Map or an object would take its entries out
  // of the order they were sent in.
  if (entry && (deferred || entry.queue)) {
    enqueueAssignment(ctx, container, entry, { many: true, refs: valueRefs, apply });
    return;
  }
  try {
    const values: unknown[] = [];
    for (const ref of valueRefs) {
      values.push(getRefSync(ctx, ref));
    }
    apply(values);
  } catch (err) {
    ctx.onError(err);
  } finally {
    popPendingState(ctx, container);
  }
}

// Applies queued writes one at a time, in the order they were read. Writes
// queued while it waits join the same list.
async function drainAssignments(
  ctx: DeserializerContext,
  container: number,
  entry: PendingState,
  queue: QueuedAssignment[],
): Promise<void> {
  for (let i = 0; i < queue.length; i++) {
    const item = queue[i];
    // Drop the applied write, so a long queue does not keep every closure.
    queue[i] = DRAINED;
    entry.current = item;
    item.reached?.s(undefined);
    try {
      if (item.many) {
        const values: unknown[] = [];
        for (const ref of item.refs) {
          values.push((await getRefAsync(ctx, ref)).value);
        }
        item.apply(values);
      } else {
        item.apply((await getRefAsync(ctx, item.ref)).value);
      }
    } catch (err) {
      ctx.onError(err);
    } finally {
      entry.current = undefined;
      trackInflight(ctx, container, -1);
      popPendingState(ctx, container);
    }
  }
  entry.queue = undefined;
}

function deserializeObjectAssign(ctx: DeserializerContext) {
  const object = deserializeRefOf(ctx, SerovalBinaryType.ObjectAssign, PROPERTY_TARGETS);
  // The serializer only ever emits a String or a well-known symbol as a key.
  // Validating it here keeps untrusted input from aiming a key slot at some
  // other node type, so the `as string` cast below can never be a lie.
  const key = deserializeRefOf(ctx, SerovalBinaryType.ObjectAssign, [
    SerovalBinaryType.String,
    SerovalBinaryType.WKSymbol,
  ]);
  const value = deserializeValueRef(ctx, SerovalBinaryType.ObjectAssign);

  // An Iterator or AsyncIterator node decodes to a function. The serializer
  // only sends one as the `Symbol.iterator` or `Symbol.asyncIterator` of its
  // object. Under any other key, such as `then`, the function would turn the
  // object into a thenable that never settles, or into a hostile `toJSON`.
  //
  // And the serializer sends nothing else under those two symbols. A loop
  // over the object calls what is there, so any other node is forged input
  // too: a Reference node would have the loop call a function that the
  // application registered for something else.
  const valueType = ctx.refs.types.get(value);
  const name = getRefSync(ctx, key);
  if (
    (valueType === SerovalBinaryType.Iterator) !== (name === SYM_ITERATOR) ||
    (valueType === SerovalBinaryType.AsyncIterator) !== (name === SYM_ASYNC_ITERATOR)
  ) {
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.ObjectAssign);
  }

  const entry = openAssignment(ctx, SerovalBinaryType.ObjectAssign, object);
  if (ctx.refs.types.get(object) === SerovalBinaryType.Array) {
    // An array only gets the keys that are not indices. An index would fill a
    // slot without the hole accounting, and `length` would resize the array.
    if (typeof name !== 'string' || name === 'length' || isArrayIndexKey(name)) {
      throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.ObjectAssign);
    }
    entry.properties++;
  }
  claimAssignmentSlot(SerovalBinaryType.ObjectAssign, entry, getRefSync(ctx, key));
  trackChild(ctx, object, key);
  trackChild(ctx, object, value);
  runAssignment(ctx, object, value, (resolved) => {
    assignProperty(
      getRefSync(ctx, object) as Record<string, unknown>,
      getRefSync(ctx, key) as string,
      resolved,
    );
  });
}

function deserializeArrayAssign(ctx: DeserializerContext) {
  const object = deserializeRef(ctx, SerovalBinaryType.ArrayAssign, SerovalBinaryType.Array);
  const index = deserializeUint(ctx);
  const value = deserializeValueRef(ctx, SerovalBinaryType.ArrayAssign);

  // An index past the declared length would grow the array past it, and
  // past `maxArrayLength`.
  const entry = openAssignment(ctx, SerovalBinaryType.ArrayAssign, object);
  if (index >= entry.length) {
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.ArrayAssign);
  }
  claimAssignmentSlot(SerovalBinaryType.ArrayAssign, entry, index);
  trackChild(ctx, object, value);
  runAssignment(ctx, object, value, (resolved) => {
    (getRefSync(ctx, object) as unknown[])[index] = resolved;
  });
}

function applyObjectFlag(target: object, flag: SerovalObjectFlags): void {
  switch (flag) {
    case SerovalObjectFlags.Frozen:
      Object.freeze(target);
      break;
    case SerovalObjectFlags.NonExtensible:
      Object.preventExtensions(target);
      break;
    case SerovalObjectFlags.Sealed:
      Object.seal(target);
      break;
    default:
      break;
  }
}

function deserializeObjectFlag(ctx: DeserializerContext) {
  const id = deserializeRefOf(ctx, SerovalBinaryType.ObjectFlag, FLAG_TARGETS);
  const flag = deserializeByte(ctx) as SerovalObjectFlags;
  const entry = ctx.closing;
  // The serializer sends the flag right after the container's `Pending` node.
  // Anywhere else, the application may already hold the value.
  if (flag > SerovalObjectFlags.Frozen || !entry || entry !== ctx.refs.pendingResolvers.get(id)) {
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.ObjectFlag);
  }
  // Most objects are extensible, so there is nothing to apply.
  if (flag !== SerovalObjectFlags.None) {
    entry.flag = { target: getRefSync(ctx, id) as object, flag };
  }
  releaseClosing(ctx);
}

function deserializeArray(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.Array);
  const length = deserializeUint(ctx);
  if (length > ctx.maxArrayLength) {
    throw new SerovalArrayLengthLimitError(ctx.maxArrayLength);
  }
  createPending(ctx, id, length);
  // `new Array(length)` reserves a slot per element up front, so a few
  // bytes could reserve megabytes. The array grows with its assignments and
  // takes its declared length at its `Pending` node.
  upsert(ctx, id, []);
}

function deserializeStream(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.Stream);
  const live = deserializeBit(ctx, SerovalBinaryType.Stream);
  // A live stream keeps its history only until the first listener, then
  // forwards values without storing them, like the JSON live receiver.
  upsert(ctx, id, new Stream<unknown>(live === 1 ? 1 : undefined));
  ctx.openStreams.add(id);
}

// A stream accepts no events after it ends.
function assertOpenStream(ctx: DeserializerContext, type: SerovalBinaryType, stream: number): void {
  if (!ctx.openStreams.has(stream)) {
    throw new SerovalMalformedBinaryTypeError(type);
  }
}

/**
 * Reads a value to hand over to the application, once every container in it
 * is complete. A complete value takes no more writes or flags, so no later node
 * can change it. The result is boxed so that a promise is not adopted.
 */
async function readCompleteValue(
  ctx: DeserializerContext,
  type: SerovalBinaryType,
  ref: number,
): Promise<{ value: unknown }> {
  // Read the value without adopting it.
  const result = await getRefAsync(ctx, ref);
  await awaitSubtree(ctx, ref);
  // The value must also be closed, so no later chunk can change it.
  const entry = ctx.refs.pendingResolvers.get(ref);
  if (entry && !entry.settled) {
    throw new SerovalMalformedBinaryTypeError(type);
  }
  return result;
}

// Sends one stream event. An event whose value is still being built waits for
// it, and every later event of the stream waits behind it, so the events keep
// their order and none arrives after the stream ended.
function queueStreamEvent(
  ctx: DeserializerContext,
  stream: number,
  value: number,
  final: boolean,
  send: (target: Stream<unknown>, value: unknown) => void,
): void {
  const queue = ctx.streamQueues.get(stream);
  if (queue) {
    queue.push({ value, final, send });
    return;
  }
  if (ctx.refs.deferred.has(value) || isSubtreeOpen(ctx.refs, value)) {
    const events = [{ value, final, send }];
    ctx.streamQueues.set(stream, events);
    // The drain reports each event's error through `onError`.
    drainStreamEvents(ctx, stream, events).catch(ignoreRejection);
    return;
  }
  // An event that names a missing value is not sent, so it is not counted
  // either. Counting it would hide a later event that sends the same id.
  let target: Stream<unknown>;
  let actual: unknown;
  try {
    target = getRefSync(ctx, stream) as Stream<unknown>;
    actual = getRefSync(ctx, value);
  } catch (error) {
    ctx.onError(error);
    return;
  }
  // An event over the limit stops the payload, which ends the stream with the
  // error. Skipping it could drop the last event and leave the stream open.
  trackDelivery(ctx, stream, value, final);
  try {
    send(target, actual);
  } catch (error) {
    ctx.onError(error);
  }
}

// Sends queued events one at a time. A plain list keeps each waiting event as
// small as its node, even when the first one never completes.
async function drainStreamEvents(
  ctx: DeserializerContext,
  stream: number,
  events: StreamEvent[],
): Promise<void> {
  for (let i = 0; i < events.length; i++) {
    const { value, final, send } = events[i];
    // Drop the sent event, so a long queue does not keep every one.
    events[i] = SENT;
    try {
      const { value: complete } = await readCompleteValue(ctx, SerovalBinaryType.StreamNext, value);
      // An aborted payload already threw into the stream.
      if (ctx.aborted) {
        break;
      }
      trackDelivery(ctx, stream, value, final);
      send(getRefSync(ctx, stream) as Stream<unknown>, complete);
    } catch (error) {
      // An aborted payload already reported why it failed.
      if (ctx.aborted) {
        break;
      }
      ctx.onError(error);
      // Like in `queueStreamEvent`, the limit stops the payload.
      if (error instanceof SerovalBinaryWorkLimitError) {
        abortDeserialize(ctx, error);
        break;
      }
    }
  }
  ctx.streamQueues.delete(stream);
}

function sendNext(target: Stream<unknown>, value: unknown): void {
  target.next(value);
}

function sendThrow(target: Stream<unknown>, value: unknown): void {
  target.throw(value);
}

function sendReturn(target: Stream<unknown>, value: unknown): void {
  target.return(value);
}

function deserializeStreamNext(ctx: DeserializerContext) {
  const stream = deserializeRef(ctx, SerovalBinaryType.StreamNext, SerovalBinaryType.Stream);
  const value = deserializeValueRef(ctx, SerovalBinaryType.StreamNext);
  assertOpenStream(ctx, SerovalBinaryType.StreamNext, stream);
  queueStreamEvent(ctx, stream, value, false, sendNext);
}

// Ends a stream. It stays in `endingStreams` until its last event is sent,
// so a payload that fails before then still ends it with the error.
function endStream(
  ctx: DeserializerContext,
  type: SerovalBinaryType,
  send: (target: Stream<unknown>, value: unknown) => void,
): void {
  const stream = deserializeRef(ctx, type, SerovalBinaryType.Stream);
  const value = deserializeValueRef(ctx, type);
  assertOpenStream(ctx, type, stream);
  ctx.openStreams.delete(stream);
  ctx.endingStreams.add(stream);
  queueStreamEvent(ctx, stream, value, true, (target, resolved) => {
    ctx.endingStreams.delete(stream);
    send(target, resolved);
  });
}

function deserializeStreamThrow(ctx: DeserializerContext) {
  endStream(ctx, SerovalBinaryType.StreamThrow, sendThrow);
}

function deserializeStreamReturn(ctx: DeserializerContext) {
  endStream(ctx, SerovalBinaryType.StreamReturn, sendReturn);
}

function deserializeSequence(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.Sequence);
  const throwAt = deserializeInt(ctx);
  const doneAt = deserializeInt(ctx);
  createPending(ctx, id);
  upsert(ctx, id, createSequence([], throwAt, doneAt));
}
function deserializeSequencePush(ctx: DeserializerContext) {
  const sequence = deserializeRef(ctx, SerovalBinaryType.SequencePush, SerovalBinaryType.Sequence);
  const value = deserializeValueRef(ctx, SerovalBinaryType.SequencePush);
  openAssignment(ctx, SerovalBinaryType.SequencePush, sequence);
  trackChild(ctx, sequence, value);
  runAssignment(ctx, sequence, value, (resolved) => {
    (getRefSync(ctx, sequence) as Sequence).v.push(resolved);
  });
}

function deserializeObject(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.Object);
  createPending(ctx, id);
  upsert(ctx, id, {});
}

function deserializeNullConstructor(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.NullConstructor);
  createPending(ctx, id);
  upsert(ctx, id, Object.create(null));
}

function deserializeDate(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.Date);
  const timestamp = deserializeNumberValue(ctx);
  upsert(ctx, id, new Date(timestamp));
}

function deserializeError(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.Error);
  const tag = deserializeByte(ctx) as ErrorConstructorTag;
  const message = deserializeRef(ctx, SerovalBinaryType.Error, SerovalBinaryType.String);
  const construct = deserializeKnownValue(SerovalBinaryType.Error, ERROR_CONSTRUCTOR, tag);
  createPending(ctx, id);
  trackChild(ctx, id, message);
  const text = getRefSync(ctx, message) as string;
  upsert(
    ctx,
    id,
    constructError(() => new construct(text)),
  );
}

function deserializeBoxed(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.Boxed);
  const value = deserializeValueRef(ctx, SerovalBinaryType.Boxed);
  trackChild(ctx, id, value);
  const resolved = getRefSync(ctx, value);
  // The serializer boxes only these primitives. Object() returns any other
  // object or function unchanged, which would skip the ObjectAssign checks.
  switch (typeof resolved) {
    case 'boolean':
    case 'number':
    case 'string':
    case 'bigint':
      upsert(ctx, id, Object(resolved));
      break;
    default:
      throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.Boxed);
  }
}

function deserializeArrayBuffer(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.ArrayBuffer);
  const length = deserializeUint(ctx);
  const bytes = readBytes(ctx, length);
  upsert(
    ctx,
    id,
    // We can't really use the buffer directly.
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  );
}

// The view constructors throw a `RangeError` for an offset or length outside
// the buffer, or a misaligned offset. Report that as malformed input.
function createView<T>(type: SerovalBinaryType, create: () => T): T {
  try {
    return create();
  } catch {
    throw new SerovalMalformedBinaryTypeError(type);
  }
}

function deserializeTypedArray(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.TypedArray);
  const tag = deserializeByte(ctx) as TypedArrayTag;
  const buffer = deserializeRef(ctx, SerovalBinaryType.TypedArray, SerovalBinaryType.ArrayBuffer);
  const offset = deserializeUint(ctx);
  const length = deserializeUint(ctx);
  if (length > MAX_TYPED_ARRAY_LENGTH) {
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.TypedArray);
  }
  const construct = deserializeKnownValue(
    SerovalBinaryType.TypedArray,
    TYPED_ARRAY_CONSTRUCTOR,
    tag,
  );
  upsert(
    ctx,
    id,
    createView(SerovalBinaryType.TypedArray, () => {
      return new construct(getRefSync(ctx, buffer) as ArrayBuffer, offset, length);
    }),
  );
}

function deserializeBigIntTypedArray(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.BigIntTypedArray);
  const tag = deserializeByte(ctx) as BigIntTypedArrayTag;
  const buffer = deserializeRef(
    ctx,
    SerovalBinaryType.BigIntTypedArray,
    SerovalBinaryType.ArrayBuffer,
  );
  const offset = deserializeUint(ctx);
  const length = deserializeUint(ctx);
  if (length > MAX_TYPED_ARRAY_LENGTH) {
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.BigIntTypedArray);
  }
  const construct = deserializeKnownValue(
    SerovalBinaryType.BigIntTypedArray,
    BIG_INT_TYPED_ARRAY_CONSTRUCTOR,
    tag,
  );
  upsert(
    ctx,
    id,
    createView(SerovalBinaryType.BigIntTypedArray, () => {
      return new construct(getRefSync(ctx, buffer) as ArrayBuffer, offset, length);
    }),
  );
}

function deserializeDataView(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.DataView);
  const buffer = deserializeRef(ctx, SerovalBinaryType.DataView, SerovalBinaryType.ArrayBuffer);
  const offset = deserializeUint(ctx);
  const length = deserializeUint(ctx);
  if (length > MAX_TYPED_ARRAY_LENGTH) {
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.DataView);
  }
  upsert(
    ctx,
    id,
    createView(SerovalBinaryType.DataView, () => {
      return new DataView(getRefSync(ctx, buffer) as ArrayBuffer, offset, length);
    }),
  );
}

function deserializeMap(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.Map);
  createPending(ctx, id);
  upsert(ctx, id, new Map());
}

// A Map entry is the one assignment with two potentially-deferred refs: a
// plugin can be a key as well as a value.
function deserializeMapSetEntry(
  ctx: DeserializerContext,
  id: number,
  key: number,
  value: number,
): void {
  queueAssignment(ctx, id, [key, value], (values) => {
    (getRefSync(ctx, id) as Map<unknown, unknown>).set(values[0], values[1]);
  });
}

function deserializeMapSet(ctx: DeserializerContext) {
  const object = deserializeRef(ctx, SerovalBinaryType.MapSet, SerovalBinaryType.Map);
  const key = deserializeValueRef(ctx, SerovalBinaryType.MapSet);
  const value = deserializeValueRef(ctx, SerovalBinaryType.MapSet);

  openAssignment(ctx, SerovalBinaryType.MapSet, object);
  trackChild(ctx, object, key);
  trackChild(ctx, object, value);
  deserializeMapSetEntry(ctx, object, key, value);
}

function deserializeSet(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.Set);
  createPending(ctx, id);
  upsert(ctx, id, new Set());
}

function deserializeSetAdd(ctx: DeserializerContext) {
  const object = deserializeRef(ctx, SerovalBinaryType.SetAdd, SerovalBinaryType.Set);
  const value = deserializeValueRef(ctx, SerovalBinaryType.SetAdd);

  openAssignment(ctx, SerovalBinaryType.SetAdd, object);
  trackChild(ctx, object, value);
  runAssignment(ctx, object, value, (resolved) => {
    (getRefSync(ctx, object) as Set<unknown>).add(resolved);
  });
}

function deserializePromise(ctx: DeserializerContext) {
  const promise = deserializeId(ctx, SerovalBinaryType.Promise);

  const instance = PROMISE_CONSTRUCTOR();
  // The payload can hold a rejected promise that the caller never reads, such
  // as a field it ignores, and `abort` rejects every pending promise. Mark each
  // promise as handled so it does not cause an unhandled rejection, which
  // stops the process by default. Code that awaits the promise still gets the
  // rejection.
  instance.p.catch(ignoreRejection);
  ctx.refs.promiseResolvers.set(promise, instance);
  ctx.openPromises.add(promise);
  // A Promise node's identity - the user-facing promise object - is known
  // immediately, so it is stored raw like any other value, not deferred.
  upsert(ctx, promise, instance.p);
}

// A promise accepts one settle node.
function settlePromiseNode(
  ctx: DeserializerContext,
  type: SerovalBinaryType,
  promise: number,
): void {
  if (!ctx.openPromises.has(promise)) {
    throw new SerovalMalformedBinaryTypeError(type);
  }
  ctx.openPromises.delete(promise);
  // Its value may still be building. Until it settles, a failed payload
  // rejects it like an open promise.
  ctx.settlingPromises.add(promise);
}

async function deserializePromiseFulfillInner(
  ctx: DeserializerContext,
  success: boolean,
  resolver: number,
  value: number,
) {
  const currentResolver = ctx.refs.promiseResolvers.get(resolver);
  if (currentResolver == null) {
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.PromiseSuccess);
  }
  // A promise never settles with another promise; the serializer only sends
  // the settled value. Rejecting it here also stops a promise that settles
  // with itself.
  if (ctx.refs.types.get(value) === SerovalBinaryType.Promise) {
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.PromiseSuccess);
  }
  // Same contract as the root: a settled Promise hands over a finished value.
  const { value: resolvingValue } = await readCompleteValue(
    ctx,
    SerovalBinaryType.PromiseSuccess,
    value,
  );
  // Reject thenables before any `then` method can run. The check runs after
  // the wait, with no await before the resolver call: a later chunk can
  // assign `then` to the value while the subtree builds.
  if (isThenable(resolvingValue)) {
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.PromiseSuccess);
  }
  trackDelivery(ctx, resolver, value, true);
  ctx.settlingPromises.delete(resolver);
  if (success) {
    currentResolver.s(resolvingValue);
  } else {
    currentResolver.f(resolvingValue);
  }
}

function deserializePromiseSuccess(ctx: DeserializerContext) {
  // Only Promise ids ever reach `promiseResolvers`, but validating the target
  // type up front turns a wrong reference into a clear error.
  const resolver = deserializeRef(ctx, SerovalBinaryType.PromiseSuccess, SerovalBinaryType.Promise);
  const value = deserializeValueRef(ctx, SerovalBinaryType.PromiseSuccess);
  settlePromiseNode(ctx, SerovalBinaryType.PromiseSuccess, resolver);

  deserializePromiseFulfillInner(ctx, true, resolver, value).catch((error) => {
    rejectPromiseNode(ctx, resolver, error);
  });
}

function deserializePromiseFailure(ctx: DeserializerContext) {
  const resolver = deserializeRef(ctx, SerovalBinaryType.PromiseFailure, SerovalBinaryType.Promise);
  const value = deserializeValueRef(ctx, SerovalBinaryType.PromiseFailure);
  settlePromiseNode(ctx, SerovalBinaryType.PromiseFailure, resolver);

  deserializePromiseFulfillInner(ctx, false, resolver, value).catch((error) => {
    rejectPromiseNode(ctx, resolver, error);
  });
}

// A settle node that cannot be applied still ends its promise, with the
// error, so the promise does not wait for a node that will never come.
function rejectPromiseNode(ctx: DeserializerContext, promise: number, error: unknown): void {
  ctx.settlingPromises.delete(promise);
  ctx.onError(error);
  ctx.refs.promiseResolvers.get(promise)?.f(error);
}

function deserializeRegExp(ctx: DeserializerContext) {
  if (!(ctx.features & Feature.RegExp)) {
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.RegExp);
  }
  const id = deserializeId(ctx, SerovalBinaryType.RegExp);
  const pattern = deserializeRef(ctx, SerovalBinaryType.RegExp, SerovalBinaryType.String);
  const flags = deserializeRef(ctx, SerovalBinaryType.RegExp, SerovalBinaryType.String);
  const actualPattern = getRefSync(ctx, pattern) as string;
  if (actualPattern.length > MAX_REGEXP_SOURCE_LENGTH) {
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.RegExp);
  }
  const actualFlags = getRefSync(ctx, flags) as string;
  // Property escapes only exist in unicode mode. An escaped backslash before
  // `p{` is counted too, which only makes the limit stricter.
  if (/[uv]/.test(actualFlags)) {
    const escapes = actualPattern.match(REGEXP_PROPERTY_ESCAPE);
    if (escapes) {
      const emoji = actualPattern.match(REGEXP_EMOJI_ESCAPE);
      const cost = escapes.length + (emoji ? emoji.length * (REGEXP_EMOJI_ESCAPE_COST - 1) : 0);
      ctx.regexpPropertyEscapes -= cost;
      ctx.refs.regexpEscapes += cost;
      if (ctx.regexpPropertyEscapes < 0 || ctx.refs.regexpEscapes > ctx.maxSessionRegExpEscapes) {
        throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.RegExp);
      }
    }
  }
  trackChild(ctx, id, pattern);
  upsert(ctx, id, new RegExp(actualPattern, actualFlags));
}

function deserializeAggregateError(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.AggregateError);
  const message = deserializeRef(ctx, SerovalBinaryType.AggregateError, SerovalBinaryType.String);
  createPending(ctx, id);
  trackChild(ctx, id, message);
  const text = getRefSync(ctx, message) as string;
  upsert(
    ctx,
    id,
    constructError(() => new AggregateError([], text)),
  );
}

// Checks the listed fields of a plugin payload before the plugin uses it. A
// payload that is not an object fails every listed field.
function checkPluginPayload(
  tag: string,
  validate: Partial<Record<string, Validator<unknown>>>,
  payload: unknown,
): void {
  const isObject = payload != null && typeof payload === 'object';
  for (const field of Object.keys(validate)) {
    const check = validate[field];
    if (check && !check(isObject ? Reflect.get(payload, field) : undefined)) {
      throw new SerovalPluginValidationError(tag, field);
    }
  }
}

async function runPluginDeserialize(
  plugin: NonNullable<DeserializerContext['plugins']>[number],
  options: unknown,
): Promise<unknown> {
  const result: unknown = plugin.binary.deserialize(options);
  // `await` would call the `then` of a thenable that is not a promise.
  if (isForeignThenable(result)) {
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.Plugin);
  }
  return await result;
}

// oxlint-disable-next-line typescript/promise-function-async -- An async function would keep its frame alive for as long as the wait lasts.
function deserializePluginInner(
  ctx: DeserializerContext,
  id: number,
  tag: number,
  options: number,
): Promise<unknown> {
  // A plugin builds a native value out of its payload and most of them copy
  // what they are given (`FormData.append`, `new CustomEvent`, ...), so the
  // payload has to be fully materialized first. Without this a nested async
  // value - a File's bytes, say - is still missing and gets copied as
  // `undefined` with no way to recover. The wait holds only a callback, not
  // an async frame, since a peer can keep it waiting for as long as it likes.
  const wait = awaitSubtree(ctx, options, id) ?? Promise.resolve();
  return wait.then(async () => buildPluginValue(ctx, id, tag, options));
}

async function buildPluginValue(
  ctx: DeserializerContext,
  id: number,
  tag: number,
  options: number,
): Promise<unknown> {
  const actualTag = getRefSync(ctx, tag) as string;
  // The payload can be the value of another plugin that is still being built.
  const actualOptions = ctx.refs.deferred.has(options)
    ? (await getRefAsync(ctx, options)).value
    : getRefSync(ctx, options);
  chargePluginInputs(ctx, options);

  if (ctx.plugins) {
    for (let i = 0, len = ctx.plugins.length; i < len; i++) {
      const current = ctx.plugins[i];
      if (current.tag === actualTag) {
        const validate = current.binary.validate;
        if (validate) {
          checkPluginPayload(actualTag, validate, actualOptions);
        }
        let value: unknown;
        try {
          value = await runPluginDeserialize(current, actualOptions);
        } catch (error) {
          // A plugin that hands a forged field to a Web constructor throws the
          // platform's own error. JSON mode wraps it in `deserializeTop`, so
          // binary mode reports the same error class.
          throw error instanceof SerovalError ? error : new SerovalDeserializationError(error);
        }
        // Publish the resolved identity so later synchronous reads (root,
        // `awaitSubtree`) see it, not just consumers awaiting `deferred`. The
        // settled promise also stays in `deferred` for a consumer parsed
        // after this point.
        ctx.refs.values.set(id, value);
        chargeLatePlugin(ctx, id);
        return value;
      }
    }
  }
  throw new SerovalMissingPluginError(actualTag);
}

/**
 * The serializer writes a plugin's payload, with the `Pending` node of every
 * container in it, before the Plugin node. Requiring that here means a
 * payload can only hold plugins declared before it, never a plugin that is
 * still waiting on it, so two plugins can never wait on each other forever.
 */
function assertClosedPayload(ctx: DeserializerContext, options: number): void {
  const closed = ctx.refs.closed;
  if (closed.has(options)) {
    return;
  }
  if (!ctx.refs.types.has(options)) {
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.Plugin);
  }
  const seen = new Set<number>([options]);
  const queue = [options];
  // An id that is not declared yet can still be declared as an open container,
  // so nothing that reaches one is known to stay closed.
  let undeclared = false;
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    if (!ctx.refs.types.has(current)) {
      undeclared = true;
      continue;
    }
    const entry = ctx.refs.pendingResolvers.get(current);
    if (entry && !entry.declared) {
      throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.Plugin);
    }
    const children = ctx.refs.children.get(current);
    if (children) {
      // A failed check is not remembered, so later payloads can repeat it.
      chargeWalk(ctx.refs, children.length + 1);
      for (const child of children) {
        if (!seen.has(child) && !closed.has(child)) {
          seen.add(child);
          queue.push(child);
        }
      }
    }
  }
  if (!undeclared) {
    for (const walked of queue) {
      closed.add(walked);
    }
  }
}

function deserializePlugin(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.Plugin);
  const tag = deserializeRef(ctx, SerovalBinaryType.Plugin, SerovalBinaryType.String);
  const options = deserializeValueRef(ctx, SerovalBinaryType.Plugin);

  // A plugin that is its own payload would wait for itself forever.
  if (options === id) {
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.Plugin);
  }
  assertClosedPayload(ctx, options);
  trackChild(ctx, id, options);
  // A Plugin is the one node whose identity is not known synchronously, so it
  // is registered as deferred; consumers of its value await this promise. It
  // is set before the inner runs so a container holding the plugin sees it as
  // deferred - including the plugin's own payload, which `awaitSubtree` steps
  // over via its `owner` guard.
  const task = deserializePluginInner(ctx, id, tag, options);
  ctx.refs.deferred.set(id, task);
  // Whoever consumes this value (an assignment, the root, a Promise) reports a
  // failure; this keeps an unconsumed rejection from going unhandled. The
  // work limit is reported even when nothing consumes the value, because it
  // stops the payload.
  task.catch((error) => {
    if (error instanceof SerovalBinaryWorkLimitError) {
      ctx.onError(error);
    }
  });
}

async function deserializeRootInner(ctx: DeserializerContext, ref: number) {
  // A Plugin root has no synchronous identity; wait for it to build.
  const pending = ctx.refs.deferred.get(ref);
  if (pending) {
    ctx.root.found = true;
    try {
      ctx.root.resolver.s(await readCompleteValue(ctx, SerovalBinaryType.Root, ref));
    } catch (err) {
      ctx.root.resolver.f(err);
    }
    return;
  }
  // A container root has to be fully joined before it is handed over. Its
  // pending resolver lives in `pendingResolvers`, so no Promise ever matches
  // here - the `awaitSubtree` below waits on the same resolver too, but this
  // marks the root found as early as its own join.
  const entry = ctx.refs.pendingResolvers.get(ref);
  if (entry) {
    ctx.root.found = true;
    await waitPending(entry);
  }
  if (ctx.refs.values.has(ref)) {
    ctx.root.found = true;
    // Hand the value over materialized: a nested container is only a shell
    // when its own ref resolves.
    await awaitSubtree(ctx, ref);
    ctx.root.resolver.s({ value: getRefSync(ctx, ref) });
  }
}

function deserializeRoot(ctx: DeserializerContext) {
  const ref = deserializeValueRef(ctx, SerovalBinaryType.Root);
  // The serializer writes one Root node, after the value it points to. A
  // second one would only repeat the wait on the whole value.
  if (ctx.root.read || !ctx.refs.types.has(ref)) {
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.Root);
  }
  ctx.root.read = true;
  deserializeRootInner(ctx, ref).catch(ctx.onError);
}

function deserializeIterator(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.Iterator);
  const sequence = deserializeRef(ctx, SerovalBinaryType.Iterator, SerovalBinaryType.Sequence);
  // The sequence's indices are checked when its `Pending` node is read, so
  // the iterator may only use a sequence that already has one.
  if (!ctx.refs.pendingResolvers.get(sequence)?.declared) {
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.Iterator);
  }
  trackChild(ctx, id, sequence);
  upsert(ctx, id, sequenceToIterator(getRefSync(ctx, sequence) as Sequence));
}

function deserializeAsyncIterator(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.AsyncIterator);
  const stream = deserializeRef(ctx, SerovalBinaryType.AsyncIterator, SerovalBinaryType.Stream);
  trackChild(ctx, id, stream);
  upsert(ctx, id, streamToAsyncIterable(getRefSync(ctx, stream) as Stream<unknown>));
}

function deserializeTemporalInner(
  ctx: DeserializerContext,
  type: SerovalTemporalType,
  isoRef: number,
) {
  // A runtime without the Temporal API cannot build the value.
  if (!(ctx.features & Feature.Temporal) || typeof Temporal === 'undefined') {
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.Temporal);
  }
  const iso = getRefSync(ctx, isoRef) as string;
  let value: unknown;

  switch (type) {
    case SerovalTemporalType.Instant:
      value = Temporal.Instant.from(iso);
      break;
    case SerovalTemporalType.Duration:
      value = Temporal.Duration.from(iso);
      break;
    case SerovalTemporalType.PlainDate:
      value = Temporal.PlainDate.from(iso);
      break;
    case SerovalTemporalType.PlainDateTime:
      value = Temporal.PlainDateTime.from(iso);
      break;
    case SerovalTemporalType.PlainMonthDay:
      value = Temporal.PlainMonthDay.from(iso);
      break;
    case SerovalTemporalType.PlainTime:
      value = Temporal.PlainTime.from(iso);
      break;
    case SerovalTemporalType.PlainYearMonth:
      value = Temporal.PlainYearMonth.from(iso);
      break;
    case SerovalTemporalType.ZonedDateTime:
      value = Temporal.ZonedDateTime.from(iso);
      break;
    default:
      throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.Temporal);
  }

  return value;
}

function deserializeTemporal(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.Temporal);
  const type = deserializeByte(ctx) as SerovalTemporalType;
  const isoRef = deserializeRef(ctx, SerovalBinaryType.Temporal, SerovalBinaryType.String);

  upsert(ctx, id, deserializeTemporalInner(ctx, type, isoRef));
}

function deserializeReference(ctx: DeserializerContext) {
  const id = deserializeId(ctx, SerovalBinaryType.Reference);
  const key = deserializeRef(ctx, SerovalBinaryType.Reference, SerovalBinaryType.String);
  // Throws if no value was registered under the key on this side.
  const value = getReference(getRefSync(ctx, key) as string);
  if (isForeignThenable(value)) {
    throw new SerovalMalformedBinaryTypeError(SerovalBinaryType.Reference);
  }
  upsert(ctx, id, value);
}

function deserializeChunk(ctx: DeserializerContext) {
  // Read first byte
  const firstByte = deserializeByte(ctx) as SerovalBinaryType;
  if (firstByte !== SerovalBinaryType.ObjectFlag) {
    releaseClosing(ctx);
  }

  switch (firstByte) {
    case SerovalBinaryType.Preamble:
      deserializePreamble(ctx);
      break;
    case SerovalBinaryType.Constant:
      deserializeConstant(ctx);
      break;
    case SerovalBinaryType.Number:
      deserializeNumber(ctx);
      break;
    case SerovalBinaryType.String:
      deserializeString(ctx);
      break;
    case SerovalBinaryType.BigInt:
      deserializeBigint(ctx);
      break;
    case SerovalBinaryType.WKSymbol:
      deserializeWKSymbol(ctx);
      break;
    case SerovalBinaryType.ObjectAssign:
      deserializeObjectAssign(ctx);
      break;
    case SerovalBinaryType.ArrayAssign:
      deserializeArrayAssign(ctx);
      break;
    case SerovalBinaryType.ObjectFlag:
      deserializeObjectFlag(ctx);
      break;
    case SerovalBinaryType.Array:
      deserializeArray(ctx);
      break;
    case SerovalBinaryType.Stream:
      deserializeStream(ctx);
      break;
    case SerovalBinaryType.StreamNext:
      deserializeStreamNext(ctx);
      break;
    case SerovalBinaryType.StreamThrow:
      deserializeStreamThrow(ctx);
      break;
    case SerovalBinaryType.StreamReturn:
      deserializeStreamReturn(ctx);
      break;
    case SerovalBinaryType.Sequence:
      deserializeSequence(ctx);
      break;
    case SerovalBinaryType.SequencePush:
      deserializeSequencePush(ctx);
      break;
    case SerovalBinaryType.Object:
      deserializeObject(ctx);
      break;
    case SerovalBinaryType.NullConstructor:
      deserializeNullConstructor(ctx);
      break;
    case SerovalBinaryType.Date:
      deserializeDate(ctx);
      break;
    case SerovalBinaryType.Error:
      deserializeError(ctx);
      break;
    case SerovalBinaryType.Boxed:
      deserializeBoxed(ctx);
      break;
    case SerovalBinaryType.ArrayBuffer:
      deserializeArrayBuffer(ctx);
      break;
    case SerovalBinaryType.TypedArray:
      deserializeTypedArray(ctx);
      break;
    case SerovalBinaryType.BigIntTypedArray:
      deserializeBigIntTypedArray(ctx);
      break;
    case SerovalBinaryType.DataView:
      deserializeDataView(ctx);
      break;
    case SerovalBinaryType.Map:
      deserializeMap(ctx);
      break;
    case SerovalBinaryType.MapSet:
      deserializeMapSet(ctx);
      break;
    case SerovalBinaryType.Set:
      deserializeSet(ctx);
      break;
    case SerovalBinaryType.SetAdd:
      deserializeSetAdd(ctx);
      break;
    case SerovalBinaryType.Promise:
      deserializePromise(ctx);
      break;
    case SerovalBinaryType.PromiseSuccess:
      deserializePromiseSuccess(ctx);
      break;
    case SerovalBinaryType.PromiseFailure:
      deserializePromiseFailure(ctx);
      break;
    case SerovalBinaryType.RegExp:
      deserializeRegExp(ctx);
      break;
    case SerovalBinaryType.AggregateError:
      deserializeAggregateError(ctx);
      break;
    case SerovalBinaryType.Plugin:
      deserializePlugin(ctx);
      break;
    case SerovalBinaryType.Root:
      deserializeRoot(ctx);
      break;
    case SerovalBinaryType.Iterator:
      deserializeIterator(ctx);
      break;
    case SerovalBinaryType.AsyncIterator:
      deserializeAsyncIterator(ctx);
      break;
    case SerovalBinaryType.Pending:
      deserializePending(ctx);
      break;
    case SerovalBinaryType.Temporal:
      deserializeTemporal(ctx);
      break;
    case SerovalBinaryType.Reference:
      deserializeReference(ctx);
      break;
    default:
      throw new SerovalUnknownBinaryTypeError(firstByte);
  }
}

// Checks that everything this payload started was finished before it ended.
function assertComplete(ctx: DeserializerContext): void {
  if (!ctx.root.found) {
    throw new SerovalMalformedBinarySourceError();
  }
  for (let i = 0, len = ctx.containers.length; i < len; i++) {
    const entry = ctx.refs.pendingResolvers.get(ctx.containers[i]);
    // Every assignment still owed must be one that is already running.
    if (entry && !(entry.declared && entry.count === entry.inflight)) {
      throw new SerovalMalformedBinarySourceError();
    }
  }
  if (ctx.openPromises.size || ctx.openStreams.size) {
    throw new SerovalMalformedBinarySourceError();
  }
}

// Size of each node in bytes, including its type byte. A String, a BigInt or
// an ArrayBuffer also carries as many bytes as its length says.
const NODE_SIZE: Record<SerovalBinaryType, number> = {
  [SerovalBinaryType.Preamble]: 2,
  [SerovalBinaryType.Root]: 5,
  [SerovalBinaryType.Constant]: 6,
  [SerovalBinaryType.Number]: 13,
  [SerovalBinaryType.String]: 9,
  [SerovalBinaryType.BigInt]: 9,
  [SerovalBinaryType.WKSymbol]: 6,
  [SerovalBinaryType.ObjectAssign]: 13,
  [SerovalBinaryType.ArrayAssign]: 13,
  [SerovalBinaryType.ObjectFlag]: 6,
  [SerovalBinaryType.Array]: 9,
  [SerovalBinaryType.Stream]: 6,
  [SerovalBinaryType.StreamNext]: 9,
  [SerovalBinaryType.StreamThrow]: 9,
  [SerovalBinaryType.StreamReturn]: 9,
  [SerovalBinaryType.Sequence]: 13,
  [SerovalBinaryType.SequencePush]: 9,
  [SerovalBinaryType.Plugin]: 13,
  [SerovalBinaryType.Object]: 5,
  [SerovalBinaryType.NullConstructor]: 5,
  [SerovalBinaryType.Date]: 13,
  [SerovalBinaryType.Error]: 10,
  [SerovalBinaryType.Boxed]: 9,
  [SerovalBinaryType.ArrayBuffer]: 9,
  [SerovalBinaryType.TypedArray]: 18,
  [SerovalBinaryType.BigIntTypedArray]: 18,
  [SerovalBinaryType.DataView]: 17,
  [SerovalBinaryType.Map]: 5,
  [SerovalBinaryType.MapSet]: 13,
  [SerovalBinaryType.Set]: 5,
  [SerovalBinaryType.SetAdd]: 9,
  [SerovalBinaryType.Promise]: 5,
  [SerovalBinaryType.PromiseSuccess]: 9,
  [SerovalBinaryType.PromiseFailure]: 9,
  [SerovalBinaryType.RegExp]: 13,
  [SerovalBinaryType.AggregateError]: 9,
  [SerovalBinaryType.Iterator]: 9,
  [SerovalBinaryType.AsyncIterator]: 9,
  [SerovalBinaryType.Pending]: 9,
  [SerovalBinaryType.Temporal]: 10,
  [SerovalBinaryType.Reference]: 9,
};

/**
 * Returns how many bytes the next node needs, or how many are needed to find
 * that out: a String, a BigInt or an ArrayBuffer stores its length after its id.
 */
function getNodeSize(ctx: DeserializerContext): number {
  const type = ctx.buffer[ctx.offset] as SerovalBinaryType;
  if (!Object.hasOwn(NODE_SIZE, type)) {
    throw new SerovalUnknownBinaryTypeError(type);
  }
  const size = NODE_SIZE[type];
  if (
    (type === SerovalBinaryType.String ||
      type === SerovalBinaryType.BigInt ||
      type === SerovalBinaryType.ArrayBuffer) &&
    ensureBuffered(ctx, size)
  ) {
    let length = ctx.view.getUint32(ctx.offset + 5, ctx.littleEndian);
    // The top length bit of a String is its encoding flag, and of a BigInt
    // its sign.
    if (type === SerovalBinaryType.String) {
      length &= STRING_LENGTH_MASK;
    } else if (type === SerovalBinaryType.BigInt) {
      length &= BIGINT_LENGTH_MASK;
    }
    // Checked before the bytes are read, so an oversized length is rejected
    // without waiting for or buffering its contents.
    if (type === SerovalBinaryType.ArrayBuffer && length > ctx.maxArrayBufferLength) {
      throw new SerovalArrayBufferLimitError(ctx.maxArrayBufferLength);
    }
    return size + length;
  }
  return size;
}

/**
 * Decodes every node that is buffered. Returns true once the payload is
 * finished, or false when it needs more bytes. Throws when the bytes are
 * malformed.
 */
export function pumpDeserialize(ctx: DeserializerContext): boolean {
  while (true) {
    // An aborted payload is already settled, so the rest is not read.
    if (ctx.aborted) {
      return true;
    }
    if (ensureBuffered(ctx, 1)) {
      const size = getNodeSize(ctx);
      if (ensureBuffered(ctx, size)) {
        deserializeChunk(ctx);
      } else if (ctx.done) {
        throw new SerovalMalformedBinarySourceError();
      } else {
        return false;
      }
    } else if (ctx.done) {
      releaseClosing(ctx);
      assertComplete(ctx);
      return true;
    } else {
      return false;
    }
  }
}

/** Adds `chunk` to the bytes of the payload, or ends it when `undefined`. */
export function pushDeserializeChunk(
  ctx: DeserializerContext,
  chunk: Uint8Array | undefined,
): void {
  if (chunk) {
    if (chunk.length) {
      ctx.chunks.push(chunk);
      ctx.chunkSize += chunk.length;
      stageSmallChunks(ctx);
      ctx.inputBytes += chunk.length;
      ctx.refs.inputBytes += chunk.length;
    }
  } else {
    ctx.done = true;
  }
}

// Decodes every buffered node, and reads more chunks when the next node is
// not buffered yet.
async function drain(ctx: DeserializerContext) {
  while (!pumpDeserialize(ctx)) {
    await readChunk(ctx);
  }
}

/**
 * Ends a payload that failed. The root promise is rejected if it has not
 * resolved yet, unsettled promises are rejected, and open streams are thrown
 * into, all with `reason`. Without this they would wait forever for nodes
 * that will never arrive.
 */
export function abortDeserialize(ctx: DeserializerContext, reason: unknown): void {
  if (ctx.aborted) {
    return;
  }
  ctx.aborted = true;
  // The rest of the payload is not read, so its bytes can be freed.
  clearChunks(ctx);
  ctx.root.resolver.f(reason);
  for (const id of ctx.containers) {
    const entry = ctx.refs.pendingResolvers.get(id);
    if (entry && !entry.settled && !entry.failure) {
      entry.failure = { reason };
      entry.resolver?.f(reason);
      if (entry.search?.open === entry) {
        failSearch(entry.search, reason);
      }
      if (entry.queue) {
        for (const item of entry.queue) {
          item.reached?.f(reason);
        }
      }
    }
  }
  // The failure is already reported through `onError`. The promises are
  // marked as handled when they are created, so rejecting them here does not
  // report the failure again as unhandled.
  for (const promises of [ctx.openPromises, ctx.settlingPromises]) {
    for (const id of promises) {
      ctx.refs.promiseResolvers.get(id)?.f(reason);
    }
    promises.clear();
  }
  for (const streams of [ctx.openStreams, ctx.endingStreams]) {
    for (const id of streams) {
      try {
        (ctx.refs.values.get(id) as Stream<unknown>).throw(reason);
      } catch {
        // A listener error must not stop the other streams from ending.
      }
    }
    streams.clear();
  }
}

export function deserializeStart<T>(ctx: DeserializerContext): Promise<DeserializeResult<T>> {
  const signal = ctx.signal;
  const onAbort = (): void => {
    abortDeserialize(ctx, signal!.reason);
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }
  if (!ctx.aborted) {
    drain(ctx)
      .catch((error) => {
        ctx.onError(error);
        abortDeserialize(ctx, error);
      })
      .finally(() => {
        signal?.removeEventListener('abort', onAbort);
      });
  }
  return getDeserializeResult<T>(ctx);
}

/** Promises and streams of the payload that have not settled or ended yet. */
export function countPending(ctx: DeserializerContext): number {
  return (
    ctx.openPromises.size +
    ctx.openStreams.size +
    ctx.settlingPromises.size +
    ctx.endingStreams.size
  );
}

/** Resolves once the root value of the payload is decoded. */
export function getDeserializeResult<T>(ctx: DeserializerContext): Promise<DeserializeResult<T>> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The root resolver settles with `{ value }` for the decoded root.
  return (ctx.root.resolver.p as Promise<{ value: T }>).then(({ value }) => ({
    value,
    get pending(): number {
      return countPending(ctx);
    },
  }));
}
