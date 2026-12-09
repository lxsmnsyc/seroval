/**
 * Streaming parse mode. Everything here is reached through the function
 * fields of the stream parser state, which only `createStreamParserContext`
 * sets, so synchronous consumers (`serialize`, `toJSON`) never bundle it.
 */
import {
  createPluginNode,
  createStreamConstructorNode,
  createStreamEventNode,
} from '../base-primitives';
import { NIL, SerovalNodeType } from '../constants';
import { SerovalDepthLimitError, SerovalParserError, SerovalStreamOutputError } from '../errors';
import type { LiveStream, LiveStreamSink } from '../live-stream';
import { createSerovalNode } from '../node';
import type { Plugin } from '../plugin';
import { SpecialReference } from '../special-reference';
import type { Stream, StreamListener } from '../stream';
import { SYM_ASYNC_ITERATOR } from '../symbols';
import type { SerovalNode, SerovalPluginNode } from '../types';
import {
  createBaseParserContext,
  createIndexForValue,
  parseSpecialReference,
  rollbackRefs,
  unwrapPathError,
} from './parser';
import {
  type OutputRecord,
  ParserMode,
  type StreamParserContext,
  type StreamParserContextOptions,
  type StreamParserState,
  parseSOS,
} from './sync-parser';

export interface StreamParsePluginContext {
  parse<T>(current: T): SerovalNode;
  parseStreamSource(current: AsyncIterable<unknown>): SerovalNode;
  parseWithError<T>(current: T): SerovalNode | undefined;
  isAlive(): boolean;
  pushPendingState(): void;
  popPendingState(): void;
  onParse(node: SerovalNode): void;
  onError(error: unknown): void;
  addCleanup(callback: () => void): void;
}

function createStreamParsePluginContext(
  ctx: StreamParserContext,
  depth: number,
): StreamParsePluginContext {
  const state = ctx.state;
  function parse<T>(current: T): SerovalNode {
    state.parsing++;
    try {
      return parseSOS(ctx, depth, current);
    } finally {
      state.parsing--;
      if (!state.alive) {
        releaseParserValues(ctx);
      }
    }
  }
  return {
    parse,
    parseStreamSource(current) {
      state.parsing++;
      try {
        if (depth >= ctx.base.depthLimit) {
          throw new SerovalDepthLimitError(ctx.base.depthLimit);
        }
        const id = createIndexForValue(ctx.base, {});
        const node = createStreamConstructorNode(
          id,
          parseSpecialReference(ctx.base, SpecialReference.StreamConstructor),
          [],
          1,
        );
        iterateAsync(ctx, depth + 1, id, current, true);
        return node;
      } finally {
        state.parsing--;
        if (!state.alive) {
          releaseParserValues(ctx);
        }
      }
    },
    parseWithError(current) {
      try {
        return parse(current);
      } catch (error) {
        stopStreamParse(ctx, 1, error);
        return NIL;
      }
    },
    isAlive: () => state.alive,
    pushPendingState: () => {
      pushPendingState(ctx);
    },
    popPendingState: () => {
      popPendingState(ctx);
    },
    onParse(node) {
      if (state.alive) {
        state.queue.push({ node, initial: false, accept: NIL, refs: ctx.base.refs.size });
        // A plugin can parse outside every parse entry point. Replayed events
        // it held back follow the node that holds them.
        if (state.parsing === 0) {
          flushDeferred(ctx);
        }
        drainOutput(ctx);
      }
    },
    onError(error) {
      stopStreamParse(ctx, 1, error);
    },
    addCleanup(callback) {
      addCleanup(ctx, callback);
    },
  };
}

// The context only depends on the parser and the depth, so plugin values at
// the same depth share one instead of creating its functions each time.
function getStreamParsePluginContext(
  ctx: StreamParserContext,
  depth: number,
): StreamParsePluginContext {
  const contexts = ctx.state.pluginContexts;
  return (contexts[depth] ??= createStreamParsePluginContext(ctx, depth));
}

function addCleanup(ctx: StreamParserContext, callback: () => void): void {
  if (ctx.state.alive) {
    ctx.state.cleanups.push(callback);
  } else {
    callback();
  }
}

