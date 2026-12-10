import fc from 'fast-check';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { SerovalTransportError, encodeFrame } from '../../src/frame';
import { fromNodeStream } from '../../src/node';
import type { Reader } from '../../src/read';
import type { ChunkSource } from '../../src/read-frames';
import { readFrames } from '../../src/read-frames';
import { fromResponse, fromWebStream } from '../../src/web';
import { FUZZ_PARAMETERS, concat, settleWithin, tick } from './support';

// What readFrames does when its source ends, fails or is aborted: it cancels
// the source, ends the reader once, and hands the reader nothing after it stopped.

const keyArb = fc.string({ maxLength: 6 });

/** A message that the reader takes: an end of the value `key`. */
const messageArb = keyArb.map((key): [1, string] => [1, key]);

function encode(messages: [1, string][]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const message of messages) {
    parts.push(...encodeFrame(message));
  }
  return concat(parts);
}

/** Twelve bytes that are not a header. */
const BAD_HEADER = new Uint8Array(12).fill(0x41);

interface Spy {
  pushed: unknown[];
  ended: unknown[];
  errors: unknown[];
  cancelled: unknown[];
  reads: number;
}

function createSpy(): Spy {
  return { pushed: [], ended: [], errors: [], cancelled: [], reads: 0 };
}

/** A source of the chunks that never ends: after them it waits for `release`. */
function createSource(
  spy: Spy,
  chunks: Uint8Array[],
  hold = false,
): { source: ChunkSource; release: () => void } {
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let index = 0;
  return {
    source: {
      async read() {
        spy.reads++;
        if (hold) {
          await gate;
        }
        return chunks[index++];
      },
      cancel(reason) {
        spy.cancelled.push(reason);
      },
    },
    release,
  };
}

function createReader(spy: Spy, onPush?: (count: number) => void): Pick<Reader, 'push' | 'end'> {
  return {
    push(message: unknown) {
      spy.pushed.push(message);
      onPush?.(spy.pushed.length);
    },
    end(reason?: unknown) {
      spy.ended.push(reason);
    },
  };
}

/** Counts the listeners that a signal got and lost. */
function watchSignal(signal: AbortSignal): { added: unknown[]; removed: unknown[] } {
  const added: unknown[] = [];
  const removed: unknown[] = [];
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (type: string, listener: unknown, options?: unknown) => {
    added.push(listener);
    // oxlint-disable-next-line no-unsafe-type-assertion -- The spy passes the arguments on.
    add(type, listener as EventListener, options as AddEventListenerOptions);
  };
  signal.removeEventListener = (type: string, listener: unknown, options?: unknown) => {
    removed.push(listener);
    // oxlint-disable-next-line no-unsafe-type-assertion -- The spy passes the arguments on.
    remove(type, listener as EventListener, options as EventListenerOptions);
  };
  return { added, removed };
}

