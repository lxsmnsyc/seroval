import { describe, expect, it } from 'vitest';
import ReadableStreamPlugin from '../../../web/readable-stream';
import { startDeserialize, startSerialize } from './utils';

const PLUGINS = [ReadableStreamPlugin];

describe('binary ReadableStream', () => {
  it('forwards chunks as the source produces them', async () => {
    let push!: (value: string) => void;
    let stop!: () => void;
    const source = new ReadableStream<string>({
      start(controller) {
        push = (value) => controller.enqueue(value);
        stop = () => controller.close();
      },
    });

    const handle = startSerialize(source, PLUGINS);
    const result = await startDeserialize<ReadableStream<string>>(handle.transport, PLUGINS);
    const reader = result.value.getReader();

    push('first');
    expect(await reader.read()).toEqual({ done: false, value: 'first' });

    push('second');
    expect(await reader.read()).toEqual({ done: false, value: 'second' });

    stop();
    expect(await reader.read()).toEqual({ done: true, value: undefined });
    await handle.done;
  });

  it('propagates an errored source', async () => {
    let fail!: (error: unknown) => void;
    const source = new ReadableStream<string>({
      start(controller) {
        controller.enqueue('before');
        fail = (error) => controller.error(error);
      },
    });

    const handle = startSerialize(source, PLUGINS);
    const result = await startDeserialize<ReadableStream<string>>(handle.transport, PLUGINS);
    const reader = result.value.getReader();
    expect(await reader.read()).toEqual({ done: false, value: 'before' });

    fail(new Error('stream failed'));
    await expect(reader.read()).rejects.toThrow('stream failed');
    await handle.done;
  });
});
