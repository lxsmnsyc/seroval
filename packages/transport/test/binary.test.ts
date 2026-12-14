import { createLiveStream } from 'seroval';
import { describe, expect, it, vi } from 'vitest';
import type { Message, Reader } from '../src/binary';
import {
  createBinaryReader,
  createBinaryWriter,
  SerovalTransportError,
  toBinaryStream,
} from '../src/binary';
import { toNodeStream } from '../src/node';
import { fromResponse, toResponse, toWebStream } from '../src/web';

/** Sends each message through `structuredClone`, as `postMessage` does. */
function pipeTo(reader: Pick<Reader, 'push'>): (message: Message) => void {
  return (message) => reader.push(structuredClone(message));
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('binary messages', () => {
  it('sends each message with bytes as its data', () => {
    const messages: Message[] = [];
    toBinaryStream('abc', { send: (message) => void messages.push(message) });
    expect(messages.length).toBe(2);
    expect(messages[0][0]).toBe(0);
    expect(messages[0][1]).toBe('0');
    expect(messages[0][2]).toBeInstanceOf(Uint8Array);
    expect(messages[1]).toEqual([1, '0']);
  });

  it('fails a value it cannot serialize and reports the error', async () => {
    const onError = vi.fn();
    const reader = createBinaryReader();
    const writer = createBinaryWriter({ send: pipeTo(reader), onError });
    writer.write('bad', { fn: Symbol('local') });
    writer.write('good', 1);
    await expect(reader.get('bad')).rejects.toBeInstanceOf(SerovalTransportError);
    await expect(reader.get('good')).resolves.toBe(1);
    expect(onError).toHaveBeenCalledWith(expect.anything(), 'bad');
  });

  it('cancels one value on the writer, which stops its sources', async () => {
    const onCancel = vi.fn();
    const { stream } = createLiveStream<number>({ onCancel });
    const reader = createBinaryReader();
    const writer = createBinaryWriter({ send: pipeTo(reader) });
    writer.write('live', { stream, later: new Promise(() => {}) });
    writer.write('other', Promise.resolve('kept'));
    const live = await reader.get<{ later: Promise<never> }>('live');
    writer.cancel('live');
    expect(onCancel).toHaveBeenCalled();
    await expect(live.later).rejects.toBeInstanceOf(SerovalTransportError);
    await expect(reader.settled('live')).rejects.toBeInstanceOf(SerovalTransportError);
    expect(await reader.get('other')).toBe('kept');
  });

  it('fails settled when the reader ends while it decodes', async () => {
    const reader = createBinaryReader();
    const messages: Message[] = [];
    toBinaryStream({ name: 'Ada' }, { send: (message) => void messages.push(message) });
    const settled = reader.settled('0');
    for (const message of messages) {
      reader.push(message);
    }
    // The DONE message arrived, but the deserializer has not run yet.
    const reason = new Error('gone');
    reader.end(reason);
    await expect(settled).rejects.toBe(reason);
  });

  it('refuses data that is not bytes', () => {
    const reader = createBinaryReader();
    expect(() => reader.push([0, 'a', { t: 1, s: 'x' }])).toThrow(SerovalTransportError);
  });

  it('cancels a value that the writer settled while it still decodes', async () => {
    const reader = createBinaryReader();
    const messages: Message[] = [];
    toBinaryStream({ name: 'Ada' }, { send: (message) => void messages.push(message) });
    const value = reader.get('0');
    const settled = reader.settled('0');
    for (const message of messages) {
      reader.push(message);
    }
    const reason = new Error('stop');
    reader.cancel('0', reason);
    await expect(settled).rejects.toBe(reason);
    await expect(value).rejects.toBe(reason);
    expect(reader.size).toBe(0);
  });

  it('refuses a message for a key it still decodes', () => {
    const reader = createBinaryReader();
    const messages: Message[] = [];
    toBinaryStream('abc', { send: (message) => void messages.push(message) });
    for (const message of messages) {
      reader.push(message);
    }
    expect(() => reader.push(messages[0])).toThrow(SerovalTransportError);
  });

  it('applies the deserializer limits', async () => {
    const reader = createBinaryReader({ maxArrayBufferLength: 4 });
    const writer = createBinaryWriter({ send: pipeTo(reader) });
    writer.write('a', new Uint8Array(16));
    await expect(reader.get('a')).rejects.toBeInstanceOf(Error);
  });

  it('keeps no state for 1,000 sequential values', async () => {
    const reader = createBinaryReader();
    const writer = createBinaryWriter({ send: pipeTo(reader) });
    for (let i = 0; i < 1000; i++) {
      const key = writer.push({ i });
      const value = reader.get<{ i: number }>(key);
      await reader.settled(key);
      expect((await value).i).toBe(i);
    }
    expect(reader.size).toBe(0);
  });

  it('does not cause unhandled rejections for ignored values', async () => {
    const onUnhandled = vi.fn();
    process.on('unhandledRejection', onUnhandled);
    try {
      const reader = createBinaryReader();
      const writer = createBinaryWriter({ send: pipeTo(reader) });
      writer.write('a', { failed: Promise.reject(new Error('ignored')) });
      writer.write('b', { fn: Symbol('local') });
      writer.write('c', { later: new Promise(() => {}) });
      reader.push([0, 'd', new Uint8Array([2, 1])]);
      reader.push([1, 'd']);
      reader.get('never');
      await tick();
      reader.end();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(onUnhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('binary responses and streams', () => {
  it('fails pending values and stops the writer when the reading stops', async () => {
    const onCancel = vi.fn();
    const { stream: live } = createLiveStream<number>({ onCancel });
    const response = toResponse((sink) =>
      toBinaryStream({ live, later: new Promise(() => {}) }, sink),
    );
    const reader = createBinaryReader();
    const controller = new AbortController();
    const reading = fromResponse(response, reader, { signal: controller.signal });
    const value = await reader.get<{ later: Promise<never> }>('0');
    // Stop reading, as a client that goes away does.
    const reason = new Error('gone');
    controller.abort(reason);
    await expect(value.later).rejects.toBe(reason);
    await reading;
    // Cancelling the body closes the writer, which stops its sources.
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalled());
  });

  it('stops the sources when the web stream is cancelled', async () => {
    const onCancel = vi.fn();
    const { stream: live } = createLiveStream<number>({ onCancel });
    const stream = toWebStream((sink) => toBinaryStream({ live }, sink));
    await stream.cancel(new Error('gone'));
    expect(onCancel).toHaveBeenCalled();
  });

  it('stops the sources when the Node stream is destroyed', () => {
    const onCancel = vi.fn();
    const { stream: live } = createLiveStream<number>({ onCancel });
    const stream = toNodeStream((sink) => toBinaryStream({ live }, sink));
    stream.destroy();
    expect(onCancel).toHaveBeenCalled();
  });
});
