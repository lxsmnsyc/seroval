import type { SerovalNode } from 'seroval';
import {
  SerovalDeserializationError,
  SerovalPluginValidationError,
  createReference,
  deserialize,
  fromJSON,
  serializeAsync,
  toJSON,
} from 'seroval';
import { describe, expect, it, vi } from 'vitest';
import { AbortSignalPlugin } from '../../web';
import { streamCrossJSON } from '../utils/cross';

// Decoding wraps any error in `SerovalDeserializationError`, with the original
// error as `cause`.
function expectValidationError(run: () => unknown): void {
  let error: unknown;
  try {
    run();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(SerovalDeserializationError);
  expect(error instanceof SerovalDeserializationError && error.cause).toBeInstanceOf(
    SerovalPluginValidationError,
  );
}

const SYNC_EXAMPLE = AbortSignal.abort('aborted!');

describe('AbortSignal', () => {
  describe('serializeAsync', () => {
    it('keeps a Promise abort reason that arrives after serialization starts', async () => {
      const controller = new AbortController();
      const reason = Promise.resolve('later');
      const encoded = serializeAsync(controller.signal, {
        plugins: [AbortSignalPlugin],
      });
      setTimeout(() => {
        controller.abort(reason);
      });
      const back = deserialize<AbortSignal>(await encoded);
      expect(back.aborted).toBe(true);
      expect(back.reason).toBeInstanceOf(Promise);
      await expect(back.reason).resolves.toBe('later');
    });
    it('keeps a rejected Promise abort reason', async () => {
      const controller = new AbortController();
      const reason = Promise.reject(new Error('no'));
      reason.catch(() => {});
      const encoded = serializeAsync(controller.signal, {
        plugins: [AbortSignalPlugin],
      });
      setTimeout(() => {
        controller.abort(reason);
      });
      const back = deserialize<AbortSignal>(await encoded);
      expect(back.aborted).toBe(true);
      expect(back.reason).toBeInstanceOf(Promise);
      await expect(back.reason).rejects.toThrow('no');
    });
  });
  describe('toCrossJSONStream', () => {
    it('keeps a Promise abort reason that arrives while the stream is open', async () => {
      const controller = new AbortController();
      const reason = Promise.resolve('later');
      const pending = streamCrossJSON<AbortSignal>(controller.signal, {
        plugins: [AbortSignalPlugin],
      });
      setTimeout(() => {
        controller.abort(reason);
      });
      const back = await pending;
      expect(back.aborted).toBe(true);
      expect(back.reason).toBeInstanceOf(Promise);
      await expect(back.reason).resolves.toBe('later');
    });
    it('keeps a rejected Promise abort reason', async () => {
      const controller = new AbortController();
      const reason = Promise.reject(new Error('no'));
      reason.catch(() => {});
      const pending = streamCrossJSON<AbortSignal>(controller.signal, {
        plugins: [AbortSignalPlugin],
      });
      setTimeout(() => {
        controller.abort(reason);
      });
      const back = await pending;
      expect(back.aborted).toBe(true);
      expect(back.reason).toBeInstanceOf(Promise);
      await expect(back.reason).rejects.toThrow('no');
    });
    it('keeps an abort reason that already owns the wrapper key', async () => {
      const controller = new AbortController();
      const reason = { __serovalAbortReason: 1, other: 2 };
      const pending = streamCrossJSON<AbortSignal>(controller.signal, {
        plugins: [AbortSignalPlugin],
      });
      setTimeout(() => {
        controller.abort(reason);
      });
      const back = await pending;
      expect(back.aborted).toBe(true);
      expect(back.reason).toEqual(reason);
    });
  });
  describe('malformed input', () => {
    it('rejects a controller source that is not a Promise', () => {
      const result = toJSON(SYNC_EXAMPLE, {
        plugins: [AbortSignalPlugin],
      });
      // Aim the controller slot at a non-Promise node so the guard trips before
      // `then` would be called.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The test builds malformed input on purpose.
      (result.t as unknown as { s: Record<string, SerovalNode> }).s = {
        controller: toJSON(42).t,
      };
      expectValidationError(() => fromJSON(result, { plugins: [AbortSignalPlugin] }));
    });

    it('never invokes `then` on a fake thenable controller', () => {
      // A callable `then` is only reachable through a registered reference (or
      // a function-returning plugin). Build one and aim the controller slot at
      // an object carrying it: the guard must reject before it is called.
      const thenSpy = vi.fn();
      // oxlint-disable-next-line unicorn/no-thenable -- The test needs a fake thenable.
      const thenable = { then: createReference('test/abort-fake-then', thenSpy) };
      const template = toJSON(thenable);
      const result = toJSON(SYNC_EXAMPLE, {
        plugins: [AbortSignalPlugin],
      });
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The test builds malformed input on purpose.
      (result.t as unknown as { s: Record<string, SerovalNode> }).s = {
        controller: template.t,
      };
      // seroval refuses the `then` method before the plugin sees the payload.
      expect(() => fromJSON(result, { plugins: [AbortSignalPlugin] })).toThrow(
        SerovalDeserializationError,
      );
      expect(thenSpy).not.toHaveBeenCalled();
    });

    it('rejects deserializing the AbortController factory directly', () => {
      // The factory is a serialize-only helper; deserializing it would hand
      // back the raw `PROMISE_TO_ABORT_SIGNAL` function as a callable gadget.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The test builds malformed input on purpose.
      const json = {
        t: {
          t: 25,
          i: 0,
          c: 'seroval-plugins/web/AbortControllerFactoryPlugin',
          s: {},
        },
        f: 0x7f,
        m: [] as number[],
      } as unknown as Parameters<typeof fromJSON>[0];
      let error: unknown;
      try {
        fromJSON(json, { plugins: [AbortSignalPlugin] });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(SerovalDeserializationError);
      expect(error).toHaveProperty('code', 'SRV008');
      expect(error).toHaveProperty('cause.name', 'SerovalMalformedNodeError');
    });
  });
});
