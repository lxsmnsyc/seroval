import type { SerovalNode } from 'seroval/shared';
import { SerovalMalformedNodeError, createPlugin } from 'seroval/shared';
import * as v from 'seroval/validator';

const PROMISE_TO_ABORT_SIGNAL = (promise: Promise<unknown>): AbortController => {
  const controller = new AbortController();
  const abort = controller.abort.bind(controller);
  promise.then(abort, abort);
  return controller;
};

function resolveAbortSignalResult(this: AbortSignal, resolve: (value: unknown) => void): void {
  resolve(this.reason);
}

function resolveAbortSignal(this: AbortSignal, resolve: (value: unknown) => void): void {
  this.addEventListener('abort', resolveAbortSignalResult.bind(this, resolve), {
    once: true,
  });
}

// Resolves with the abort reason, and registers the removal of its listener.
// oxlint-disable-next-line typescript/promise-function-async -- async would change the timing.
function watchAbortSignal(
  signal: AbortSignal,
  ctx: { addCleanup(cleanup: () => void): void },
): Promise<unknown> {
  return new Promise((resolve) => {
    const listener = (): void => {
      resolve(signal.reason);
    };
    signal.addEventListener('abort', listener, { once: true });
    ctx.addCleanup(() => {
      signal.removeEventListener('abort', listener);
    });
  });
}

// oxlint-disable-next-line typescript/promise-function-async -- async would change the timing.
function abortSignalToPromise(signal: AbortSignal): Promise<unknown> {
  return new Promise(resolveAbortSignal.bind(signal));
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
      const result = await abortSignalToPromise(value);
      return {
        reason: await ctx.parse(result),
      };
    },
    stream(value, ctx) {
      if (value.aborted) {
        return {
          reason: ctx.parse(value.reason),
        };
      }

      const promise = abortSignalToPromise(value);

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
      if ('reason' in data) {
        return AbortSignal.abort(data.reason);
      }
      return PROMISE_TO_ABORT_SIGNAL(data.controller).signal;
    },
  },
});

export default AbortSignalPlugin;
