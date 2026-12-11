import { test } from 'vitest';
import { fromJSON, toJSON } from '../src';

const options = {
  time: 1000,
  iterations: 10,
  warmupTime: 200,
  warmupIterations: 2,
};

for (const length of [0, 64, 381, 384, 1024, 64 * 1024, 512 * 1024]) {
  const value = Uint8Array.from({ length }, (_, i) => i % 256).buffer;
  const json = toJSON(value);
  test(`${length} bytes`, async ({ bench }) => {
    await bench('fromJSON', () => fromJSON(json)).run(options);
  }, 30_000);
}
