import { fileURLToPath } from 'node:url';
import { defineConfig } from 'tsdown';
import { createFunctionSourcesPlugin } from '../seroval/build/function-sources.ts';

// One plugin for both builds, so the sources are read once.
const functionSources = createFunctionSourcesPlugin(new URL('./web/factories.ts', import.meta.url));

const webEntry = fileURLToPath(new URL('./web', import.meta.url));

export default defineConfig([
  {
    entry: [
      'index.ts',
      {
        web: 'web/index.ts',
      },
    ],
    platform: 'neutral',
    target: 'es2020',
    plugins: [functionSources],
    dts: true,
    // The tests are not part of the build. Their imports would make the
    // declaration build write files next to the core's sources.
    tsconfig: './tsconfig.build.json',
    outDir: './dist/dev',
    format: ['esm', 'cjs'],
    inputOptions(options, format) {
      if (format === 'es') {
        options.external = ['./web'];
      }
    },
    outputOptions(options, format) {
      if (format === 'es') {
        options.paths = { [webEntry]: './web.js' };
      }
    },
    env: {
      PROD: false,
    },
  },
  {
    entry: [
      'index.ts',
      {
        web: 'web/index.ts',
      },
    ],
    platform: 'neutral',
    target: 'es2020',
    plugins: [functionSources],
    dts: true,
    // The tests are not part of the build. Their imports would make the
    // declaration build write files next to the core's sources.
    tsconfig: './tsconfig.build.json',

    format: ['esm', 'cjs'],
    inputOptions(options, format) {
      if (format === 'es') {
        options.external = ['./web'];
      }
    },
    outputOptions(options, format) {
      if (format === 'es') {
        options.paths = { [webEntry]: './web.js' };
      }
    },
    env: {
      PROD: true,
    },
  },
]);
