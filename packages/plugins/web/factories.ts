import type { Stream } from 'seroval/shared';

// Functions whose source the JavaScript output embeds. Each plugin's
// `serialize` returns one of the `SERIALIZED_*` strings.
//
// The source is read with `toString()` when this module loads, so it follows
// how the consumer's build compiled these functions. Some ahead-of-time
// compilers drop function source, for example Bun with
// `--no-compile-function-source`, and `toString()` then returns a body of
// `{ [native code] }`. The build passes each function's source as `fallback`
// (see `packages/seroval/build/function-sources.ts`) for that case. Every
// call must name one exported function, so the build can find it.
// https://github.com/lxsmnsyc/seroval/issues/416
// Keep `getFunctionSource` in step with its copy in
// `packages/seroval/src/core/constructors.ts`. Plugins cannot import seroval's
// internals.
const STRIPPED_SOURCE = /\{\s*\[native code\]\s*\}\s*$/;

function getFunctionSource(fn: (...args: never[]) => unknown, fallback?: string): string {
  const source = fn.toString();
  return fallback !== undefined && STRIPPED_SOURCE.test(source) ? fallback : source;
}

// `hasOwnProperty` is required in this function: `toString` embeds the source
// and that text is eval'd without downleveling. `Object.hasOwn` is ES2022.
// oxlint-disable prefer-object-has-own
export const PROMISE_TO_ABORT_SIGNAL = (promise: Promise<unknown>): AbortController => {
  const controller = new AbortController();
  // Shorthand method so the source embedded by `toString` stays in the
  // receiving realm. The key matches `ABORT_REASON`.
  const sink = {
    done(value: unknown): void {
      controller.abort(
        value !== null &&
          typeof value === 'object' &&
          Object.prototype.hasOwnProperty.call(value, '__serovalAbortReason')
          ? Reflect.get(value, '__serovalAbortReason')
          : value,
      );
    },
  };
  // oxlint-disable-next-line unbound-method -- `done` does not use `this`. Shorthand stays valid after keepNames.
  promise.then(sink.done, sink.done);
  return controller;
};
// oxlint-enable prefer-object-has-own

export const SERIALIZED_PROMISE_TO_ABORT_SIGNAL =
  /* @__PURE__ */ getFunctionSource(PROMISE_TO_ABORT_SIGNAL);

export const FORM_DATA_FACTORY_CONSTRUCTOR = (
  e: [key: string, value: FormDataEntryValue][],
  f = new FormData(),
  i = 0,
  s = e.length,
  t?: [key: string, value: FormDataEntryValue],
): FormData => {
  for (; i < s; i++) {
    t = e[i];
    f.append(t[0], t[1]);
  }
  return f;
};

export const SERIALIZED_FORM_DATA_FACTORY_CONSTRUCTOR = /* @__PURE__ */ getFunctionSource(
  FORM_DATA_FACTORY_CONSTRUCTOR,
);

// Serialized via toString() — only use method shorthand for nested functions.
// Their name comes from the property key at runtime, so name-preserving
// transforms (esbuild keepNames) have nothing to wrap; any other shape gets
// rewritten to call a bundle-scoped helper that does not exist in the
// receiving realm. https://github.com/lxsmnsyc/seroval/issues/87
export const READABLE_STREAM_FACTORY_CONSTRUCTOR = (
  stream: Stream<unknown>,
): ReadableStream<unknown> =>
  new ReadableStream({
    start(controller) {
      stream.on({
        next(value) {
          try {
            controller.enqueue(value);
            // oxlint-disable-next-line no-unused-vars -- Serialized via toString(), so the binding stays.
          } catch (_error) {
            // no-op
          }
        },
        throw(value) {
          controller.error(value);
        },
        return() {
          try {
            controller.close();
            // oxlint-disable-next-line no-unused-vars -- Serialized via toString(), so the binding stays.
          } catch (_error) {
            // no-op
          }
        },
      });
    },
  });

export const SERIALIZED_READABLE_STREAM_FACTORY_CONSTRUCTOR = /* @__PURE__ */ getFunctionSource(
  READABLE_STREAM_FACTORY_CONSTRUCTOR,
);
