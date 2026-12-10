import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    {
      // The property tests reuse the value generator of `packages/seroval`,
      // which imports the sources of seroval. The transport reads the built
      // `seroval`, and `createReference` keeps its registry in each copy. So
      // the generator reads the built `seroval` too.
      name: 'seroval-test-helpers',
      enforce: 'pre',
      async resolveId(source, importer) {
        if (source === '../../src' && importer?.includes('/seroval/test/properties/')) {
          const resolved = await this.resolve('seroval', join(import.meta.dirname, 'test/x.ts'), {
            skipSelf: true,
          });
          return resolved?.id;
        }
        return undefined;
      },
    },
  ],
  test: {
    // The frame decoder test checks that consumed chunks can be collected.
    execArgv: ['--expose-gc'],
    // A property makes hundreds of runs, which takes longer than the default
    // timeout on a busy machine.
    testTimeout: 30_000,
  },
});