function parsePluginStream(
  ctx: StreamParserContext,
  depth: number,
  id: number,
  current: unknown,
  // oxlint-disable-next-line no-explicit-any -- Plugin is invariant, so any is needed to hold every plugin.
  currentPlugins: Plugin<any, any>[],
): SerovalPluginNode | undefined {
  for (let i = 0, len = currentPlugins.length; i < len; i++) {
    const plugin = currentPlugins[i];
    if (plugin.parse.stream && plugin.test(current)) {
      return createPluginNode(
        id,
        plugin.tag,
        // oxlint-disable-next-line no-unsafe-argument -- Plugin info is any because plugins are stored as Plugin<any, any>.
        plugin.parse.stream(current, getStreamParsePluginContext(ctx, depth), {
          id,
        }),
      );
    }
  }
  return NIL;
}

type StreamEventType =
  | SerovalNodeType.StreamNext
  | SerovalNodeType.StreamThrow
  | SerovalNodeType.StreamReturn;

interface SynchronousSubscription {
  active: boolean;
  failure: { value: unknown } | undefined;
}

/**
 * One listener shape serves both `Stream.on` (no accept) and
 * `LiveStream.pump` (accept tied to record acceptance). Handlers return the
 * parse error so the pump can stop the source.
 */
function streamListener(
  ctx: StreamParserContext,
  depth: number,
  id: number,
  subscription?: SynchronousSubscription,
): LiveStreamSink<unknown> & StreamListener<unknown> {
  function handleEvent(
    type: StreamEventType,
    terminal: boolean,
    value: unknown,
    accept?: () => void,
  ): unknown {
    let failure: unknown = NIL;
    if (ctx.state.alive) {
      failure = parseEvent(ctx, depth, value, createStreamEventNode.bind(null, type, id), accept);
    }
    // A replay stream has no completion callback, so its terminal event
    // ends the pending slot here; a live stream reports through `done`.
    if (terminal && !accept) {
      popPendingState(ctx);
    }
    return failure;
  }
  const handle =
    (type: StreamEventType, terminal: boolean) =>
    (value: unknown, accept?: () => void): unknown => {
      if (subscription?.active) {
        // A replay runs inside the parse of the value that holds the stream.
        // Parsing its events now would give them the ids of values the parent
        // shares with them, and the parent record is written first.
        ctx.state.deferred.push(() => {
          handleEvent(type, terminal, value, accept);
        });
        return NIL;
      }
      return handleEvent(type, terminal, value, accept);
    };
  return {
    next: handle(SerovalNodeType.StreamNext, false),
    throw: handle(SerovalNodeType.StreamThrow, true),
    return: handle(SerovalNodeType.StreamReturn, true),
    done() {
      popPendingState(ctx);
    },
    error(reason) {
      if (ctx.state.alive) {
        stopStreamParse(ctx, 1, reason);
      }
    },
  };
}

function subscribeStream(
  ctx: StreamParserContext,
  depth: number,
  id: number,
  current: Stream<unknown>,
): void {
  pushPendingState(ctx);
  const subscription: SynchronousSubscription = { active: true, failure: NIL };
  let cleanup: () => void;
  try {
    cleanup = current.on(streamListener(ctx, depth, id, subscription));
  } finally {
    subscription.active = false;
  }
  try {
    addCleanup(ctx, cleanup);
  } catch (error) {
    subscription.failure ??= { value: error };
  }
  const failure = subscription.failure;
  subscription.failure = NIL;
  if (failure) {
    throw failure.value;
  }
}

function consumeLiveStream(
  ctx: StreamParserContext,
  depth: number,
  id: number,
  current: LiveStream<unknown>,
): void {
  const cancel = current.pump(streamListener(ctx, depth, id));
  pushPendingState(ctx);
  addCleanup(ctx, () => {
    cancel(ctx.state.reason);
  });
}

function wrapPromiseResult(
  ctx: StreamParserContext,
  type: SerovalNodeType.PromiseSuccess | SerovalNodeType.PromiseFailure,
  id: number,
  node: SerovalNode,
): SerovalNode {
  return createSerovalNode(type, id, NIL, NIL, NIL, NIL, NIL, [
    parseSpecialReference(
      ctx.base,
      type === SerovalNodeType.PromiseSuccess
        ? SpecialReference.PromiseSuccess
        : SpecialReference.PromiseFailure,
    ),
    node,
  ]);
}

function handlePromise(
  this: StreamParserContext,
  type: SerovalNodeType.PromiseSuccess | SerovalNodeType.PromiseFailure,
  id: number,
  depth: number,
  data: unknown,
): void {
  if (this.state.alive) {
    parseEvent(this, depth, data, wrapPromiseResult.bind(null, this, type, id), NIL);
  }
  popPendingState(this);
}

