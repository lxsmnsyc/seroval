import { SerovalStreamConsumedError } from './errors';
import { NIL } from './constants';
import { ASYNC_ITERATOR_CONSTRUCTOR, PROMISE_CONSTRUCTOR } from './constructors';
import { type LiveStream, isLiveStream } from './live-stream';
import { SYM_ASYNC_ITERATOR } from './symbols';

/** The callbacks a {@link Stream} consumer registers through {@link Stream.on}. */
export interface StreamListener<T> {
  /** Called for each value pushed onto the stream. */
  next(value: T): void;
  /** Called once when the stream ends with an error. */
  throw(value: unknown): void;
  /** Called once when the stream ends normally, with its final value. */
  return(value: T): void;
}

// One subscription. Unsubscribing clears `listener` instead of removing the entry,
// so an event being delivered keeps its place in the list.
interface Subscription<T> {
  listener: StreamListener<T> | undefined;
}

type PendingEvent<T> = [
  mode: 'next' | 'throw' | 'return',
  value: unknown,
  list: Subscription<T>[],
  size: number,
];

// Calls one listener and returns the error it threw, wrapped, if any.
function fireListener<T>(
  listener: StreamListener<T>,
  mode: 'next' | 'throw' | 'return',
  value: unknown,
): [unknown] | undefined {
  try {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the stream does not know its value type here.
    listener[mode](value as T);
  } catch (error) {
    return [error];
  }
  return undefined;
}

/**
 * An internal class rather than a tagged POJO: identity is checked with
 * `instanceof`, which untrusted input cannot forge. The class is exported
 * because bundlers cannot drop an unexported top-level class.
 *
 * The behavior is intentionally duplicated from `STREAM_CONSTRUCTOR`. That
 * constructor's source is embedded verbatim into the eval-based `deserialize`
 * output, which has no access to this class, so the two cannot be shared. A
 * stream read back through `deserialize` is therefore a plain POJO and, by
 * design, is not treated as a genuine Stream on re-serialization. Keep the two
 * implementations in sync.
 */
export class Stream<T> {
  private readonly buffer: unknown[] = [];
  private listeners: Subscription<T>[] = [];
  // Events sent while another one is being delivered.
  private readonly queue: PendingEvent<T>[] = [];
  private alive = true;
  private success = false;
  // Whether events are being delivered. While it is set, unsubscribing only
  // clears the entry and a new listener is appended, so an event never reaches
  // a listener added after it. The list is packed once delivery stops.
  private busy = false;
  // Unsubscribed entries still in `listeners`.
  private dead = 0;
  // 1 marks a live receiver: it drops its buffer after the first listener.
  // 2 marks one that has been consumed.
  private live: number | undefined;

  constructor(live?: number) {
    this.live = live;
  }

  // Drops the unsubscribed entries. Only while no event is being delivered.
  private pack(): void {
    let kept = 0;
    for (let x = 0; x < this.listeners.length; x++) {
      const entry = this.listeners[x];
      if (entry.listener) {
        this.listeners[kept++] = entry;
      }
    }
    this.listeners.length = kept;
    this.dead = 0;
  }

  // Records the event and delivers it. An event sent from inside a listener
  // waits until the current one has reached every listener, so all listeners
  // see the events in the order they were sent. Every listener is called even
  // when one throws. The outermost call rethrows the first error afterward.
  private emit(mode: 'next' | 'throw' | 'return', value: unknown): void {
    if (!(this.live! > 1)) {
      this.buffer.push(value);
    }
    let list = this.listeners;
    let size = list.length;
    if (mode !== 'next') {
      // Ending before any delivery means a listener that throws cannot keep the stream open.
      this.alive = false;
      this.success = mode === 'return';
      this.listeners = [];
      this.dead = 0;
    }
    if (this.busy) {
      this.queue.push([mode, value, list, size]);
      return;
    }
    this.busy = true;
    let failure: [unknown] | undefined;
    for (;;) {
      for (let x = 0; x < size; x++) {
        const listener = list[x].listener;
        if (listener) {
          const caught = fireListener(listener, mode, value);
          failure ??= caught;
        }
      }
      if (!this.queue.length) {
        break;
      }
      [mode, value, list, size] = this.queue.shift()!;
    }
    this.busy = false;
    if (this.dead) {
      this.pack();
    }
    if (failure) {
      throw failure[0];
    }
  }

