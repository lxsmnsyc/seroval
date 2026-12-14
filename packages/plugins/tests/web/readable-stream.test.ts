import {
  SerovalDeserializationError,
  SerovalPluginValidationError,
  createReference,
  crossSerializeStream,
  fromCrossJSON,
  fromJSON,
  toJSON,
  toJSONAsync,
} from 'seroval';
import type { SerovalNode } from 'seroval';
import { describe, expect, it, vi } from 'vitest';
import ReadableStreamPlugin from '../../web/readable-stream';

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

describe('ReadableStream', () => {
  describe('crossSerializeStream', () => {
    it('supports ReadableStream interruption', () => {
      const cancelSpy = vi.fn();
      const onSerializeSpy = vi.fn();
      const onDoneSpy = vi.fn();

      let timeout: ReturnType<typeof setTimeout>;

      const stream = new ReadableStream({
        start(controller) {
          timeout = setTimeout(() => {
            controller.enqueue('test');
            controller.close();
          });
        },
        cancel() {
          clearTimeout(timeout);
          cancelSpy();
        },
      });

      const cleanup = crossSerializeStream(stream, {
        plugins: [ReadableStreamPlugin],
        onSerialize() {
          onSerializeSpy();
        },
        onDone() {
          onDoneSpy();
        },
        onError() {
          // no-op
        },
      });

      cleanup();

      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(onSerializeSpy).toHaveBeenCalledTimes(1);
      // Explicit interruption is cancellation, not successful completion.
      expect(onDoneSpy).not.toHaveBeenCalled();
    });
  });
  describe('malformed input', () => {
    it('rejects a stream source that is not a Stream', async () => {
      const example = new ReadableStream({
        start(controller): void {
          controller.enqueue('foo');
          controller.close();
        },
      });
      const result = await toJSONAsync(example, {
        plugins: [ReadableStreamPlugin],
      });
      // The root is the ReadableStream plugin node; aim its stream slot at a
      // non-Stream node.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The test builds malformed input on purpose.
      const info = (result.t as unknown as { s: Record<string, SerovalNode> }).s;
      info.stream = toJSON(42).t;
      expectValidationError(() => fromJSON(result, { plugins: [ReadableStreamPlugin] }));
    });

    it('never invokes `on` on a fake stream source', async () => {
      // A callable `on` is only reachable through a registered reference. Build
      // one and aim the stream slot at an object carrying it: the guard must
      // reject before it is called.
      const onSpy = vi.fn();
      const template = toJSON({ on: createReference('test/readable-stream-fake-on', onSpy) });
      const example = new ReadableStream({
        start(controller): void {
          controller.close();
        },
      });
      const result = await toJSONAsync(example, {
        plugins: [ReadableStreamPlugin],
      });
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The test builds malformed input on purpose.
      const info = (result.t as unknown as { s: Record<string, SerovalNode> }).s;
      info.stream = template.t;
      expect(() => fromJSON(result, { plugins: [ReadableStreamPlugin] })).toThrow();
      expect(() =>
        fromCrossJSON(result.t, {
          plugins: [ReadableStreamPlugin],
          refs: new Map(),
        }),
      ).toThrow();
      expect(onSpy).not.toHaveBeenCalled();
    });
  });
});