function watchPromise(
  ctx: StreamParserContext,
  resolver: number,
  depth: number,
  current: Promise<unknown>,
): void {
  pushPendingState(ctx);
  // The value supplies `then`, so it may call back more than once. Only the
  // first call counts; a second one would pop the pending slot again.
  let settled = false;
  current.then(
    (data) => {
      if (!settled) {
        settled = true;
        handlePromise.call(ctx, SerovalNodeType.PromiseSuccess, resolver, depth, data);
      }
    },
    (data: unknown) => {
      if (!settled) {
        settled = true;
        handlePromise.call(ctx, SerovalNodeType.PromiseFailure, resolver, depth, data);
      }
    },
  );
}

function returnIterator(iterator: AsyncIterator<unknown>): void {
  Promise.resolve()
    .then(() => iterator.return?.())
    .catch(() => {
      // no-op
    });
}

/**
 * Drives an async iterator directly. The next value is pulled only after the
 * record for the previous one has been accepted, and cancellation returns
 * the iterator once.
 */
function iterateAsync(
  ctx: StreamParserContext,
  depth: number,
  id: number,
  current: AsyncIterable<unknown>,
  forwardReason?: boolean,
): void {
  const iterator = current[SYM_ASYNC_ITERATOR]();
  const listener = streamListener(ctx, depth, id);
  let active = true;
  function stop(): void {
    if (active) {
      active = false;
      if (forwardReason) {
        try {
          Promise.resolve(iterator.return?.(ctx.state.reason)).catch(() => {
            // no-op
          });
        } catch {
          // no-op
        }
      } else {
        returnIterator(iterator);
      }
    }
  }
  function pull(): void {
    if (active) {
      iterator.next().then(
        (result) => {
          if (active) {
            if (result.done) {
              active = false;
              listener.return(result.value, NIL as unknown as () => void);
            } else if (listener.next(result.value, pull) !== NIL) {
              // The value was never emitted, so stop the source.
              stop();
              (listener.done as () => void)();
            }
          }
        },
        (error) => {
          if (active) {
            active = false;
            listener.throw(error, NIL as unknown as () => void);
          }
        },
      );
    }
  }
  pushPendingState(ctx);
  addCleanup(ctx, stop);
  pull();
}

function createStreamParserState(options: StreamParserContextOptions): StreamParserState {
  return {
    alive: true,
    pending: 0,
    parsing: 0,
    queue: [],
    head: 0,
    writing: false,
    inFlight: NIL,
    deferred: [],
    reason: NIL,
    starting: false,
    onParse: options.onParse,
    onError: options.onError,
    onDone: options.onDone,
    cleanups: [],
    pluginContexts: [],
    stream: subscribeStream,
    live: consumeLiveStream,
    promise: watchPromise,
    iterable: iterateAsync,
    plugin: parsePluginStream,
  };
}

export function createStreamParserContext(
  options: StreamParserContextOptions,
): StreamParserContext {
  return {
    type: ParserMode.Stream,
    base: createBaseParserContext(options),
    state: createStreamParserState(options),
  };
}

function pushPendingState(ctx: StreamParserContext): void {
  if (ctx.state.alive) {
    ctx.state.pending++;
  }
}

function popPendingState(ctx: StreamParserContext): void {
  if (ctx.state.alive) {
    ctx.state.pending--;
    // A plugin that parsed an ended stream and never queued a node still
    // owes the events the stream replayed.
    if (ctx.state.parsing === 0) {
      flushDeferred(ctx);
    }
    checkStreamParse(ctx);
  }
}

/**
 * Parses the replayed events that were held back while their parent value was
 * parsed. The list is taken out first, so an event that holds another replay
 * stream collects its own held-back events, which its parse flushes in turn.
 */
function flushDeferred(ctx: StreamParserContext): void {
  const state = ctx.state;
  while (state.alive && state.deferred.length > 0) {
    const list = state.deferred;
    state.deferred = [];
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- Running an event can stop the parser.
    for (let i = 0, len = list.length; i < len && state.alive; i++) {
      list[i]();
    }
  }
}

/**
 * Parses a value that arrived after the root. Its record is queued before
 * parsing starts so that records discovered inside it follow it, and it is
 * dropped again if parsing fails. Returns the parse error after reporting
 * it, or `undefined`.
 */
