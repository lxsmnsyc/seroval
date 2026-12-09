import { type Plugin, crossSerialize, crossSerializeAsync, serialize } from 'seroval';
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

// The property tests check what comes back, not the text that carries it. This
// is a snapshot of the text for one example of each plugin, so a change to the
// output shows in the diff.

class StubImageData {
  data: Uint8ClampedArray;
  width: number;
  height: number;
  colorSpace = 'srgb';
  constructor(data: Uint8ClampedArray, width: number, height: number) {
    this.data = data;
    this.width = width;
    this.height = height;
  }
}

vi.stubGlobal('ImageData', StubImageData);

// oxlint-disable-next-line typescript/no-explicit-any -- The plugins differ in the type they handle.
type AnyPlugin = Plugin<any, any, any>;

const FORM_DATA = new FormData();
FORM_DATA.set('hello', 'world');
FORM_DATA.set('foo', 'bar');

const SYNC_EXAMPLES: [string, unknown, AnyPlugin][] = [
  ['AbortSignal, aborted', AbortSignal.abort('aborted!'), AbortSignalPlugin],
  ['AbortSignal, pending', new AbortController().signal, AbortSignalPlugin],
  [
    'CustomEvent',
    new CustomEvent('custom', { detail: { a: 1 }, bubbles: true }),
    CustomEventPlugin,
  ],
  ['DOMException', new DOMException('message', 'AbortError'), DOMExceptionPlugin],
  ['Event', new Event('event', { cancelable: true }), EventPlugin],
  ['FormData', FORM_DATA, FormDataPlugin],
  ['Headers', new Headers([['x-a', 'b']]), HeadersPlugin],
  ['ImageData', new StubImageData(new Uint8ClampedArray([1, 2, 3, 4]), 1, 1), ImageDataPlugin],
  ['URL', new URL('https://example.com/a?b=c#d'), URLPlugin],
  ['URLSearchParams', new URLSearchParams('a=b&c=d'), URLSearchParamsPlugin],
];

describe('output of the plugins', () => {
  for (const [name, value, plugin] of SYNC_EXAMPLES) {
    it(`serialize ${name}`, () => {
      expect(serialize(value, { plugins: [plugin] })).toMatchSnapshot();
    });

    it(`crossSerialize ${name}`, () => {
      expect(crossSerialize(value, { plugins: [plugin] })).toMatchSnapshot();
    });

    it(`crossSerialize ${name} with a scope`, () => {
      expect(crossSerialize(value, { plugins: [plugin], scopeId: 'example' })).toMatchSnapshot();
    });
  }

  const ASYNC_EXAMPLES: [string, () => unknown, AnyPlugin][] = [
    ['Blob', () => new Blob(['Hello'], { type: 'text/plain' }), BlobPlugin],
    [
      'File',
      () => new File(['Hello'], 'hello.txt', { type: 'text/plain', lastModified: 1681027542680 }),
      FilePlugin,
    ],
    [
      'ReadableStream',
      () =>
        new ReadableStream({
          start(controller) {
            controller.enqueue('a');
            controller.close();
          },
        }),
      ReadableStreamPlugin,
    ],
    [
      'Request',
      () => new Request('http://localhost:3000/', { method: 'POST', body: 'Hello' }),
      RequestPlugin,
    ],
    [
      'Response',
      () => new Response('Hello', { status: 201, headers: [['x-a', 'b']] }),
      ResponsePlugin,
    ],
  ];

  for (const [name, create, plugin] of ASYNC_EXAMPLES) {
    it(`crossSerializeAsync ${name}`, async () => {
      expect(await crossSerializeAsync(create(), { plugins: [plugin] })).toMatchSnapshot();
    });
  }
});
