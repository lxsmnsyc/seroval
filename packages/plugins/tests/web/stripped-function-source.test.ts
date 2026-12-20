/// <reference types="node" />
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

// https://github.com/lxsmnsyc/seroval/issues/416
//
// Same setup as seroval's stripped-function-source.test.ts. Some
// ahead-of-time compilers drop function source, for example Bun with
// `--no-compile-function-source`, and `Function.prototype.toString()` then
// returns a body of `{ [native code] }`. The `AbortSignal`, `FormData` and
// `ReadableStream` plugins embed function source in the JavaScript output, so
// the build must ship that source for this case.
//
// Each case runs the built packages in a new Node process. The process
// replaces `Function.prototype.toString` before they load, because they read
// function source when their modules load.

// oxlint-disable-next-line typescript/strict-void-return -- promisify wraps the callback form of execFile.
const execFileAsync = promisify(execFile);
const packageDir = fileURLToPath(new URL('../..', import.meta.url));

const FORMS = {
  arrow: '() => { [native code] }',
  function: 'function () { [native code] }',
  // An empty form keeps the source.
  intact: '',
};

// Runs in the child process. Prints one JSON object with each payload's
// decoded value, or the error it threw.
const SCRIPT = `
// The cross reference header reads \`self\`, which Node does not define.
globalThis.self = globalThis;
const STRIPPED = process.env.STRIPPED;
if (STRIPPED) {
  Function.prototype.toString = function () {
    return STRIPPED;
  };
}

const seroval = await import(process.env.SEROVAL);
const web = await import(process.env.ENTRY);

function collectStream(value) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    seroval.crossSerializeStream(value, {
      refs: new Map(),
      plugins: [web.AbortSignalPlugin],
      onSerialize(data) {
        chunks.push(data);
      },
      onDone() {
        resolve(chunks);
      },
      onError: reject,
    });
  });
}

// The first chunk is the value. Later chunks settle it.
function evaluate(code, updates = []) {
  return new Function(
    seroval.getCrossReferenceHeader() + ';const v=' + code + ';' + updates.join(';') + ';return v',
  )();
}

// A payload that cannot settle fails the case instead of hanging the process.
function withTimeout(promise) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error('timed out')), 1000);
    }),
  ]);
}

// Text only the unminified source of each plugin's factory has. The
// fallback is minified, so it renames these locals.
const LIVE = {
  readableStream: 'controller.enqueue(value)',
  formData: 'f.append(t[0], t[1])',
  abortSignal: 'controller.abort(',
};
const live = {};

async function readStream(stream) {
  const values = [];
  for await (const value of stream) {
    values.push(value);
  }
  return values;
}

const cases = {
  readableStream: async () => {
    const output = await seroval.serializeAsync(
      new ReadableStream({
        start(controller) {
          controller.enqueue('foo');
          controller.enqueue('bar');
          controller.close();
        },
      }),
      { plugins: [web.ReadableStreamPlugin] },
    );
    live.readableStream = output.includes(LIVE.readableStream);
    return readStream(evaluate(output));
  },
  formData: async () => {
    const formData = new FormData();
    formData.append('hello', 'world');
    const output = await seroval.serializeAsync(formData, { plugins: [web.FormDataPlugin] });
    live.formData = output.includes(LIVE.formData);
    return [...evaluate(output).entries()];
  },
  abortSignal: async () => {
    const controller = new AbortController();
    const chunks = collectStream(controller.signal);
    controller.abort('aborted!');
    const [code, ...updates] = await chunks;
    live.abortSignal = [code, ...updates].join(';').includes(LIVE.abortSignal);
    const signal = evaluate(code, updates);
    await new Promise((resolve) => {
      setTimeout(resolve);
    });
    return { aborted: signal.aborted, reason: signal.reason };
  },
};

const results = {};
for (const [name, run] of Object.entries(cases)) {
  try {
    results[name] = { value: await withTimeout(run()) };
  } catch (error) {
    results[name] = { error: String(error) };
  }
}
results.live = live;
console.log(JSON.stringify(results));
`;

async function runStripped(entry: string, stripped: string): Promise<unknown> {
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', SCRIPT], {
    cwd: packageDir,
    env: {
      ...process.env,
      ENTRY: new URL(entry, new URL('../../', import.meta.url)).href,
      // Load the same format of seroval as the plugins, so they share its classes.
      SEROVAL: new URL(
        `../../../seroval/dist/${entry.includes('/dev/') ? 'dev/' : ''}index.${entry.endsWith('.cjs') ? 'cjs' : 'js'}`,
        import.meta.url,
      ).href,
      STRIPPED: stripped,
    },
  });
  return JSON.parse(stdout);
}

const EXPECTED: Record<string, unknown> = {
  readableStream: { value: ['foo', 'bar'] },
  formData: { value: [['hello', 'world']] },
  abortSignal: { value: { aborted: true, reason: 'aborted!' } },
};

describe('plugin output when function source is stripped', () => {
  for (const entry of ['dist/web.js', 'dist/dev/web.js', 'dist/web.cjs', 'dist/dev/web.cjs']) {
    for (const [form, stripped] of Object.entries(FORMS)) {
      it(`${entry}, ${form} form`, async () => {
        // With intact source, each plugin's output must use it.
        const used = !stripped;
        expect(await runStripped(entry, stripped)).toEqual({
          ...EXPECTED,
          live: { readableStream: used, formData: used, abortSignal: used },
        });
      });
    }
  }
});
