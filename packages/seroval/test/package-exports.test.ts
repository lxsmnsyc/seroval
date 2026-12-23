import { execFile } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as Seroval from '../src';

// oxlint-disable-next-line typescript/strict-void-return -- promisify wraps the callback form of execFile.
const execFileAsync = promisify(execFile);
const packageDir = fileURLToPath(new URL('..', import.meta.url));
type API = typeof Seroval;

afterEach(() => {
  vi.unstubAllGlobals();
});

function checkIdentity(selected: API, fallback: API): void {
  expect(Object.keys(selected).sort()).toEqual(Object.keys(fallback).sort());
  for (const [key, value] of Object.entries(selected)) {
    expect(value).toBe(Reflect.get(fallback, key));
  }
  const reference = selected.createReference('package-exports', () => 42);
  expect(fallback.fromJSON(selected.toJSON(reference))).toBe(reference);
  expect(selected.fromJSON(fallback.toJSON(reference))).toBe(reference);
  expect(fallback.fromJSON(selected.toJSON(new fallback.OpaqueReference(1, 42)))).toBe(42);
  const invalid = selected.toJSON(new ArrayBuffer(1));
  invalid.t.s = '!';
  expect(() => selected.fromJSON(invalid)).toThrow(fallback.SerovalDeserializationError);
}

async function checkBinary(api: API): Promise<void> {
  for (const length of [0, 1, 2, 3, 381, 382, 383, 384, 385, 4096]) {
    const bytes = Uint8Array.from({ length }, (_, i) => i & 255);
    const json = api.toJSON(bytes.buffer);
    expect(json.t.s).toBe(btoa(String.fromCharCode(...bytes)));
    expect(new Uint8Array(api.fromJSON<ArrayBuffer>(json))).toEqual(bytes);
    expect(api.deserialize(api.serialize(bytes))).toEqual(bytes);
    expect(api.fromJSON(await api.toJSONAsync(bytes))).toEqual(bytes);
    expect(api.fromCrossJSON(api.toCrossJSON(bytes), { refs: new Map() })).toEqual(bytes);
  }
  const buffer = new ArrayBuffer(1024);
  const value = { buffer, view: new Uint8Array(buffer, 8, 16) };
  const back = api.fromJSON<typeof value>(api.toJSON(value));
  expect(back.view.buffer).toBe(back.buffer);
  expect(back.view.byteOffset).toBe(8);
  expect(back.buffer.byteLength).toBe(1024);
  const transferred = structuredClone(back, { transfer: [back.buffer] });
  expect(back.buffer.byteLength).toBe(0);
  expect(transferred.view.buffer).toBe(transferred.buffer);

  for (const source of ['YQ', ' Y\tQ==\n', ' '.repeat(512) + 'YQ==']) {
    const json = api.toJSON(new ArrayBuffer(0));
    json.t.s = source;
    expect(new Uint8Array(api.fromJSON<ArrayBuffer>(json))).toEqual(new Uint8Array([97]));
  }
  for (const source of ['!', 'A', 'YQ=', 'YQ===', 'A'.repeat(512) + '!']) {
    const json = api.toJSON(new ArrayBuffer(0));
    json.t.s = source;
    let idReads = 0;
    Object.defineProperty(json.t, 'i', {
      get() {
        idReads++;
        throw new Error('Reference id was read before decoding');
      },
    });
    expect(() => api.fromJSON(json)).toThrow(api.SerovalDeserializationError);
    expect(idReads).toBe(0);
  }
}

