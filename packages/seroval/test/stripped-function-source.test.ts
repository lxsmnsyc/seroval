import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

// https://github.com/lxsmnsyc/seroval/issues/416
//
// Some ahead-of-time compilers drop function source, for example Bun with
// `--no-compile-function-source`. `Function.prototype.toString()` then returns
// a body of `{ [native code] }`. The JavaScript output is built from that text,
// so the build must ship the source of every constructor for this case.
//
// Each case runs the built package in a new Node process. The process replaces
// `Function.prototype.toString` before seroval loads, because seroval reads
// function source when its modules load.

// oxlint-disable-next-line typescript/strict-void-return -- promisify wraps the callback form of execFile.
const execFileAsync = promisify(execFile);
const packageDir = fileURLToPath(new URL('..', import.meta.url));

const STRIPPED_FORMS = {
  arrow: '() => { [native code] }',
  function: 'function () { [native code] }',
};

// Runs in the child process. Prints one JSON object with each payload's
// decoded value, or the error it threw.
const SCRIPT = `
// The cross reference header reads \`self\`, which Node does not define.
globalThis.self = globalThis;
const STRIPPED = process.env.STRIPPED;
const toString = Function.prototype.toString;
Function.prototype.toString = STRIPPED
  ? function () {
      return STRIPPED;
    }
  : // Intact source, with a marker the output must carry.
    function () {
      return toString.call(this).replace(/\}$/, '/*live*/}');
    };

const seroval = await import(process.env.ENTRY);

function collectStream(value) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    seroval.crossSerializeStream(value, {
      refs: new Map(),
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

function evaluateChunks([code, ...updates]) {
  return evaluate(code, updates);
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

async function* generate() {
  yield 'foo';
  yield 'bar';
}

async function readStream(stream) {
  const values = [];
  await new Promise((resolve, reject) => {
    stream.on({
      next(value) {
        values.push(value);
      },
      throw: reject,
      return(value) {
        values.push(value);
        resolve();
      },
    });
  });
  return values;
}

async function readAsyncIterable(iterable) {
  const values = [];
  for await (const value of iterable) {
    values.push(value);
  }
  return values;
}

const stream = seroval.createStream();
stream.next('a');
stream.return('b');

const cases = {
  iterable: () => [...evaluate(seroval.serialize({
    *[Symbol.iterator]() {
      yield 1;
      yield 2;
    },
  }))],
  arrayBuffer: () => [...new Uint8Array(evaluate(seroval.serialize(new Uint8Array([1, 2, 3]).buffer)))],
  asyncIterable: async () => readAsyncIterable(evaluate(await seroval.serializeAsync({
    [Symbol.asyncIterator]: generate,
  }))),
  stream: async () => readStream(evaluate(seroval.serialize(stream))),
  resolvedPromise: async () => evaluateChunks(await collectStream(new Promise((resolve) => {
    setTimeout(() => resolve('resolved'));
  }))),
  rejectedPromise: async () => evaluateChunks(await collectStream(new Promise((_, reject) => {
    setTimeout(() => reject('rejected'));
  }))).catch((error) => ({ rejected: error })),
};

const results = {};
// With intact source, the output must use it instead of the fallback.
if (!STRIPPED) {
  const output = await collectStream(new Promise((resolve) => {
    setTimeout(() => resolve(1));
  }));
  results.live = output.join(';').includes('/*live*/');
}
for (const [name, run] of Object.entries(cases)) {
  try {
    results[name] = { value: await withTimeout(run()) };
  } catch (error) {
    results[name] = { error: String(error) };
  }
}
console.log(JSON.stringify(results));
`;

async function runStripped(entry: string, stripped: string): Promise<unknown> {
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', SCRIPT], {
    cwd: packageDir,
    env: {
      ...process.env,
      ENTRY: new URL(entry, new URL('../', import.meta.url)).href,
      STRIPPED: stripped,
    },
  });
  return JSON.parse(stdout);
}

const EXPECTED: Record<string, unknown> = {
  iterable: { value: [1, 2] },
  arrayBuffer: { value: [1, 2, 3] },
  asyncIterable: { value: ['foo', 'bar'] },
  stream: { value: ['a', 'b'] },
  resolvedPromise: { value: 'resolved' },
  rejectedPromise: { value: { rejected: 'rejected' } },
};

describe('output when function source is stripped', () => {
  for (const entry of [
    'dist/index.js',
    'dist/dev/index.js',
    'dist/index.cjs',
    'dist/dev/index.cjs',
  ]) {
    for (const [form, stripped] of Object.entries(STRIPPED_FORMS)) {
      it(`${entry}, ${form} form`, async () => {
        expect(await runStripped(entry, stripped)).toEqual(EXPECTED);
      });
    }
    it(`${entry}, intact source is used`, async () => {
      expect(await runStripped(entry, '')).toEqual({ ...EXPECTED, live: true });
    });
  }
});
