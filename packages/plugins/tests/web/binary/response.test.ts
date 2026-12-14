import { describe, expect, it } from 'vitest';
import ResponsePlugin from '../../../web/response';
import { startDeserialize, startSerialize } from './utils';

const PLUGINS = [ResponsePlugin];

describe('binary Response', () => {
  it('streams the body as it arrives', async () => {
    let push!: (chunk: string) => void;
    let stop!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        push = (chunk) => controller.enqueue(encoder.encode(chunk));
        stop = () => controller.close();
      },
    });

    const handle = startSerialize(new Response(body), PLUGINS);
    const result = await startDeserialize<Response>(handle.transport, PLUGINS);
    const reader = result.value.body?.getReader();
    expect(reader).toBeDefined();

    push('first');
    const first = await reader?.read();
    expect(new TextDecoder().decode(first?.value)).toBe('first');

    stop();
    expect((await reader?.read())?.done).toBe(true);
    await handle.done;
  });
});
