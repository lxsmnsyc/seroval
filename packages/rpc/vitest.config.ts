import { defineConfig } from 'vitest/config';

// The same tests run once for each message format.
export default defineConfig({
  test: {
    projects: [
      {
        extends: true,
        test: { name: 'json', include: ['test/**/*.test.ts'], env: { RPC_FORMAT: 'json' } },
      },
      {
        extends: true,
        test: {
          name: 'binary',
          include: ['test/**/*.test.ts'],
          // The example makes its own JSON endpoints in a worker, so it does not
          // read RPC_FORMAT and a second run would test nothing new.
          exclude: ['test/example/**'],
          env: { RPC_FORMAT: 'binary' },
        },
      },
    ],
  },
});
