import { defineConfig } from 'tsdown';
import { createFunctionSourcesPlugin } from './build/function-sources.ts';

// Each entry point is built in one pass, so code that two entry points use
// goes into a shared chunk. Then `seroval`, `seroval/read`, `seroval/write`
// and `seroval/shared` load the same `Stream`, `Sequence` and error classes,
// and bundlers can split reading from writing.
// One plugin for both builds, so the sources are read once.
const functionSources = createFunctionSourcesPlugin(
  new URL('./src/core/constructors.ts', import.meta.url),
);

const entry = {
  index: 'src/index.ts',
  read: 'src/read.ts',
  write: 'src/write.ts',
  shared: 'src/shared.ts',
  binary: 'src/binary/index.ts',
  validator: 'src/core/validator.ts',
};

export default defineConfig([
  {
    entry,
    platform: 'neutral',
    target: 'es2020',
    plugins: [functionSources],
    dts: true,
    outDir: './dist/dev',
    format: ['esm', 'cjs'],
    env: {
      PROD: false,
    },
  },
  {
    entry,
    platform: 'neutral',
    target: 'es2020',
    plugins: [functionSources],
    dts: true,

    format: ['esm', 'cjs'],
    env: {
      PROD: true,
    },
  },
]);
