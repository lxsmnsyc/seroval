import type { SerovalNode } from 'seroval/shared';
import { SerovalMalformedNodeError, createPlugin } from 'seroval/shared';
import * as v from 'seroval/validator';

// The controller promise cannot fulfill with a thenable: that adopts it, and
// a thenable fulfillment is rejected while decoding. The factory also unwraps
// any object that already owns this key, so those reasons are wrapped too.
const ABORT_REASON = '__serovalAbortReason';

// `hasOwnProperty` is required in this function: `toString` embeds the source
// and that text is eval'd without downleveling. `Object.hasOwn` is ES2022.
// oxlint-disable prefer-object-has-own
const PROMISE_TO_ABORT_SIGNAL = (promise: Promise<unknown>): AbortController => {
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

// Resolves with no value. Passing `signal.reason` to `resolve` would adopt a
// thenable reason.
async function whenAborted(signal: AbortSignal): Promise<void> {
  if (!signal.aborted) {
    await new Promise<void>((resolve) => {
      signal.addEventListener(
        'abort',
        () => {
          resolve();
        },
        { once: true },
      );
    });
  }
}

function abortFulfillment(reason: unknown): unknown {
  if (reason === null || (typeof reason !== 'object' && typeof reason !== 'function')) {
    return reason;
  }
  // The factory unwraps every object that owns the key, not only a thenable.
  if (
    typeof (reason as { then?: unknown }).then === 'function' ||
    Object.hasOwn(reason, ABORT_REASON)
  ) {
    return { [ABORT_REASON]: reason };
  }
  return reason;
}

// Resolves with the abort reason, wrapped as the factory expects, and
// registers the removal of its listener.
// oxlint-disable-next-line typescript/promise-function-async -- async would change the timing.
function watchAbortSignal(
  signal: AbortSignal,
  ctx: { addCleanup(cleanup: () => void): void },
): Promise<unknown> {
  return new Promise((resolve) => {
    const listener = (): void => {
      resolve(abortFulfillment(signal.reason));
    };
    signal.addEventListener('abort', listener, { once: true });
    ctx.addCleanup(() => {
      signal.removeEventListener('abort', listener);
    });
  });
}

const ABORT_CONTROLLER = {};

const AbortControllerFactoryPlugin = /* @__PURE__ */ createPlugin<
  object,
  Record<string, never>,
  Record<string, never>
>({
  tag: 'seroval-plugins/web/AbortControllerFactoryPlugin',
  test(value) {
    return value === ABORT_CONTROLLER;
  },
  parse: {
    sync() {
      return ABORT_CONTROLLER;
    },
    async async() {
      return await Promise.resolve(ABORT_CONTROLLER);
    },
    stream() {
      return ABORT_CONTROLLER;
    },
  },
  serialize() {
    return PROMISE_TO_ABORT_SIGNAL.toString();
  },
  deserialize(node) {
    // This factory is a serialize-only helper: `AbortSignalPlugin` calls
    // `PROMISE_TO_ABORT_SIGNAL` directly and never deserializes this node.
    // Returning the raw function would hand an untrusted payload a callable
    // gadget, so deserializing it directly is an invalid path.
    throw new SerovalMalformedNodeError(
      node,
      'AbortControllerFactoryPlugin cannot be deserialized directly',
    );
  },
  binary: {
    serialize() {
      return ABORT_CONTROLLER;
    },
    deserialize() {
      // Binary mode never sends this factory. Returning the raw function would
      // hand an untrusted payload a callable gadget, as in `deserialize` above.
      throw new SerovalMalformedNodeError(
        undefined,
        'AbortControllerFactoryPlugin cannot be deserialized directly',
      );
    },
  },
});

const AbortSignalPlugin = /* @__PURE__ */ createPlugin<
  AbortSignal,
  { reason?: SerovalNode; controller?: SerovalNode; factory?: SerovalNode },
  { reason: unknown } | { controller: Promise<unknown> }
>({
  tag: 'seroval-plugins/web/AbortSignal',
  extends: [AbortControllerFactoryPlugin],
  skipPlainObjects: true,
  test(value) {
    if (typeof AbortSignal === 'undefined') {
      return false;
    }
    return value instanceof AbortSignal;
  },
  parse: {
    sync(value, ctx) {
      if (value.aborted) {
        return {
          reason: ctx.parse(value.reason),
        };
      }
      return {};
    },
    async async(value, ctx) {
      if (value.aborted) {
        return {
          reason: await ctx.parse(value.reason),
        };
      }
      await whenAborted(value);
      return {
        reason: await ctx.parse(value.reason),
      };
    },
    stream(value, ctx) {
      if (value.aborted) {
        return {
          reason: ctx.parse(value.reason),
        };
      }

      const promise = whenAborted(value).then(() => abortFulfillment(value.reason));

      return {
        factory: ctx.parse(ABORT_CONTROLLER),
        controller: ctx.parse(promise),
      };
    },
  },
  serialize(node, ctx) {
    if (node.reason) {
      return 'AbortSignal.abort(' + ctx.serialize(node.reason) + ')';
    }
    if (node.controller && node.factory) {
      return '(' + ctx.serialize(node.factory) + ')(' + ctx.serialize(node.controller) + ').signal';
    }
    return '(new AbortController).signal';
  },
  // `node.controller` is any node the input picked. It must decode to a native
  // Promise before its `then` is called, so a fake thenable (for example one
  // made by another plugin) never has its `then` called here.
  validate: { controller: /* @__PURE__ */ v.instanceOf(Promise) },
  deserialize(node, ctx) {
    if (node.reason) {
      return AbortSignal.abort(ctx.deserialize(node.reason));
    }
    if (node.controller) {
      return PROMISE_TO_ABORT_SIGNAL(ctx.deserialize<Promise<unknown>>(node.controller)).signal;
    }
    const controller = new AbortController();
    return controller.signal;
  },
  binary: {
    serialize(value, ctx) {
      if (value.aborted) {
        return {
          reason: value.reason,
        };
      }

      // The listener is removed when serialization ends, so a long-lived
      // signal does not keep every serialization that sent it alive.
      return {
        controller: watchAbortSignal(value, ctx),
      };
    },
    validate: { controller: /* @__PURE__ */ v.optional(/* @__PURE__ */ v.instanceOf(Promise)) },
    deserialize(data) {
      // A payload that is not an object, or that has neither field, comes from
      // a forged encoder: `in` and `then` would throw a raw TypeError.
      const payload: unknown = data;
      if (payload !== null && typeof payload === 'object') {
        if ('reason' in payload) {
          return AbortSignal.abort(payload.reason);
        }
        const controller: unknown = Reflect.get(payload, 'controller');
        if (controller instanceof Promise) {
          return PROMISE_TO_ABORT_SIGNAL(controller).signal;
        }
      }
      throw new SerovalMalformedNodeError(
        undefined,
        'AbortSignal payload has neither a reason nor a controller',
      );
    },
  },
});

export default AbortSignalPlugin;
