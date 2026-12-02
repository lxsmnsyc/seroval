/* oxlint-disable typescript/require-await -- the generator has no await. */
import { existsSync, readFileSync } from 'node:fs';
import { createBinaryWriter } from '@seroval/transport/binary';
import type { Message } from '@seroval/transport';
import { describe, expect, it } from 'vitest';
import { binaryFormat } from '../../src/binary';
import { RpcTransportError, createChannel, createEndpoint } from '../../src/index';
import type { Port } from '../../src/index';
import { createPair, settle } from '../streaming/pair';

describe('binaryFormat.isStreamItem', () => {
  it('is true for the chunks of stream items and false for the rest', async () => {
    const messages: Message<Uint8Array>[] = [];
    const writer = createBinaryWriter({
      send(message) {
        messages.push(message);
      },
    });
    const source = {
      async *[Symbol.asyncIterator]() {
        yield 1;
        yield 'two';
        yield { three: 3 };
      },
    };
    writer.push({ items: source, later: Promise.resolve(5) });
    await settle();
    const flags = messages.map((message) => binaryFormat.isStreamItem(message));
    // The first chunk is the root. The rest are the promise and the items.
    expect(messages.length).toBeGreaterThanOrEqual(5);
    expect(flags[0]).toBe(false);
    expect(flags.filter(Boolean)).toHaveLength(3);
  });
});

// The test reads the build, so it waits for `pnpm build`.
const hasBuild = existsSync(new URL('../../dist/index.js', import.meta.url));

describe.skipIf(!hasBuild)('the entry points (needs `pnpm build` in packages/rpc)', () => {
  it('keeps the binary modules out of the main entry', () => {
    for (const file of ['dist/index.js', 'dist/index.cjs']) {
      const code = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
      expect(code).not.toMatch(/seroval\/binary|transport\/binary/);
    }
  });
});

describe('endpoints of different formats', () => {
  it('leave a call pending, since neither end detects the mismatch', async () => {
    const [jsonPort, binaryPort] = createPair();
    const json = createEndpoint(jsonPort);
    json.serve(createChannel({ ping: () => 'pong' }));
    const binary = createEndpoint(binaryPort, { format: binaryFormat });
    let state = 'pending';
    binary
      .connect<{ ping(): string }>()
      .run('ping')
      .then(
        () => {
          state = 'resolved';
        },
        () => {
          state = 'rejected';
        },
      );
    await settle();
    expect(state).toBe('pending');
    json.close();
    binary.close();
  });
});

describe('malformed bytes', () => {
  async function failWith(message: unknown): Promise<unknown> {
    let deliver: ((message: unknown) => void) | undefined;
    const port: Port = {
      send() {},
      onMessage(listener) {
        deliver = listener;
        return () => {};
      },
    };
    const endpoint = createEndpoint(port, { format: binaryFormat });
    const call = endpoint.connect<{ ping(): string }>().run('ping');
    deliver?.([3, 1, null, 16]);
    deliver?.(message);
    try {
      return await call;
    } catch (error) {
      return error;
    }
  }

  it('fails the endpoint when the bytes do not decode', async () => {
    const error = await failWith([0, '0', new Uint8Array([255, 255, 255, 255])]);
    expect(error).toBeInstanceOf(RpcTransportError);
  });

  it('fails the endpoint when the data is not bytes', async () => {
    const error = await failWith([0, '0', { t: 1 }]);
    expect(error).toBeInstanceOf(RpcTransportError);
  });
});