describe('readFrames stops', () => {
  it('on a malformed frame: cancels the source, ends the reader once and reads no more', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(messageArb, { maxLength: 3 }),
        fc.array(messageArb, { maxLength: 3 }),
        async (before, after) => {
          const spy = createSpy();
          const { source } = createSource(spy, [encode(before), BAD_HEADER, encode(after)]);
          await settleWithin(
            readFrames(source, createReader(spy), {
              onError(error) {
                spy.errors.push(error);
              },
            }),
            'readFrames',
          );
          expect(spy.pushed).toEqual(before);
          expect(spy.reads).toBe(2);
          expect(spy.errors).toHaveLength(1);
          expect(spy.errors[0]).toBeInstanceOf(SerovalTransportError);
          expect(spy.ended).toEqual(spy.errors);
          expect(spy.cancelled).toEqual(spy.errors);
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('on a stream that ends inside a frame: ends the reader with the error, once', async () => {
    await fc.assert(
      fc.asyncProperty(messageArb, fc.integer({ min: 1, max: 11 }), async (message, keep) => {
        const spy = createSpy();
        const { source } = createSource(spy, [encode([message]).subarray(0, keep)]);
        await settleWithin(
          readFrames(source, createReader(spy), {
            onError(error) {
              spy.errors.push(error);
            },
          }),
          'readFrames',
        );
        expect(spy.errors).toHaveLength(1);
        expect(spy.errors[0]).toBeInstanceOf(SerovalTransportError);
        expect(spy.ended).toEqual(spy.errors);
        expect(spy.cancelled).toEqual(spy.errors);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('on an abort while it waits for a chunk: cancels, ends with the reason, pushes nothing after', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(messageArb, { minLength: 1, maxLength: 3 }),
        fc.anything(),
        async (messages, reason) => {
          const spy = createSpy();
          const controller = new AbortController();
          const { source, release } = createSource(spy, [encode(messages)], true);
          const done = readFrames(source, createReader(spy), {
            signal: controller.signal,
            onError(error) {
              spy.errors.push(error);
            },
          });
          await tick();
          controller.abort(reason);
          // The chunk arrives after the abort.
          release();
          await settleWithin(done, 'readFrames');
          expect(spy.pushed).toEqual([]);
          expect(spy.errors).toEqual([]);
          expect(spy.ended).toHaveLength(1);
          expect(Object.is(spy.ended[0], controller.signal.reason)).toBe(true);
          expect(spy.cancelled).toHaveLength(1);
          expect(Object.is(spy.cancelled[0], controller.signal.reason)).toBe(true);
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('on a signal that aborted before it started: reads nothing', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(messageArb, { maxLength: 3 }), async (messages) => {
        const spy = createSpy();
        const controller = new AbortController();
        controller.abort();
        const { source } = createSource(spy, [encode(messages)]);
        await settleWithin(
          readFrames(source, createReader(spy), { signal: controller.signal }),
          'readFrames',
        );
        expect(spy.reads).toBe(0);
        expect(spy.pushed).toEqual([]);
        expect(spy.ended).toHaveLength(1);
        expect(spy.cancelled).toHaveLength(1);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('on an abort that a message causes: pushes none of the frames after it', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(messageArb, { minLength: 2, maxLength: 5 }),
        fc.nat(),
        async (messages, pick) => {
          const stopAt = 1 + (pick % messages.length);
          const spy = createSpy();
          const controller = new AbortController();
          const { source } = createSource(spy, [encode(messages)]);
          await settleWithin(
            readFrames(
              source,
              createReader(spy, (count) => {
                if (count === stopAt) {
                  controller.abort();
                }
              }),
              { signal: controller.signal },
            ),
            'readFrames',
          );
          // All the frames were in one chunk, and the ones after the abort are dropped.
          expect(spy.pushed).toEqual(messages.slice(0, stopAt));
          expect(spy.ended).toHaveLength(1);
          expect(spy.cancelled).toHaveLength(1);
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('and always takes its listener off the signal', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('end', 'fatal', 'abort'),
        fc.array(messageArb, { maxLength: 3 }),
        async (how, messages) => {
          const spy = createSpy();
          const controller = new AbortController();
          const watch = watchSignal(controller.signal);
          const chunks = how === 'fatal' ? [encode(messages), BAD_HEADER] : [encode(messages)];
          const { source, release } = createSource(spy, chunks, how === 'abort');
          const done = readFrames(source, createReader(spy), {
            signal: controller.signal,
            onError() {},
          });
          if (how === 'abort') {
            await tick();
            controller.abort();
            release();
          }
          await settleWithin(done, 'readFrames');
          expect(watch.added).toHaveLength(1);
          expect(watch.removed).toEqual(watch.added);
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});

describe('the readers of web, Response and Node streams cancel their source', () => {
  it('a web stream, on a malformed frame and on an abort', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('fatal', 'abort'),
        fc.array(messageArb, { maxLength: 3 }),
        async (how, messages) => {
          const spy = createSpy();
          const controller = new AbortController();
          const chunks = how === 'fatal' ? [encode(messages), BAD_HEADER] : [encode(messages)];
          const stream = new ReadableStream<Uint8Array>({
            pull(streamController) {
              const chunk = chunks.shift();
              if (chunk) {
                streamController.enqueue(chunk);
              }
              // The stream stays open, so the reader has to cancel it.
            },
            cancel(reason) {
              spy.cancelled.push(reason);
            },
          });
          const done = fromWebStream(stream, createReader(spy), {
            signal: controller.signal,
            onError(error) {
              spy.errors.push(error);
            },
          });
          if (how === 'abort') {
            await tick();
            await tick();
            controller.abort('stop');
          }
          await settleWithin(done, 'fromWebStream');
          expect(spy.pushed).toEqual(messages);
          expect(spy.cancelled).toHaveLength(1);
          expect(spy.ended).toHaveLength(1);
          if (how === 'fatal') {
            expect(spy.cancelled[0]).toBeInstanceOf(SerovalTransportError);
          } else {
            expect(spy.cancelled[0]).toBe('stop');
          }
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('a Node stream, on a malformed frame and on an abort', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('fatal', 'abort'),
        fc.array(messageArb, { maxLength: 3 }),
        async (how, messages) => {
          const spy = createSpy();
          const controller = new AbortController();
          const chunks = how === 'fatal' ? [encode(messages), BAD_HEADER] : [encode(messages)];
          const stream = new Readable({
            read() {
              const chunk = chunks.shift();
              if (chunk) {
                this.push(chunk);
              }
            },
          });
          const done = fromNodeStream(stream, createReader(spy), {
            signal: controller.signal,
            onError(error) {
              spy.errors.push(error);
            },
          });
          if (how === 'abort') {
            await tick();
            await tick();
            controller.abort('stop');
          }
          await settleWithin(done, 'fromNodeStream');
          expect(spy.pushed).toEqual(messages);
          expect(stream.destroyed).toBe(true);
          expect(spy.ended).toHaveLength(1);
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('a Response that failed: cancels its body with the error and ends the reader', async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(301, 400, 404, 500, 503), async (status) => {
        const spy = createSpy();
        const body = new ReadableStream<Uint8Array>({
          start(streamController) {
            streamController.enqueue(new Uint8Array([1]));
          },
          cancel(reason) {
            spy.cancelled.push(reason);
          },
        });
        await settleWithin(
          fromResponse(new Response(body, { status }), createReader(spy), {
            onError(error) {
              spy.errors.push(error);
            },
          }),
          'fromResponse',
        );
        expect(spy.reads).toBe(0);
        expect(spy.pushed).toEqual([]);
        expect(spy.errors).toHaveLength(1);
        expect(spy.errors[0]).toBeInstanceOf(SerovalTransportError);
        expect(spy.ended).toEqual(spy.errors);
        expect(spy.cancelled).toEqual(spy.errors);
      }),
      FUZZ_PARAMETERS,
    );
  });
});