  on(listener: StreamListener<T>): () => void {
    if (this.live! > 1) {
      throw new SerovalStreamConsumedError();
    }
    // Replay up to the live end of the buffer: the listener is not subscribed
    // yet, so events sent during the replay arrive only through it, in order.
    let failure: [unknown] | undefined;
    for (let x = 0; x < this.buffer.length; x++) {
      let mode: 'next' | 'throw' | 'return' = 'next';
      if (!this.alive && x === this.buffer.length - 1) {
        mode = this.success ? 'return' : 'throw';
      }
      const caught = fireListener(listener, mode, this.buffer[x]);
      failure ??= caught;
    }
    let entry: Subscription<T> | undefined;
    if (this.alive) {
      entry = { listener };
      this.listeners.push(entry);
    }
    if (this.live) {
      this.live = 2;
      this.buffer.length = 0;
    }
    if (failure) {
      throw failure[0];
    }
    return () => {
      if (this.alive && entry?.listener) {
        entry.listener = undefined;
        this.dead++;
        if (!this.busy) {
          this.pack();
        }
      }
    };
  }

  /**
   * Returns the events of a stream that has ended, without subscribing, so a
   * live receiver is not consumed. The last value is the `return` or `throw`
   * value. Returns `undefined` while the stream is open, or when a live
   * receiver was already consumed and has no events left.
   * @internal
   */
  endedEvents(): { values: unknown[]; success: boolean } | undefined {
    if (this.alive || this.live! > 1) {
      return NIL;
    }
    return { values: this.buffer.slice(), success: this.success };
  }

  next(value: T): void {
    if (this.alive) {
      this.emit('next', value);
    }
  }

  throw(value: unknown): void {
    if (this.alive) {
      this.emit('throw', value);
    }
  }

  return(value: T): void {
    if (this.alive) {
      this.emit('return', value);
    }
  }
}

export function isStream<T>(value: unknown): value is Stream<T> | LiveStream<T> {
  return value instanceof Stream || isLiveStream(value);
}

/** Creates an empty {@link Stream} that can be driven manually. */
export function createStream<T>(): Stream<T> {
  return new Stream<T>();
}

/**
 * Adapts an `AsyncIterable` into a {@link Stream}, pulling values from the
 * iterator and pushing them onto the stream until it is exhausted or throws.
 *
 * When `cleanups` is given, a function is added to it that stops pulling and
 * calls the iterator's `return` method. Call it when the stream is no longer
 * needed, for example when serialization is aborted.
 */
export function createStreamFromAsyncIterable<T>(
  iterable: AsyncIterable<T>,
  cleanups?: (() => void)[],
): Stream<T> {
  const stream = createStream<T>();

  const iterator = iterable[SYM_ASYNC_ITERATOR]();
  let cancelled = false;
  let done = false;

  cleanups?.push(() => {
    if (!(done || cancelled)) {
      cancelled = true;
      Promise.resolve()
        .then(() => iterator.return?.())
        .catch(() => {
          // no-op
        });
    }
  });

  // Pull in a loop rather than recursing, so a long iterable does not keep an
  // async call chain alive for every value.
  async function push(): Promise<void> {
    try {
      while (!cancelled) {
        const value = await iterator.next();
        if (cancelled) {
          return;
        }
        if (value.done) {
          done = true;
          stream.return(value.value as T);
          return;
        }
        stream.next(value.value);
      }
    } catch (error) {
      done = true;
      if (!cancelled) {
        stream.throw(error);
      }
    }
  }

  push().catch(() => {
    // no-op
  });

  return stream;
}

const createAsyncIterable = /* @__PURE__ */ ASYNC_ITERATOR_CONSTRUCTOR(
  SYM_ASYNC_ITERATOR,
  PROMISE_CONSTRUCTOR,
);

/**
 * Adapts a {@link Stream} into an async-iterable factory, so a stream can be
 * consumed with `for await`. Each call to the returned factory produces an
 * independent iterator over the stream's values.
 */
export function streamToAsyncIterable<T>(
  stream: Stream<T> | LiveStream<T>,
): () => AsyncIterableIterator<T> {
  return createAsyncIterable(stream) as unknown as () => AsyncIterableIterator<T>;
}
