import type { Sequence } from './sequence';
import type { Stream } from './stream';

type SpecialPromise = Promise<unknown> & { s?: 1 | 2; v?: unknown };

export interface PromiseConstructorResolver {
  p: SpecialPromise;
  s: (value: unknown) => void;
  f: (value: unknown) => void;
}

export const PROMISE_CONSTRUCTOR = (): PromiseConstructorResolver => {
  const resolver = {
    p: 0,
    s: 0,
    f: 0,
  } as unknown as PromiseConstructorResolver;
  resolver.p = new Promise((resolve, reject) => {
    resolver.s = resolve;
    resolver.f = reject;
  });
  return resolver;
};

export const PROMISE_SUCCESS = (resolver: PromiseConstructorResolver, data: unknown): void => {
  resolver.s(data);
  resolver.p.s = 1;
  resolver.p.v = data;
};

export const PROMISE_FAILURE = (resolver: PromiseConstructorResolver, data: unknown): void => {
  // Mark the promise as handled so a rejection nobody reads does not stop the
  // process. Code that awaits the promise still gets the rejection.
  resolver.p.catch(() => {});
  resolver.f(data);
  resolver.p.s = 2;
  resolver.p.v = data;
};

export const SERIALIZED_PROMISE_CONSTRUCTOR = /* @__PURE__ */ PROMISE_CONSTRUCTOR.toString();
export const SERIALIZED_PROMISE_SUCCESS = /* @__PURE__ */ PROMISE_SUCCESS.toString();
export const SERIALIZED_PROMISE_FAILURE = /* @__PURE__ */ PROMISE_FAILURE.toString();

interface StreamListener<T> {
  next(value: T): void;
  throw(value: unknown): void;
  return(value: T): void;
}

interface IteratorResultValue {
  done: boolean;
  value: unknown;
}

interface IteratorInstance {
  [key: symbol]: () => IteratorInstance;
  next(): IteratorResultValue;
}

interface AsyncIteratorInstance {
  [key: symbol]: () => AsyncIteratorInstance;
  next(): Promise<unknown> | IteratorResultValue;
}

// Serialized via toString() — every nested function must be an object method
// in shorthand form. Shorthand methods take their name from the property key
// at runtime, so name-preserving transforms (esbuild keepNames) emit nothing
// for them; arrows, function expressions and local function declarations all
// get rewritten to call a bundle-scoped helper that does not exist in the
// receiving realm. https://github.com/lxsmnsyc/seroval/issues/87
// `live` = 1 keeps history only until the first listener subscribes, then
// forwards each value and refuses a second listener, so delivered values are
// not retained. Absent, every listener gets the full history.
export const STREAM_CONSTRUCTOR = (live?: number) => {
  const buffer: unknown[] = [];
  let listeners: (StreamListener<unknown> | undefined)[] = [];
  let alive = true;
  let success = false;
  let count = 0;
  // Depth of `next` dispatches in progress (see Stream).
  let dispatching = 0;
  const internal = {
    trim() {
      while (count > 0 && !listeners[count - 1]) {
        count--;
      }
      listeners.length = count;
    },
    send(
      list: (StreamListener<unknown> | undefined)[],
      size: number,
      value: unknown,
      mode: keyof StreamListener<unknown>,
      x?: number,
      failed?: boolean,
      error?: unknown,
      listener?: StreamListener<unknown>,
    ) {
      for (x = 0; x < size; x++) {
        if (mode === 'next' && !alive) {
          break;
        }
        listener = list[x];
        if (listener) {
          try {
            listener[mode](value);
          } catch (cause) {
            if (!failed) {
              failed = true;
              error = cause;
            }
          }
        }
      }
      if (failed) {
        throw error;
      }
    },
    flush(value: unknown) {
      if (!(live! > 1)) {
        buffer.push(value);
      }
      dispatching++;
      try {
        internal.send(listeners, count, value, 'next');
      } finally {
        if (!--dispatching) {
          internal.trim();
        }
      }
    },
    end(
      value: unknown,
      ok: boolean,
      list?: (StreamListener<unknown> | undefined)[],
      size?: number,
    ) {
      if (!(live! > 1)) {
        buffer.push(value);
      }
      list = listeners;
      size = count;
      alive = false;
      success = ok;
      listeners = [];
      count = 0;
      internal.send(list, size, value, ok ? 'return' : 'throw');
    },
    up(listener: StreamListener<unknown>, x?: number, z?: number, current?: unknown) {
      for (x = 0, z = buffer.length; x < z; x++) {
        current = buffer[x];
        if (!alive && x === z - 1) {
          listener[success ? 'return' : 'throw'](current);
        } else {
          listener.next(current);
        }
      }
    },
    on(listener: StreamListener<unknown>, temp = 0): () => void {
      if (live! > 1) {
        // This function is serialized as source text, so it must not reference module bindings.
        throw new Error('Stream consumed');
      }
      let subscribed = alive;
      if (alive) {
        if (dispatching) {
          temp = count;
        } else {
          for (temp = 0; temp < count; temp++) {
            if (!listeners[temp]) {
              break;
            }
          }
        }
        if (temp === count) {
          count++;
        }
        listeners[temp] = listener;
      }
      internal.up(listener);
      if (live) {
        live = 2;
        buffer.length = 0;
      }
      return () => {
        if (alive && subscribed) {
          subscribed = false;
          listeners[temp] = undefined;
          if (!dispatching) {
            internal.trim();
          }
        }
      };
    },
  };
  return {
    __SEROVAL_STREAM__: true,
    on(listener: StreamListener<unknown>) {
      return internal.on(listener);
    },
    next(value: unknown) {
      if (alive) {
        internal.flush(value);
      }
    },
    throw(value: unknown) {
      if (alive) {
        internal.end(value, false);
      }
    },
    return(value: unknown) {
      if (alive) {
        internal.end(value, true);
      }
    },
  };
};

