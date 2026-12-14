import { defineConfig } from 'vitest/config';

// `npx vitest run` runs the property tests in `tests/properties` with a few
// hundred runs each. `pnpm fuzz` runs them longer to search for new failures.
// Set `FUZZ_RUNS` to change the number of runs. The timeout stays finite so a
// run that never settles fails instead of hanging.
export default defineConfig({
  test: {
    include: ['tests/properties/**/*.test.ts'],
    testTimeout: 20 * 60 * 1000,
    env: {
      FUZZ_RUNS: process.env.FUZZ_RUNS ?? '5000',
    },
  },
});
