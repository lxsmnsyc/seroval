/* oxlint-disable typescript/require-await -- the generator has no await. */
import { readFileSync } from 'node:fs';
import { createBinaryWriter } from '@seroval/transport/binary';
import type { Message } from '@seroval/transport';
import { describe, expect, it } from 'vitest';
import { binaryFormat } from '../../src/binary';
import { settle } from '../streaming/pair';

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

describe('the entry points', () => {
  it('keeps the binary modules out of the main entry', () => {
    for (const file of ['dist/index.js', 'dist/index.cjs']) {
      const code = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
      expect(code).not.toMatch(/seroval\/binary|transport\/binary/);
    }
  });
});
