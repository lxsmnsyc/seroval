import { createLiveStream } from 'seroval';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Message, Reader } from '../src';
import {
  createJSONReader,
  createJSONWriter,
  createJSReader,
  SerovalTransportError,
  toJSONStream,
  toJSStream,
} from '../src';
import { fromResponse, fromWebStream, toWebStream } from '../src/web';

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** A stream that sends `bytes` in pieces of `size` bytes. */
function fromBytes(bytes: Uint8Array, size = bytes.length): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + size));
      offset += size;
    },
  });
}

/** The bytes of the first frame of `bytes`. */
function firstFrame(bytes: Uint8Array): Uint8Array {
  const size = Number.parseInt(new TextDecoder().decode(bytes.subarray(3, 11)), 16);
  return bytes.subarray(0, 12 + size);
}

function frame(data: string): Uint8Array {
  const encoded = new TextEncoder().encode(data);
  const header = `;0x${encoded.length.toString(16).padStart(8, '0')};`;
  const bytes = new Uint8Array(12 + encoded.length);
  bytes.set(new TextEncoder().encode(header));
  bytes.set(encoded, 12);
  return bytes;
}

/** Sends each message through `structuredClone`, as `postMessage` does. */
function pipeTo(reader: Reader): (message: Message) => void {
  return (message) => reader.push(structuredClone(message));
}