describe('built package exports (run build first)', () => {
  // V8 stores such a file as two-byte text, and `toString()` on its functions carries that into the output.
  it('emits no characters outside Latin-1', async () => {
    const affected: string[] = [];
    for (const mode of ['', 'dev/']) {
      const dir = new URL(`../dist/${mode}`, import.meta.url);
      for (const file of await readdir(dir)) {
        if (!/\.c?js$/.test(file)) {
          continue;
        }
        const code = await readFile(new URL(file, dir), 'utf8');
        if (/[\u0100-\uffff]/.test(code)) {
          affected.push(mode + file);
        }
      }
    }
    expect(affected).toEqual([]);
  });

  it('does not emit internal top-level class declarations in ESM bundles', async () => {
    const runtimeExports = await import('../dist/index.js');
    for (const mode of ['', 'dev/']) {
      // The entry points share chunks, so the classes can be in any file.
      const dir = new URL(`../dist/${mode}`, import.meta.url);
      const files = (await readdir(dir)).filter((file) => file.endsWith('.js'));
      const code = (
        await Promise.all(files.map((file) => readFile(new URL(file, dir), 'utf8')))
      ).join('\n');
      const classDeclarations = [...code.matchAll(/^var (\w+) = class\b/gm)].map(
        (match) => match[1],
      );
      expect(classDeclarations.length).toBeGreaterThan(0);
      for (const name of classDeclarations) {
        expect(runtimeExports).toHaveProperty(name);
      }
    }
  });

  it('does not require package imports resolution', async () => {
    const manifest: unknown = JSON.parse(
      await readFile(new URL('../package.json', import.meta.url), 'utf8'),
    );
    expect(manifest).not.toHaveProperty('imports');
    expect(manifest).toHaveProperty('main', './dist/index.cjs');
    expect(manifest).toHaveProperty('module', './dist/index.js');
    for (const mode of ['', 'dev/']) {
      const dir = new URL(`../dist/${mode}`, import.meta.url);
      for (const file of await readdir(dir)) {
        if (file.endsWith('.js') || file.endsWith('.cjs')) {
          const code = await readFile(new URL(file, dir), 'utf8');
          expect(code).not.toContain('#seroval-binary');
        }
      }
    }
  });

  // Bundlers do not tree-shake CommonJS, so only the ESM builds can drop it.
  for (const development of [false, true]) {
    for (const browser of [false, true]) {
      const conditions = [...(development ? ['development'] : []), ...(browser ? ['browser'] : [])];
      const target = `dist/${development ? 'dev/' : ''}index.js`;
      const label = `${development ? 'development' : 'production'}, ${browser ? 'browser' : 'default'}`;

      it(`drops LiveStream from bundles that never create one (${label})`, async () => {
        async function keepsLiveStream(names: string): Promise<boolean> {
          const result = await build({
            stdin: { contents: `export { ${names} } from 'seroval';`, resolveDir: packageDir },
            bundle: true,
            platform: browser ? 'browser' : 'node',
            conditions,
            format: 'esm',
            minify: true,
            metafile: true,
            write: false,
          });
          const inputs = Object.keys(result.metafile.inputs).map((path) =>
            path.replaceAll('\\', '/'),
          );
          expect(
            inputs.filter((path) => path === target || path.endsWith('/' + target)),
          ).toHaveLength(1);
          // `consume` is a public LiveStream method no other code calls; minifiers keep method names.
          return /\bconsume\(/.test(result.outputFiles[0].text);
        }
        expect(await keepsLiveStream('createLiveStream')).toBe(true);
        expect(await keepsLiveStream('toJSONAsync, fromJSON, fromCrossJSON')).toBe(false);
        expect(await keepsLiveStream('toJSON, toCrossJSONStream, crossSerializeStream')).toBe(
          false,
        );
      });
    }
  }

  for (const development of [false, true]) {
    for (const browser of [false, true]) {
      for (const format of ['import', 'require'] as const) {
        const conditions = [
          ...(development ? ['development'] : []),
          ...(browser ? ['browser'] : []),
        ];
        const target = `dist/${development ? 'dev/' : ''}index.${format === 'import' ? 'js' : 'cjs'}`;
        const binaryTarget = target.replace('index.', 'binary.');
        const validatorTarget = target.replace('index.', 'validator.');
        const label = `${development ? 'development' : 'production'}, ${browser ? 'browser' : 'default'}, ${format}`;

        it(`resolves real package conditions in Node (${label})`, async () => {
          const load =
            format === 'import'
              ? `const selected = await import('seroval');
                 const fallback = await import('./${target}');
                 assert.equal(import.meta.resolve('seroval'), new URL('./${target}', import.meta.url).href);
                 const binary = await import('seroval/binary');
                 assert.equal(import.meta.resolve('seroval/binary'), new URL('./${binaryTarget}', import.meta.url).href);
                 const validator = await import('seroval/validator');
                 assert.equal(import.meta.resolve('seroval/validator'), new URL('./${validatorTarget}', import.meta.url).href);`
              : `const selected = require('seroval');
                 const fallback = require('./${target}');
                 assert.equal(require.resolve('seroval'), fileURLToPath(new URL('./${target}', import.meta.url)));
                 const binary = require('seroval/binary');
                 assert.equal(require.resolve('seroval/binary'), fileURLToPath(new URL('./${binaryTarget}', import.meta.url)));
                 const validator = require('seroval/validator');
                 assert.equal(require.resolve('seroval/validator'), fileURLToPath(new URL('./${validatorTarget}', import.meta.url)));`;
          await execFileAsync(
            process.execPath,
            [
              ...conditions.map((condition) => `--conditions=${condition}`),
              '--input-type=module',
              '--eval',
              `import assert from 'node:assert/strict';
               import { createRequire } from 'node:module';
               import { fileURLToPath } from 'node:url';
               const require = createRequire(import.meta.url);
               ${load}
               // Both entries share one Stream class, so a stream decoded by
               // seroval/binary passes isStream from seroval.
               const source = selected.createStream();
               source.return(1);
               const chunks = [];
               await new Promise((resolve, reject) => {
                 binary.serialize(source, { refs: new Map(), onSerialize: (bytes) => { chunks.push(bytes); }, onDone: resolve, onError: reject });
               });
               let index = 0;
               const decoded = await binary.deserialize({ read: () => Promise.resolve(chunks[index++]), onError() {} });
               assert.equal(selected.isStream(decoded.value), true);
               for (const key of Object.keys(selected)) {
                 assert.equal(selected[key], fallback[key], key);
               }
               assert.equal(selected.v, undefined);
               for (const key of ['string', 'number', 'instanceOf', 'object']) {
                 assert.equal(typeof validator[key], 'function', key);
               }
               const ref = selected.createReference('built-package', () => 42);
               assert.equal(fallback.fromJSON(selected.toJSON(ref)), ref);
               const invalid = selected.toJSON(new ArrayBuffer(0));
               invalid.t.s = '!';
               assert.throws(() => selected.fromJSON(invalid), fallback.SerovalDeserializationError);`,
            ],
            { cwd: packageDir },
          );
        });

        it(`bundles dist without aliases and preserves identities and binary semantics (${label})`, async () => {
          const contents =
            format === 'import'
              ? `import * as selected from 'seroval';
                 import * as fallback from './${target}';
                 export { selected, fallback };`
              : `exports.selected = require('seroval');
                 exports.fallback = require('./${target}');`;
          const result = await build({
            stdin: { contents, resolveDir: packageDir },
            bundle: true,
            platform: browser ? 'browser' : 'node',
            conditions,
            format: 'cjs',
            metafile: true,
            write: false,
          });
          const inputs = Object.keys(result.metafile.inputs).map((path) =>
            path.replaceAll('\\', '/'),
          );
          expect(
            inputs.filter((path) => path === target || path.endsWith('/' + target)),
          ).toHaveLength(1);
          expect(inputs.some((path) => path.includes('/src/'))).toBe(false);
          expect(result.outputFiles[0].text).not.toContain('#seroval-binary');
          // oxlint-disable-next-line eslint/no-new-func, typescript/no-implied-eval, typescript/no-unsafe-call, typescript/no-unsafe-type-assertion -- evaluates the bundled module.
          const { selected, fallback } = new Function(
            `const module = { exports: {} };
             const exports = module.exports;
             ${result.outputFiles[0].text}
             return module.exports;`,
          )() as { selected: API; fallback: API };
          checkIdentity(selected, fallback);
          if (browser) {
            vi.stubGlobal('Buffer', undefined);
          }
          await checkBinary(selected);
        });

        it(`resolves subpath entry points to the same values in Node (${label})`, async () => {
          const extension = format === 'import' ? 'js' : 'cjs';
          const dir = development ? 'dev/' : '';
          const load = (specifier: string): string =>
            format === 'import' ? `await import('${specifier}')` : `require('${specifier}')`;
          const resolve = (specifier: string): string =>
            format === 'import'
              ? `import.meta.resolve('${specifier}')`
              : `pathToFileURL(require.resolve('${specifier}')).href`;
          await execFileAsync(
            process.execPath,
            [
              ...conditions.map((condition) => `--conditions=${condition}`),
              '--input-type=module',
              '--eval',
              `import assert from 'node:assert/strict';
               import { createRequire } from 'node:module';
               import { pathToFileURL } from 'node:url';
               const require = createRequire(import.meta.url);
               const root = ${load('seroval')};
               for (const name of ['read', 'write', 'shared']) {
                 const specifier = 'seroval/' + name;
                 const selected = name === 'read' ? ${load('seroval/read')}
                   : name === 'write' ? ${load('seroval/write')}
                   : ${load('seroval/shared')};
                 const resolved = name === 'read' ? ${resolve('seroval/read')}
                   : name === 'write' ? ${resolve('seroval/write')}
                   : ${resolve('seroval/shared')};
                 assert.equal(resolved, new URL('./dist/${dir}' + name + '.${extension}', import.meta.url).href, specifier);
                 assert.ok(Object.keys(selected).length > 0, specifier);
                 for (const key of Object.keys(selected)) {
                   assert.equal(selected[key], root[key], specifier + ' ' + key);
                 }
               }`,
            ],
            { cwd: packageDir },
          );
        });

        it(`bundles subpath entry points with one copy of each chunk (${label})`, async () => {
          const contents =
            format === 'import'
              ? `import * as root from 'seroval';
                 import * as read from 'seroval/read';
                 import * as write from 'seroval/write';
                 import * as shared from 'seroval/shared';
                 export { root, read, write, shared };`
              : `exports.root = require('seroval');
                 exports.read = require('seroval/read');
                 exports.write = require('seroval/write');
                 exports.shared = require('seroval/shared');`;
          const result = await build({
            stdin: { contents, resolveDir: packageDir },
            bundle: true,
            platform: browser ? 'browser' : 'node',
            conditions,
            format: 'cjs',
            metafile: true,
            write: false,
          });
          const inputs = Object.keys(result.metafile.inputs).map((path) =>
            path.replaceAll('\\', '/'),
          );
          const dir = development ? 'dist/dev/' : 'dist/';
          expect(inputs.some((path) => path.includes('/src/'))).toBe(false);
          expect(inputs.filter((path) => path.startsWith(dir) || path.includes('/' + dir))).toEqual(
            expect.arrayContaining(
              ['index', 'read', 'write', 'shared'].map((name) =>
                expect.stringContaining(`${dir}${name}.${format === 'import' ? 'js' : 'cjs'}`),
              ),
            ),
          );
          // oxlint-disable-next-line eslint/no-new-func, typescript/no-implied-eval, typescript/no-unsafe-call, typescript/no-unsafe-type-assertion -- evaluates the bundled module.
          const { root, read, write, shared } = new Function(
            `const module = { exports: {} };
             const exports = module.exports;
             ${result.outputFiles[0].text}
             return module.exports;`,
          )() as Record<'root' | 'read' | 'write' | 'shared', Record<string, unknown>>;
          for (const entry of [read, write, shared]) {
            for (const [key, value] of Object.entries(entry)) {
              expect(value).toBe(root[key]);
            }
          }
          expect(root.fromJSON).toBe(read.fromJSON);
          expect(root.toJSON).toBe(write.toJSON);
          expect(read).not.toHaveProperty('toJSON');
          expect(write).not.toHaveProperty('fromJSON');
        });
      }
    }
  }
});
