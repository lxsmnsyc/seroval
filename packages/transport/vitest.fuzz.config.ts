import { mergeConfig } from 'vitest/config';
import config from './vitest.config.ts';

// `npx vitest run` runs the property tests in `test/properties` with a few
// hundred runs each. `pnpm fuzz` runs them longer to search for new failures.
// Set `FUZZ_RUNS` to change the number of runs. The timeout stays finite so a
// run that never settles fails instead of hanging.
export default mergeConfig(config, {
  test: {
    include: ['test/properties/**/*.test.ts'],
    testTimeout: 20 * 60 * 1000,
    env: {
      FUZZ_RUNS: process.env.FUZZ_RUNS ?? '5000',
    },
  },
});
