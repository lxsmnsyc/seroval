import { describe, expect, it, vi } from 'vitest';
import {
  AbortSignalPlugin,
  BlobPlugin,
  CustomEventPlugin,
  DOMExceptionPlugin,
  EventPlugin,
  FilePlugin,
  FormDataPlugin,
  HeadersPlugin,
  ImageDataPlugin,
  ReadableStreamPlugin,
  RequestPlugin,
  ResponsePlugin,
  URLPlugin,
  URLSearchParamsPlugin,
} from '../../web';

// A runtime that lacks a Web API (Node has no `ImageData`, an older one no
// `CustomEvent`) must leave the values of that API to the other handlers, so
// a plugin may stay in the list of a program that runs in both kinds of runtime.

const PLUGINS: [string, string, { test(value: unknown): boolean }][] = [
  ['AbortSignal', 'AbortSignal', AbortSignalPlugin],
  ['Blob', 'Blob', BlobPlugin],
  ['CustomEvent', 'CustomEvent', CustomEventPlugin],
  ['DOMException', 'DOMException', DOMExceptionPlugin],
  ['Event', 'Event', EventPlugin],
  ['File', 'File', FilePlugin],
  ['FormData', 'FormData', FormDataPlugin],
  ['Headers', 'Headers', HeadersPlugin],
  ['ImageData', 'ImageData', ImageDataPlugin],
  ['ReadableStream', 'ReadableStream', ReadableStreamPlugin],
  ['Request', 'Request', RequestPlugin],
  ['Response', 'Response', ResponsePlugin],
  ['URL', 'URL', URLPlugin],
  ['URLSearchParams', 'URLSearchParams', URLSearchParamsPlugin],
];

describe('a runtime without the Web API', () => {
  for (const [name, global, plugin] of PLUGINS) {
    it(`${name}: the plugin claims no value`, () => {
      vi.stubGlobal(global, undefined);
      let claimed: boolean[];
      try {
        claimed = [plugin.test({}), plugin.test(new Map())];
      } finally {
        vi.unstubAllGlobals();
      }
      expect(claimed).toEqual([false, false]);
    });
  }
});
