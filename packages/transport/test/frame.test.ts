import { describe, expect, it } from 'vitest';
import type { FrameDecoder, Message } from '../src/frame';
import { createFrameDecoder, encodeFrame } from '../src/frame';

function encode(messages: Message[]): Uint8Array {
  const pieces: Uint8Array[] = [];
  let length = 0;
  for (const message of messages) {
    for (const piece of encodeFrame(message)) {
      pieces.push(piece);
      length += piece.length;
    }
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const piece of pieces) {
    bytes.set(piece, offset);
    offset += piece.length;
  }
  return bytes;
}

function decode(chunks: Uint8Array[], maxFrameSize?: number): unknown[] {
  const messages: unknown[] = [];
  const decoder = createFrameDecoder({
    maxFrameSize,
    onMessage: (message) => void messages.push(message),
  });
  for (const chunk of chunks) {
    decoder.push(chunk);
  }
  decoder.end();
  return messages;
}

describe('frames', () => {
  it('refuses a frame larger than maxFrameSize from its header', () => {
    const header = encodeFrame([0, 'a', 'x'.repeat(100)])[0];
    expect(() => decode([header], 10)).toThrow(/larger than the limit/);
  });

  it('decodes a frame sent in many small chunks in linear time', () => {
    const [header, data] = encodeFrame([0, 'a', 'x'.repeat(200_000)]);
    const chunks = [header];
    for (let i = 0; i < data.length; i++) {
      chunks.push(data.subarray(i, i + 1));
    }
    const start = performance.now();
    expect(decode(chunks)).toEqual([[0, 'a', 'x'.repeat(200_000)]]);
    // Shifting each piece off the array made this take tens of seconds.
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it('keeps memory close to the bytes received while a frame is incomplete', () => {
    const gc = (globalThis as { gc?: () => void }).gc;
    expect(typeof gc, 'run node with --expose-gc').toBe('function');
    function measure(): number {
      gc?.();
      const { heapUsed, arrayBuffers } = process.memoryUsage();
      return heapUsed + arrayBuffers;
    }
    const total = 200_000;
    const decoder = createFrameDecoder({ onMessage() {} });
    decoder.push(encodeFrame([0, 'a', 'x'.repeat(total)])[0]);
    const before = measure();
    for (let i = 0; i < total; i++) {
      decoder.push(new Uint8Array(1));
    }
    // One object per chunk would take more than 40 MB.
    expect(measure() - before).toBeLessThan(5_000_000);
    expect(() => {
      decoder.end();
    }).toThrow();
  });

  it('releases chunk buffers once they have been consumed', async () => {
    const gc = (globalThis as { gc?: () => void }).gc;
    expect(typeof gc, 'run node with --expose-gc').toBe('function');
    const frame = encode([[0, 'k', 'x'.repeat(80)]]);

    function push(
      chunkSize: number,
      frames: number,
      holdBack: number,
    ): {
      decoder: FrameDecoder;
      refs: WeakRef<ArrayBuffer>[];
    } {
      const all = new Uint8Array(frame.length * frames);
      for (let i = 0; i < frames; i++) {
        all.set(frame, i * frame.length);
      }
      const decoder = createFrameDecoder({
        onMessage() {},
      });
      const refs: WeakRef<ArrayBuffer>[] = [];
      const limit = all.length - holdBack;
      for (let offset = 0; offset < limit; offset += chunkSize) {
        const copy = all.slice(offset, Math.min(offset + chunkSize, limit));
        refs.push(new WeakRef(copy.buffer));
        decoder.push(copy);
      }
      return { decoder, refs };
    }

    const aligned = push(frame.length, 40, 0);
    const misaligned = push(frame.length - 1, 40, 1);
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    gc?.();
    gc?.();
    const alive = (refs: WeakRef<ArrayBuffer>[]): number =>
      refs.filter((ref) => ref.deref()).length;
    // A finished frame must not keep its chunks. The unread tail of the last
    // frame is at most two chunks; every earlier one is collectable.
    expect(alive(aligned.refs)).toBe(0);
    expect(alive(misaligned.refs)).toBeLessThanOrEqual(2);
    expect(aligned.decoder).not.toBe(misaligned.decoder);
  });
});
