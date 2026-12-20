import type { Sequence } from './sequence';
import type { Stream } from './stream';

// Function source, read at load so the output follows how the consumer's build
// compiled these functions. Some ahead-of-time compilers drop function source,
// for example Bun with `--no-compile-function-source`, and `toString()` then
// returns a body of `{ [native code] }`. The build passes each function's
// source as `fallback` (see `packages/seroval/build/function-sources.ts`) for that case. Every
// call must name one exported function, so the build can find it.
// https://github.com/lxsmnsyc/seroval/issues/416
const STRIPPED_SOURCE = /\{\s*\[native code\]\s*\}\s*$/;

function getFunctionSource(fn: (...args: never[]) => unknown, fallback?: string): string {
  const source = fn.toString();
  return fallback !== undefined && STRIPPED_SOURCE.test(source) ? fallback : source;
}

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

export const SERIALIZED_PROMISE_CONSTRUCTOR =
  /* @__PURE__ */ getFunctionSource(PROMISE_CONSTRUCTOR);
export const SERIALIZED_PROMISE_SUCCESS = /* @__PURE__ */ getFunctionSource(PROMISE_SUCCESS);
export const SERIALIZED_PROMISE_FAILURE = /* @__PURE__ */ getFunctionSource(PROMISE_FAILURE);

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
// Local names are short on purpose: the source is sent in every output that holds a stream.
export const STREAM_CONSTRUCTOR = (live?: number) => {
  const buf: unknown[] = [];
  const q: [
    keyof StreamListener<unknown>,
    unknown,
    { l: StreamListener<unknown> | undefined }[],
    number,
  ][] = [];
  let ls: { l: StreamListener<unknown> | undefined }[] = [];
  let alive = true;
  let ok = false;
  let busy = false;
  // Unsubscribed entries still in `ls`.
  let dead = 0;
  const internal = {
    fire(fn: StreamListener<unknown>, mode: keyof StreamListener<unknown>, value: unknown) {
      try {
        fn[mode](value);
      } catch (error) {
        return [error];
      }
      return undefined;
    },
    // Drops the unsubscribed entries. Only while no event is being delivered.
    pack(x?: number, y = 0) {
      for (x = 0; x < ls.length; x++) {
        if (ls[x].l) {
          ls[y++] = ls[x];
        }
      }
      ls.length = y;
      dead = 0;
    },
    // See `Stream.emit`.
    emit(
      mode: keyof StreamListener<unknown>,
      value: unknown,
      y?: number,
      list?: { l: StreamListener<unknown> | undefined }[],
      size?: number,
      err?: unknown[],
      c?: unknown[],
    ) {
      if (!(live! > 1)) {
        buf.push(value);
      }
      list = ls;
      size = ls.length;
      if (mode !== 'next') {
        alive = false;
        ok = mode === 'return';
        ls = [];
        dead = 0;
      }
      if (busy) {
        q.push([mode, value, list, size]);
        return;
      }
      busy = true;
      for (;;) {
        for (y = 0; y < size; y++) {
          if (list[y].l) {
            c = internal.fire(list[y].l!, mode, value);
            // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `??=` is not allowed in serialized output.
            if (!err) {
              err = c;
            }
          }
        }
        if (!q.length) {
          break;
        }
        [mode, value, list, size] = q.shift()!;
      }
      busy = false;
      if (dead) {
        internal.pack();
      }
      if (err) {
        throw err[0];
      }
    },
    on(
      fn: StreamListener<unknown>,
      x = 0,
      err?: unknown[],
      c?: unknown[],
      m?: keyof StreamListener<unknown>,
      e?: { l: StreamListener<unknown> | undefined },
    ) {
      if (live! > 1) {
        // This function is serialized as source text, so it must not reference module bindings.
        throw new Error('Stream consumed');
      }
      for (; x < buf.length; x++) {
        m = 'next';
        if (!alive && x === buf.length - 1) {
          m = ok ? 'return' : 'throw';
        }
        c = internal.fire(fn, m, buf[x]);
        // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `??=` is not allowed in serialized output.
        if (!err) {
          err = c;
        }
      }
      if (alive) {
        e = { l: fn };
        ls.push(e);
      }
      if (live) {
        live = 2;
        buf.length = 0;
      }
      if (err) {
        throw err[0];
      }
      return () => {
        // oxlint-disable-next-line typescript/prefer-optional-chain -- `?.` is not allowed in serialized output.
        if (alive && e && e.l) {
          e.l = undefined;
          dead++;
          if (!busy) {
            internal.pack();
          }
        }
      };
    },
  };
  return {
    __SEROVAL_STREAM__: true,
    on(fn: StreamListener<unknown>) {
      return internal.on(fn);
    },
    next(value: unknown) {
      if (alive) {
        internal.emit('next', value);
      }
    },
    throw(value: unknown) {
      if (alive) {
        internal.emit('throw', value);
      }
    },
    return(value: unknown) {
      if (alive) {
        internal.emit('return', value);
      }
    },
  };
};

// Indentation is dropped from the output: it only adds bytes. The function must
// not contain a multi-line string, a template literal or a regular expression
// that spans a line break, because the replacement would change them.
export const SERIALIZED_STREAM_CONSTRUCTOR = /* @__PURE__ */ getFunctionSource(
  STREAM_CONSTRUCTOR,
).replace(/\n\s+/g, '\n');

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

export const SERIALIZED_ITERATOR_CONSTRUCTOR =
  /* @__PURE__ */ getFunctionSource(ITERATOR_CONSTRUCTOR);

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

export const SERIALIZED_ASYNC_ITERATOR_CONSTRUCTOR = /* @__PURE__ */ getFunctionSource(
  ASYNC_ITERATOR_CONSTRUCTOR,
);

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
  /* @__PURE__ */ getFunctionSource(ARRAY_BUFFER_CONSTRUCTOR);
