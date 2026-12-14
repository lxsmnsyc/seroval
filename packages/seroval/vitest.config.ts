import { defineConfig } from 'vitest/config';

// The property tests make a few hundred runs each, which takes longer than the
// default timeout on a busy machine.
export default defineConfig({
  test: {
    testTimeout: 30_000,
  },
});