function parseEvent(
  ctx: StreamParserContext,
  depth: number,
  value: unknown,
  wrap: (node: SerovalNode) => SerovalNode,
  accept: (() => void) | undefined,
): unknown {
  const state = ctx.state;
  // Events held back for a parent that is not queued yet come before this one.
  if (state.parsing === 0) {
    flushDeferred(ctx);
  }
  const record: OutputRecord = { node: NIL, initial: false, accept, refs: ctx.base.refs.size };
  let failure: { value: unknown } | undefined;
  state.queue.push(record);
  state.parsing++;
  try {
    record.node = wrap(parseSOS(ctx, depth, value));
  } catch (error) {
    failure = { value: error };
  } finally {
    state.parsing--;
    if (!state.alive) {
      releaseParserValues(ctx);
    }
  }
  if (failure) {
    // The parser stops, so the events other streams held back are dropped too.
    state.deferred = [];
    stopStreamParse(ctx, 1, failure.value);
  } else {
    flushDeferred(ctx);
    drainOutput(ctx);
  }
  return failure?.value;
}

function takeRecord(state: StreamParserState): OutputRecord {
  const record = state.queue[state.head]!;
  state.queue[state.head++] = NIL;
  // Reset once drained. A queue that never drains drops its taken slots
  // after they make up half of it.
  if (state.head === state.queue.length) {
    state.queue.length = 0;
    state.head = 0;
  } else if (state.head > 1024 && state.head * 2 > state.queue.length) {
    state.queue.splice(0, state.head);
    state.head = 0;
  }
  return record;
}

/**
 * Emits queued records one at a time. A callback that returns a promise
 * pauses emission until it settles; the source event behind the record is
 * accepted only after that.
 */
function drainOutput(ctx: StreamParserContext): void {
  const state = ctx.state;
  if (state.writing || state.parsing > 0) {
    return;
  }
  while (state.alive && state.head < state.queue.length) {
    const record = takeRecord(state);
    if (!record.node) {
      continue;
    }
    let pending: Promise<void> | undefined;
    state.writing = true;
    state.inFlight = record;
    state.parsing++;
    try {
      if (!state.onParse) {
        throw new SerovalStreamOutputError();
      }
      const result: unknown = state.onParse(record.node, record.initial);
      // Only objects and functions can be thenables; primitive prototypes
      // must not affect incidental callback returns.
      if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
        const then: unknown = Reflect.get(result, 'then');
        if (typeof then === 'function') {
          pending = new Promise<void>((resolve, reject) => {
            Reflect.apply(then, result, [resolve, reject]);
          });
        }
      }
    } catch (error) {
      releaseRecord(record);
      stopStreamParse(ctx, 1, error);
      return;
    } finally {
      state.parsing--;
      // oxlint-disable-next-line no-unnecessary-condition -- The output callback can stop the parser.
      if (!state.alive) {
        releaseParserValues(ctx);
      }
    }
    record.node = NIL;
    if (pending) {
      // Cancellation inside the callback must still observe its returned
      // thenable's rejection, without retaining the event or accepting it.
      // oxlint-disable-next-line no-unnecessary-condition -- The output callback can stop the parser.
      if (!state.alive) {
        releaseRecord(record);
      }
      pending.then(
        () => {
          state.writing = false;
          state.inFlight = NIL;
          if (state.alive) {
            const accept = record.accept;
            releaseRecord(record);
            accept?.();
            drainOutput(ctx);
          }
        },
        (error) => {
          state.writing = false;
          state.inFlight = NIL;
          releaseRecord(record);
          stopStreamParse(ctx, 1, error);
        },
      );
      return;
    }
    // oxlint-disable-next-line no-unnecessary-condition -- The output callback can stop the parser.
    if (!state.alive) {
      releaseRecord(record);
      return;
    }
    state.writing = false;
    state.inFlight = NIL;
    const accept = record.accept;
    releaseRecord(record);
    accept?.();
  }
  checkStreamParse(ctx);
}

function checkStreamParse(ctx: StreamParserContext): void {
  const state = ctx.state;
  if (
    state.alive &&
    state.parsing === 0 &&
    state.deferred.length === 0 &&
    state.pending <= 0 &&
    state.head === state.queue.length &&
    !state.writing
  ) {
    stopStreamParse(ctx, 0);
  }
}

