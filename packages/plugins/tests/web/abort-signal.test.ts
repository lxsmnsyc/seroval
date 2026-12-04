import type { SerovalNode } from 'seroval';
import {
  SerovalDeserializationError,
  SerovalPluginValidationError,
  createReference,
  crossSerialize,
  crossSerializeAsync,
  deserialize,
  fromCrossJSON,
  fromJSON,
  serialize,
  serializeAsync,
  toCrossJSON,
  toCrossJSONAsync,
  toJSON,
  toJSONAsync,
} from 'seroval';
import { describe, expect, it, vi } from 'vitest';
import { AbortSignalPlugin } from '../../web';
import { evaluateCross, streamCross, streamCrossJSON } from '../utils/cross';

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

const delayedAbortSignal = (): AbortSignal => {
  const controller = new AbortController();
  setTimeout(() => {
    controller.abort('aborted!');
  });
  return controller.signal;
};

const SYNC_EXAMPLE = AbortSignal.abort('aborted!');

describe('AbortSignal', () => {
  describe('serialize', () => {
    it('supports aborted AbortSignal', () => {
      const result = serialize(SYNC_EXAMPLE, {
        plugins: [AbortSignalPlugin],
      });
      expect(result).toMatchSnapshot();
      const back = deserialize<typeof SYNC_EXAMPLE>(result);
      expect(back).toBeInstanceOf(AbortSignal);
      expect(back.reason).toBe(SYNC_EXAMPLE.reason);
    });
    it('supports future AbortSignal', () => {
      const instance = delayedAbortSignal();
      const result = serialize(instance, {
        plugins: [AbortSignalPlugin],
      });
      expect(result).toMatchSnapshot();
      const back = deserialize<typeof instance>(result);
      expect(back).toBeInstanceOf(AbortSignal);
    });
  });
  describe('serializeAsync', () => {
    it('supports aborted AbortSignal', async () => {
      const result = await serializeAsync(Promise.resolve(SYNC_EXAMPLE), {
        plugins: [AbortSignalPlugin],
      });
      const back = await deserialize<Promise<typeof SYNC_EXAMPLE>>(result);
      expect(back).toBeInstanceOf(AbortSignal);
      expect(back.reason).toBe(SYNC_EXAMPLE.reason);
    });
    it('supports future AbortSignal', async () => {
      const instance = delayedAbortSignal();
      const result = await serializeAsync(instance, {
        plugins: [AbortSignalPlugin],
      });
      const back = await deserialize<Promise<typeof instance>>(result);
      expect(back).toBeInstanceOf(AbortSignal);
    });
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
  describe('toJSON', () => {
    it('supports aborted AbortSignal', () => {
      const result = toJSON(SYNC_EXAMPLE, {
        plugins: [AbortSignalPlugin],
      });
      const back = fromJSON<typeof SYNC_EXAMPLE>(result, {
        plugins: [AbortSignalPlugin],
      });
      expect(back).toBeInstanceOf(AbortSignal);
      expect(back.reason).toBe(SYNC_EXAMPLE.reason);
    });
    it('supports future AbortSignal', () => {
      const instance = delayedAbortSignal();
      const result = toJSON(instance, {
        plugins: [AbortSignalPlugin],
      });
      const back = fromJSON<typeof instance>(result, {
        plugins: [AbortSignalPlugin],
      });
      expect(back).toBeInstanceOf(AbortSignal);
    });
  });
  describe('toJSONAsync', () => {
    it('supports aborted AbortSignal', async () => {
      const result = await toJSONAsync(Promise.resolve(SYNC_EXAMPLE), {
        plugins: [AbortSignalPlugin],
      });
      const back = await fromJSON<Promise<typeof SYNC_EXAMPLE>>(result, {
        plugins: [AbortSignalPlugin],
      });
      expect(back).toBeInstanceOf(AbortSignal);
      expect(back.reason).toBe(SYNC_EXAMPLE.reason);
    });
    it('supports future AbortSignal', async () => {
      const instance = delayedAbortSignal();
      const result = await toJSONAsync(instance, {
        plugins: [AbortSignalPlugin],
      });
      const back = fromJSON<typeof instance>(result, {
        plugins: [AbortSignalPlugin],
      });
      expect(back).toBeInstanceOf(AbortSignal);
    });
  });

  describe('crossSerialize', () => {
    it('supports aborted AbortSignal', () => {
      const result = crossSerialize(SYNC_EXAMPLE, {
        plugins: [AbortSignalPlugin],
      });
      expect(result).toMatchSnapshot();
    });
    it('supports future AbortSignal', () => {
      const instance = delayedAbortSignal();
      const result = crossSerialize(instance, {
        plugins: [AbortSignalPlugin],
      });
      expect(result).toMatchSnapshot();
    });
    describe('scoped', () => {
      it('supports aborted AbortSignal', () => {
        const result = crossSerialize(SYNC_EXAMPLE, {
          scopeId: 'example',
          plugins: [AbortSignalPlugin],
        });
        expect(result).toMatchSnapshot();
      });
      it('supports future AbortSignal', () => {
        const instance = delayedAbortSignal();
        const result = crossSerialize(instance, {
          scopeId: 'example',
          plugins: [AbortSignalPlugin],
        });
        expect(result).toMatchSnapshot();
      });
    });
  });
  describe('crossSerializeAsync', () => {
    it('supports aborted AbortSignal', async () => {
      const result = await crossSerializeAsync(Promise.resolve(SYNC_EXAMPLE), {
        plugins: [AbortSignalPlugin],
      });
      const back = await evaluateCross<Promise<typeof SYNC_EXAMPLE>>(result);
      expect(back).toBeInstanceOf(AbortSignal);
      expect(back.aborted).toBe(true);
      expect(back.reason).toBe(SYNC_EXAMPLE.reason);
    });
    it('supports future AbortSignal', async () => {
      const instance = delayedAbortSignal();
      const result = await crossSerializeAsync(instance, {
        plugins: [AbortSignalPlugin],
      });
      const back = evaluateCross<typeof instance>(result);
      expect(back).toBeInstanceOf(AbortSignal);
    });
    describe('scoped', () => {
      it('supports aborted AbortSignal', async () => {
        const result = await crossSerializeAsync(Promise.resolve(SYNC_EXAMPLE), {
          scopeId: 'example',
          plugins: [AbortSignalPlugin],
        });
        const back = await evaluateCross<Promise<typeof SYNC_EXAMPLE>>(result, 'example');
        expect(back).toBeInstanceOf(AbortSignal);
        expect(back.aborted).toBe(true);
        expect(back.reason).toBe(SYNC_EXAMPLE.reason);
      });
      it('supports future AbortSignal', async () => {
        const instance = delayedAbortSignal();
        const result = await crossSerializeAsync(instance, {
          scopeId: 'example',
          plugins: [AbortSignalPlugin],
        });
        const back = evaluateCross<typeof instance>(result, 'example');
        expect(back).toBeInstanceOf(AbortSignal);
      });
    });
  });
  describe('crossSerializeStream', () => {
    it('supports aborted AbortSignal', async () => {
      const back = await streamCross<Promise<typeof SYNC_EXAMPLE>>(Promise.resolve(SYNC_EXAMPLE), {
        plugins: [AbortSignalPlugin],
      });
      expect(back).toBeInstanceOf(AbortSignal);
      expect(back.aborted).toBe(true);
      expect(back.reason).toBe(SYNC_EXAMPLE.reason);
    });
    it('supports future AbortSignal', async () => {
      const instance = delayedAbortSignal();
      const back = await streamCross<typeof instance>(instance, {
        plugins: [AbortSignalPlugin],
      });
      expect(back).toBeInstanceOf(AbortSignal);
    });
    describe('scoped', () => {
      it('supports aborted AbortSignal', async () => {
        const back = await streamCross<Promise<typeof SYNC_EXAMPLE>>(
          Promise.resolve(SYNC_EXAMPLE),
          {
            plugins: [AbortSignalPlugin],
            scopeId: 'example',
          },
        );
        expect(back).toBeInstanceOf(AbortSignal);
        expect(back.aborted).toBe(true);
        expect(back.reason).toBe(SYNC_EXAMPLE.reason);
      });
      it('supports future AbortSignal', async () => {
        const instance = delayedAbortSignal();
        const back = await streamCross<typeof instance>(instance, {
          plugins: [AbortSignalPlugin],
          scopeId: 'example',
        });
        expect(back).toBeInstanceOf(AbortSignal);
      });
    });
  });
  describe('toCrossJSON', () => {
    it('supports aborted AbortSignal', () => {
      const result = toCrossJSON(SYNC_EXAMPLE, {
        plugins: [AbortSignalPlugin],
      });
      const back = fromCrossJSON<typeof SYNC_EXAMPLE>(result, {
        plugins: [AbortSignalPlugin],
        refs: new Map(),
      });
      expect(back).toBeInstanceOf(AbortSignal);
      expect(back.reason).toBe(SYNC_EXAMPLE.reason);
    });
    it('supports future AbortSignal', () => {
      const instance = delayedAbortSignal();
      const result = toCrossJSON(instance, {
        plugins: [AbortSignalPlugin],
      });
      const back = fromCrossJSON<typeof instance>(result, {
        plugins: [AbortSignalPlugin],
        refs: new Map(),
      });
      expect(back).toBeInstanceOf(AbortSignal);
    });
  });
  describe('toCrossJSONAsync', () => {
    it('supports aborted AbortSignal', async () => {
      const result = await toCrossJSONAsync(Promise.resolve(SYNC_EXAMPLE), {
        plugins: [AbortSignalPlugin],
      });
      const back = await fromCrossJSON<Promise<typeof SYNC_EXAMPLE>>(result, {
        refs: new Map(),
        plugins: [AbortSignalPlugin],
      });
      expect(back).toBeInstanceOf(AbortSignal);
      expect(back.reason).toBe(SYNC_EXAMPLE.reason);
    });
    it('supports future AbortSignal', async () => {
      const instance = delayedAbortSignal();
      const result = await toCrossJSONAsync(instance, {
        plugins: [AbortSignalPlugin],
      });
      const back = fromCrossJSON<typeof SYNC_EXAMPLE>(result, {
        plugins: [AbortSignalPlugin],
        refs: new Map(),
      });
      expect(back).toBeInstanceOf(AbortSignal);
    });
  });
  describe('toCrossJSONStream', () => {
    it('supports aborted AbortSignal', async () => {
      const back = await streamCrossJSON<Promise<typeof SYNC_EXAMPLE>>(
        Promise.resolve(SYNC_EXAMPLE),
        {
          plugins: [AbortSignalPlugin],
        },
      );
      expect(back).toBeInstanceOf(AbortSignal);
      expect(back.aborted).toBe(true);
      expect(back.reason).toBe(SYNC_EXAMPLE.reason);
    });
    it('supports future AbortSignal', async () => {
      // The node of a signal that is not aborted yet also holds the factory
      // node, which must not be decoded.
      const instance = delayedAbortSignal();
      const back = await streamCrossJSON<typeof instance>(instance, {
        plugins: [AbortSignalPlugin],
      });
      expect(back).toBeInstanceOf(AbortSignal);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      expect(back.aborted).toBe(true);
    });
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
      expectValidationError(() => fromJSON(result, { plugins: [AbortSignalPlugin] }));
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
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(SerovalDeserializationError);
      expect((error as SerovalDeserializationError).code).toBe('SRV008');
      expect(((error as SerovalDeserializationError).cause as SerovalMalformedNodeError).name).toBe(
        'SerovalMalformedNodeError',
      );
    });
  });
});