describe('JSON messages', () => {
  it('sends each message as an array tagged with its key', () => {
    const messages: Message[] = [];
    toJSONStream('abc', { send: (message) => void messages.push(message) });
    expect(messages).toEqual([
      [0, '0', { t: 1, s: 'abc' }],
      [1, '0'],
    ]);
  });

  it('cancels one value on the writer, which stops its sources', async () => {
    const onCancel = vi.fn();
    const { stream } = createLiveStream<number>({ onCancel });
    const reader = createJSONReader();
    const writer = createJSONWriter({ send: pipeTo(reader) });
    writer.write('live', { stream, later: new Promise(() => {}) });
    writer.write('other', Promise.resolve('kept'));
    const live = await reader.get<{ later: Promise<never> }>('live');
    writer.cancel('live');
    expect(onCancel).toHaveBeenCalled();
    await expect(live.later).rejects.toBeInstanceOf(SerovalTransportError);
    await expect(await reader.get('other')).toBe('kept');
  });

  it('fails every open value when the writer closes', async () => {
    const onDone = vi.fn();
    const reader = createJSONReader();
    const writer = createJSONWriter({ send: pipeTo(reader), onDone });
    writer.write('a', { later: new Promise(() => {}) });
    const a = await reader.get<{ later: Promise<never> }>('a');
    writer.close();
    expect(onDone).toHaveBeenCalledTimes(1);
    await expect(a.later).rejects.toBeInstanceOf(SerovalTransportError);
  });

  it('holds back the next message while send waits', async () => {
    const { stream, producer } = createLiveStream<string>();
    let delivered = 0;
    const producing = (async () => {
      for (let i = 0; i < 20; i++) {
        await producer.write('x');
        delivered++;
      }
    })().catch(() => {});
    const writer = toJSONStream({ stream }, { send: () => new Promise<void>(() => {}) });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(delivered).toBeLessThan(5);
    writer.close();
    await producing;
  });

  it('does not cause unhandled rejections for ignored values', async () => {
    const onUnhandled = vi.fn();
    process.on('unhandledRejection', onUnhandled);
    try {
      const reader = createJSONReader();
      const writer = createJSONWriter({ send: pipeTo(reader) });
      writer.write('a', { failed: Promise.reject(new Error('ignored')) });
      writer.write('b', { fn: Symbol('local') });
      writer.write('c', { later: new Promise(() => {}) });
      reader.get('never');
      await new Promise((resolve) => setTimeout(resolve, 0));
      reader.end();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(onUnhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('Writer signal', () => {
  it('closes the writer when the signal aborts', async () => {
    const controller = new AbortController();
    const reader = createJSONReader();
    const onDone = vi.fn();
    const writer = createJSONWriter({ send: pipeTo(reader), onDone, signal: controller.signal });
    writer.write('a', { later: new Promise(() => {}) });
    const value = await reader.get<{ later: Promise<unknown> }>('a');
    controller.abort(new Error('stop'));
    expect(onDone).toHaveBeenCalledOnce();
    await expect(value.later).rejects.toThrow(SerovalTransportError);
    await expect(reader.settled('a')).rejects.toThrow(SerovalTransportError);
  });
});

describe('Reader memory', () => {
  it('keeps no state for 10,000 sequential values', async () => {
    const reader = createJSONReader();
    const onDone = vi.fn();
    const writer = createJSONWriter({ send: pipeTo(reader), onDone });
    for (let i = 0; i < 10_000; i++) {
      const key = writer.push({ i, later: Promise.resolve(i) });
      const value = reader.get<{ i: number; later: Promise<number> }>(key);
      const settled = reader.settled(key);
      expect((await value).i).toBe(i);
      await settled;
      expect(reader.size).toBe(0);
    }
    writer.flush();
    // The writer finishes only once it holds no value that is still sending.
    expect(onDone).toHaveBeenCalledOnce();
  });

  it('applies maxKeys to the JS reader', () => {
    const reader = createJSReader({ scopeId: 'max-keys', maxKeys: 1 });
    reader.push([0, 'a', '1']);
    expect(() => {
      reader.push([0, 'b', '1']);
    }).toThrow(SerovalTransportError);
    reader.end();
  });
});

describe('Web Streams', () => {
  function toBody(value: unknown, highWaterMark?: number): ReadableStream<Uint8Array> {
    return toWebStream((sink) => toJSONStream(value, sink), { highWaterMark });
  }

  it('holds back frames while the stream is not read', async () => {
    const { stream, producer } = createLiveStream<string>();
    let delivered = 0;
    const producing = (async () => {
      for (let i = 0; i < 20; i++) {
        await producer.write('x'.repeat(100));
        delivered++;
      }
    })().catch(() => {});
    const body = toBody({ stream }, 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(delivered).toBeLessThan(5);
    await body.cancel();
    await producing;
  });

  it('holds back every value while the stream is not read', async () => {
    const counts = [0, 0];
    const live = [createLiveStream<string>(), createLiveStream<string>()];
    const producing = live.map(({ producer }, index) =>
      (async () => {
        for (let i = 0; i < 20; i++) {
          await producer.write('x'.repeat(100));
          counts[index]++;
        }
      })().catch(() => {}),
    );
    const body = toWebStream(
      (sink) => {
        const writer = createJSONWriter(sink);
        writer.write('a', live[0].stream);
        writer.write('b', live[1].stream);
        return writer;
      },
      { highWaterMark: 1 },
    );
    const bodyReader = body.getReader();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(counts[0]).toBeLessThan(5);
    expect(counts[1]).toBeLessThan(5);
    // Reading lets both values go on.
    for (let i = 0; i < 20; i++) {
      await bodyReader.read();
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(counts[0]).toBeGreaterThan(1);
    expect(counts[1]).toBeGreaterThan(1);
    await bodyReader.cancel();
    await Promise.all(producing);
  });

  it('stops the sources when the stream is cancelled', async () => {
    const onCancel = vi.fn();
    const { stream } = createLiveStream<number>({ onCancel });
    const reader = toBody({ stream }).getReader();
    await reader.read();
    await reader.cancel();
    expect(onCancel).toHaveBeenCalled();
  });

  it('frames each message with a length prefix', async () => {
    const bytes = await collect(toBody('abc'));
    const data = new TextDecoder().decode(firstFrame(bytes).subarray(12));
    expect(firstFrame(bytes)).toEqual(frame(data));
    expect(JSON.parse(data)).toEqual([0, '0', { t: 1, s: 'abc' }]);
  });
});

describe('Responses', () => {
  it('fails the reader on an error status', async () => {
    const reader = createJSONReader();
    const onError = vi.fn();
    await fromResponse(new Response('<html>', { status: 500 }), reader, { onError });
    await expect(reader.get('user')).rejects.toThrow('status 500');
    expect(onError).toHaveBeenCalledWith(expect.any(SerovalTransportError));
  });

  it('fails the reader on a response without a body', async () => {
    const reader = createJSONReader();
    await fromResponse(new Response(null), reader);
    await expect(reader.get('user')).rejects.toThrow('no body');
  });
});

describe('JS messages', () => {
  // The messages declare `$R` on `self`, which Node does not define.
  beforeAll(() => {
    (globalThis as { self?: unknown }).self = globalThis;
  });
  afterAll(() => {
    delete (globalThis as { self?: unknown }).self;
  });

  it('fails pending values and releases the scope when the stream ends early', async () => {
    const bytes = await collect(
      toWebStream((sink) =>
        toJSStream({ later: Promise.resolve(1) }, { ...sink, scopeId: 'early-end' }),
      ),
    );
    const reader = createJSReader({ scopeId: 'early-end' });
    void fromWebStream(fromBytes(firstFrame(bytes)), reader);
    const value = await reader.get<{ later: Promise<number> }>('0');
    await expect(value.later).rejects.toBeInstanceOf(SerovalTransportError);
    const scopes = (globalThis as { $R?: Record<string, unknown> }).$R;
    expect(scopes?.['early-end']).toBeUndefined();
  });
});