export function startStreamParse(ctx: StreamParserContext, current: unknown): void {
  const state = ctx.state;
  let parsed: SerovalNode | undefined;
  let failure: { value: unknown } | undefined;
  const refs = ctx.base.refs;
  const size = refs.size;
  state.starting = true;
  try {
    state.parsing++;
    try {
      parsed = parseSOS(ctx, 0, current);
    } catch (error) {
      failure = { value: error };
    } finally {
      state.parsing--;
      if (!state.alive) {
        releaseParserValues(ctx);
      }
    }
    if (failure) {
      // Nothing was emitted, so no id from this parse may stay.
      rollbackRefs(refs, size);
      state.deferred = [];
      if (state.alive) {
        stopStreamParse(ctx, 1, failure.value);
      } else {
        throw unwrapPathError(failure.value);
      }
    } else if (parsed && state.alive) {
      // Events replayed during the parse are already queued. The root goes first.
      state.queue.unshift({ node: parsed, initial: true, accept: NIL, refs: size });
      flushDeferred(ctx);
      drainOutput(ctx);
    }
  } finally {
    state.starting = false;
  }
}

// Runs every cleanup once, even if one throws, then rethrows the first error.
function runCleanups(state: StreamParserState): void {
  const cleanups = state.cleanups;
  let failure: { value: unknown } | undefined;
  state.cleanups = [];
  for (const record of state.queue) {
    if (record) {
      releaseRecord(record);
    }
  }
  state.queue.length = 0;
  state.head = 0;
  if (state.inFlight) {
    releaseRecord(state.inFlight);
  }
  state.inFlight = NIL;
  for (let i = 0, len = cleanups.length; i < len; i++) {
    try {
      cleanups[i]();
    } catch (error) {
      failure ??= { value: error };
    }
  }
  if (failure) {
    throw failure.value;
  }
}

function releaseRecord(record: OutputRecord): void {
  record.node = NIL;
  record.accept = NIL;
}

function releaseParserValues(ctx: StreamParserContext): void {
  // Detach, never clear, a possibly caller-owned map. Also run after an
  // interrupted synchronous parse unwinds, in case it produced more nodes.
  ctx.base.refs = new Map();
  ctx.base.marked.clear();
  ctx.base.plugins = NIL;
  ctx.base.plainObjectPlugins = NIL;
  ctx.state.pluginContexts = [];
  // Late cleanup can still register while a parser/output/terminal callback
  // unwinds. Live producers already own any reason needed for future writes.
  if (ctx.state.parsing === 0) {
    ctx.state.reason = NIL;
  }
}

/**
 * Ends the parse once: `onDone` on success, `onError` on failure, and every
 * cleanup either way.
 */
function stopStreamParse(ctx: StreamParserContext, mode: 0 | 1 | 2, reason?: unknown): void {
  const state = ctx.state;
  if (state.alive) {
    state.alive = false;
    // Records that never reached the output callback leave ids behind in a
    // caller-owned refs map. Later calls would point at them.
    const unsent = state.queue[state.head];
    if (mode !== 0 && unsent) {
      rollbackRefs(ctx.base.refs, unsent.refs);
    }
    const onError = state.onError;
    const onDone = state.onDone;
    if (mode === 1 && onError) {
      // A wrapper made only to carry a path around an error of the user is
      // not for the user: `onError` gets what was thrown, as before. Without
      // `onError` the wrapper is what the caller gets, as in the other modes.
      reason = unwrapPathError(reason);
    }
    if (mode === 1 && !onError && !(reason instanceof SerovalParserError)) {
      reason = new SerovalParserError(reason);
    }
    state.reason = reason;
    state.onParse = NIL;
    state.onError = NIL;
    state.onDone = NIL;
    state.writing = false;
    state.parsing++;
    let failure: { value: unknown } | undefined;
    try {
      if (mode === 1) {
        if (onError) {
          onError(reason);
        } else if (state.starting) {
          throw reason;
        }
        // Without onError, a later failure has no caller to reach. Throwing it
        // from a promise or iterator callback would be an unhandled rejection.
      } else if (mode === 0) {
        onDone?.();
      }
    } catch (error) {
      failure = { value: error };
    }
    try {
      runCleanups(state);
    } catch (error) {
      failure ??= { value: error };
    } finally {
      state.parsing--;
      releaseParserValues(ctx);
      state.pending = 0;
    }
    if (failure) {
      throw failure.value;
    }
  }
}

export function destroyStreamParse(ctx: StreamParserContext, reason?: unknown): void {
  stopStreamParse(ctx, 2, reason);
}
