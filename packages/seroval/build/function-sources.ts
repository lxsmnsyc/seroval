import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { Rolldown } from 'tsdown';

// The JavaScript output reads the source of some functions with `toString()`,
// such as those in `src/core/constructors.ts`. Some ahead-of-time compilers
// drop function source, so this plugin passes each function's source to
// `getFunctionSource` as a fallback. `seroval-plugins` uses it too.
// https://github.com/lxsmnsyc/seroval/issues/416

// A call that names one function, formatted on one line or several.
const CALL = /\bgetFunctionSource\(\s*(\w+)\s*,?\s*\)/g;
// Every mention: the declaration and each call.
const MENTION = /\bgetFunctionSource\(/g;

// The fallback must not use syntax newer than what the constructors already
// avoid by hand, such as `?.` and `??`, so the minifier cannot add it.
const TARGET = 'es2015';

async function readFunctionSources(file: string): Promise<Map<string, string>> {
  // Compile and minify the module, load it, and read each export's source.
  const result = await build({
    entryPoints: [file],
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
    throw new Error(`Could not load ${file}`);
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

// `url` is the file URL of the module that calls `getFunctionSource`. Each
// call must name a function that the module exports.
// oxlint-disable-next-line import/prefer-default-export -- named like the other helpers.
export function createFunctionSourcesPlugin(url: URL): Rolldown.Plugin {
  const file = fileURLToPath(url);
  let sources: Promise<Map<string, string>> | undefined;
  return {
    name: 'seroval:function-sources',
    async transform(code, id) {
      if (id !== file) {
        return null;
      }
      sources ??= readFunctionSources(file);
      const resolved = await sources;
      let count = 0;
      const output = code.replace(CALL, (_, name: string) => {
        const source = resolved.get(name);
        if (source === undefined) {
          throw new Error(`No exported function named ${name} in ${file}`);
        }
        count++;
        return 'getFunctionSource(' + name + ',' + JSON.stringify(source) + ')';
      });
      // Each call must get its fallback, so a call the pattern misses fails
      // the build.
      const mentions = code.match(MENTION)?.length ?? 0;
      if (count === 0 || count !== mentions - 1) {
        throw new Error(`Expected every getFunctionSource call in ${file} to name one function`);
      }
      return { code: output, map: null };
    },
  };
}