export const SERIALIZED_STREAM_CONSTRUCTOR = /* @__PURE__ */ STREAM_CONSTRUCTOR.toString();

// Serialized via toString() — nested functions must be shorthand methods
// (see STREAM_CONSTRUCTOR).
export const ITERATOR_CONSTRUCTOR =
  (symbol: symbol) => (sequence: Sequence) => (): IteratorInstance => {
    let index = 0;
    const instance = {
      [symbol]() {
        return instance;
      },
      next() {
        if (index > sequence.d) {
          return {
            done: true,
            value: undefined,
          };
        }
        const currentIndex = index++;
        const data = sequence.v[currentIndex];
        if (currentIndex === sequence.t) {
          throw data;
        }
        return {
          done: currentIndex === sequence.d,
          value: data,
        };
      },
    };
    return instance;
  };

export const SERIALIZED_ITERATOR_CONSTRUCTOR = /* @__PURE__ */ ITERATOR_CONSTRUCTOR.toString();

// Serialized via toString() — nested functions must be shorthand methods
// (see STREAM_CONSTRUCTOR). `next` reports a stream error through a rejected
// promise, even when the stream ended before `next` was called.
export const ASYNC_ITERATOR_CONSTRUCTOR =
  (symbol: symbol, createPromise: typeof PROMISE_CONSTRUCTOR) =>
  (stream: Pick<Stream<unknown>, 'on'>) =>
  (): AsyncIteratorInstance => {
    let count = 0;
    let doneAt = -1;
    let isThrow = false;
    const buffer: unknown[] = [];
    const pending: PromiseConstructorResolver[] = [];
    const internal = {
      finalize(i = 0, len = pending.length) {
        for (; i < len; i++) {
          pending[i].s({
            done: true,
            value: undefined,
          });
        }
      },
    };
    stream.on({
      next(value) {
        const temp = pending.shift();
        if (temp) {
          temp.s({ done: false, value });
        }
        buffer.push(value);
      },
      throw(value) {
        const temp = pending.shift();
        if (temp) {
          temp.f(value);
        }
        internal.finalize();
        doneAt = buffer.length;
        isThrow = true;
        buffer.push(value);
      },
      return(value) {
        const temp = pending.shift();
        if (temp) {
          temp.s({ done: true, value });
        }
        internal.finalize();
        doneAt = buffer.length;
        buffer.push(value);
      },
    });

    const instance = {
      [symbol]() {
        return instance;
      },
      next() {
        if (doneAt === -1) {
          const index = count++;
          if (index >= buffer.length) {
            const temp = createPromise();
            pending.push(temp);
            return temp.p;
          }
          return {
            done: false,
            value: buffer[index],
          };
        }
        if (count > doneAt) {
          return {
            done: true,
            value: undefined,
          };
        }
        const index = count++;
        const value = buffer[index];
        if (index !== doneAt) {
          return {
            done: false,
            value,
          };
        }
        if (isThrow) {
          return Promise.reject(value);
        }
        return {
          done: true,
          value,
        };
      },
    };

    return instance;
  };

export const SERIALIZED_ASYNC_ITERATOR_CONSTRUCTOR =
  /* @__PURE__ */ ASYNC_ITERATOR_CONSTRUCTOR.toString();

export const ARRAY_BUFFER_CONSTRUCTOR = (b64: string): ArrayBuffer => {
  const decoded = atob(b64);
  const length = decoded.length;
  const arr = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    arr[i] = decoded.charCodeAt(i);
  }
  return arr.buffer;
};

export const SERIALIZED_ARRAY_BUFFER_CONSTRUCTOR =
  /* @__PURE__ */ ARRAY_BUFFER_CONSTRUCTOR.toString();
