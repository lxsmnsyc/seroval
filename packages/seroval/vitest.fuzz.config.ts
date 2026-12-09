import { defineConfig } from 'vitest/config';

// `pnpm test` runs the property tests in `test/properties` with a few hundred
// runs each. `pnpm fuzz` runs them longer, with no timeout, to search for new
// failures. Set `FUZZ_RUNS` to change the number of runs.
export default defineConfig({
  test: {
    include: ['test/properties/**/*.test.ts'],
    testTimeout: 0,
    env: {
      FUZZ_RUNS: process.env.FUZZ_RUNS ?? '5000',
    },
  },
});
