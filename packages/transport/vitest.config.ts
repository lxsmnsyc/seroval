import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The frame decoder test checks that consumed chunks can be collected.
    execArgv: ['--expose-gc'],
  },
});
