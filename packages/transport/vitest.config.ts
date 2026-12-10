import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The frame decoder test checks that consumed chunks can be collected.
    execArgv: ['--expose-gc'],
    // A property makes hundreds of runs, which takes longer than the default
    // timeout on a busy machine.
    testTimeout: 30_000,
  },
});
