import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { Rolldown } from 'tsdown';

// The JavaScript output reads the source of the functions in
// `src/core/constructors.ts` with `toString()` when seroval loads. Some
// ahead-of-time compilers drop function source, so this plugin passes each
// function's source to `getFunctionSource` as a fallback.
// https://github.com/lxsmnsyc/seroval/issues/416

const CONSTRUCTORS = fileURLToPath(new URL('../src/core/constructors.ts', import.meta.url));

// A call that names one function, formatted on one line or several.
const CALL = /\bgetFunctionSource\(\s*(\w+)\s*,?\s*\)/g;
// Every mention: the declaration and each call.
const MENTION = /\bgetFunctionSource\(/g;

// The fallback must not use syntax newer than what the constructors already
// avoid by hand, such as `?.` and `??`, so the minifier cannot add it.
const TARGET = 'es2015';

async function readFunctionSources(): Promise<Map<string, string>> {
  // Compile and minify the module, load it, and read each export's source.
  const result = await build({
    entryPoints: [CONSTRUCTORS],
    bundle: true,
    format: 'esm',
    minify: true,
    target: TARGET,
    write: false,
  });
  const code = result.outputFiles[0].text;
  const exports: unknown = await import(
    'data:text/javascript;base64,' + Buffer.from(code).toString('base64')
  );
  if (typeof exports !== 'object' || exports === null) {
    throw new Error(`Could not load ${CONSTRUCTORS}`);
  }
  const sources = new Map<string, string>();
  for (const name of Object.keys(exports)) {
    const value: unknown = Reflect.get(exports, name);
    if (typeof value === 'function') {
      sources.set(name, Function.prototype.toString.call(value));
    }
  }
  return sources;
}

// oxlint-disable-next-line import/prefer-default-export -- named like the other helpers.
export function createFunctionSourcesPlugin(): Rolldown.Plugin {
  let sources: Promise<Map<string, string>> | undefined;
  return {
    name: 'seroval:function-sources',
    async transform(code, id) {
      if (id !== CONSTRUCTORS) {
        return null;
      }
      sources ??= readFunctionSources();
      const resolved = await sources;
      let count = 0;
      const output = code.replace(CALL, (_, name: string) => {
        const source = resolved.get(name);
        if (source === undefined) {
          throw new Error(`No exported function named ${name} in ${CONSTRUCTORS}`);
        }
        count++;
        return 'getFunctionSource(' + name + ',' + JSON.stringify(source) + ')';
      });
      // Each call must get its fallback, so a call the pattern misses fails
      // the build.
      const mentions = code.match(MENTION)?.length ?? 0;
      if (count === 0 || count !== mentions - 1) {
        throw new Error(
          `Expected every getFunctionSource call in ${CONSTRUCTORS} to name one function`,
        );
      }
      return { code: output, map: null };
    },
  };
}
