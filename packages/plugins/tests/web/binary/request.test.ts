import { describe, expect, it } from 'vitest';
import RequestPlugin from '../../../web/request';
import { roundtrip } from './utils';

const PLUGINS = [RequestPlugin];
const EXAMPLE_URL = 'http://localhost:3000/';

describe('binary Request', () => {
  it('streams a request body as it arrives', async () => {
    let push!: (chunk: string) => void;
    let stop!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        push = (chunk) => controller.enqueue(encoder.encode(chunk));
        stop = () => controller.close();
      },
    });
    const source = new Request(EXAMPLE_URL, {
      method: 'POST',
      body,
      duplex: 'half',
    } as RequestInit);

    const { value } = await roundtrip<Request>(source, PLUGINS);
    const reader = value.body?.getReader();
    push('chunk');
    const first = await reader?.read();
    expect(new TextDecoder().decode(first?.value)).toBe('chunk');
    stop();
    expect((await reader?.read())?.done).toBe(true);
  });
});
