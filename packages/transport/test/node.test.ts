import { PassThrough } from 'node:stream';
import { createLiveStream } from 'seroval';
import { describe, expect, it, vi } from 'vitest';
import { createJSONReader, fromJSONStream, toJSONStream } from '../src';
import { fromNodeStream, toNodeStream } from '../src/node';

describe('Node streams', () => {
  it('ends the reader and destroys the stream when the signal aborts', async () => {
    const stream = new PassThrough();
    const reader = createJSONReader();
    const controller = new AbortController();
    const reading = fromNodeStream(stream, reader, { signal: controller.signal });
    const value = reader.get('a');
    controller.abort(new Error('stop'));
    await reading;
    await expect(value).rejects.toThrow('stop');
    expect(stream.destroyed).toBe(true);
  });

  it('holds back frames while the stream is not read', async () => {
    let sent = 0;
    async function* numbers(): AsyncGenerator<string> {
      for (let i = 0; i < 100; i++) {
        sent++;
        yield 'x'.repeat(100);
      }
    }
    const stream = toNodeStream((sink) => toJSONStream(numbers(), sink), { highWaterMark: 256 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent).toBeLessThan(10);
    const reader = fromJSONStream<AsyncIterable<string>>();
    void fromNodeStream(stream, reader);
    let count = 0;
    for await (const _ of await reader.value) {
      count++;
    }
    expect(count).toBe(100);
  });

  it('stops the sources when the stream is destroyed', async () => {
    const onCancel = vi.fn();
    const { stream: source } = createLiveStream<number>({ onCancel });
    const stream = toNodeStream((sink) => toJSONStream({ source }, sink));
    stream.resume();
    await new Promise((resolve) => setTimeout(resolve, 10));
    stream.destroy();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(onCancel).toHaveBeenCalled();
  });
});
