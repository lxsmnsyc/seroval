import { SerovalError, createStream } from 'seroval';
import * as binary from 'seroval/binary';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
} from '../../../web';
import { createTransport } from './utils';

// A plugin payload comes from the wire. Whatever its fields hold, decoding
// refuses it with a `SerovalError`, never with the TypeError, RangeError or
// DOMException that a Web constructor throws.

// `ImageData` is not available under Node, so a minimal stand-in has the
// fields that the plugin reads and the constructor it calls.
class StubImageData {
  colorSpace: string;
  constructor(
    public data: Uint8ClampedArray,
    public width: number,
    public height: number,
    settings?: { colorSpace?: string },
  ) {
    if (width < 1 || height < 1 || data.length !== width * height * 4) {
      throw new RangeError('bad size');
    }
    this.colorSpace = settings?.colorSpace ?? 'srgb';
  }
}

beforeAll(() => {
  vi.stubGlobal('ImageData', StubImageData);
});

afterAll(() => {
  vi.unstubAllGlobals();
});

// oxlint-disable-next-line typescript/no-explicit-any -- The plugins differ in the type they handle.
type AnyPlugin = any;

const PLUGINS_BY_TAG = new Map<string, AnyPlugin>([
  [AbortSignalPlugin.tag, AbortSignalPlugin],
  [BlobPlugin.tag, BlobPlugin],
  [CustomEventPlugin.tag, CustomEventPlugin],
  [DOMExceptionPlugin.tag, DOMExceptionPlugin],
  [EventPlugin.tag, EventPlugin],
  [FilePlugin.tag, FilePlugin],
  [FormDataPlugin.tag, FormDataPlugin],
  [HeadersPlugin.tag, HeadersPlugin],
  [ImageDataPlugin.tag, ImageDataPlugin],
  [ReadableStreamPlugin.tag, ReadableStreamPlugin],
  [RequestPlugin.tag, RequestPlugin],
  [ResponsePlugin.tag, ResponsePlugin],
  [URLPlugin.tag, URLPlugin],
  [URLSearchParamsPlugin.tag, URLSearchParamsPlugin],
]);

const PLUGINS: AnyPlugin[] = [...PLUGINS_BY_TAG.values()];

// The fields that each plugin reads from its payload.
const FIELDS: [tag: string, fields: string[]][] = [
  ['seroval-plugins/web/AbortSignal', ['reason', 'controller']],
  ['seroval-plugins/web/Blob', ['type', 'buffer']],
  ['seroval-plugins/web/CustomEvent', ['type', 'options']],
  ['seroval-plugins/web/DOMException', ['name', 'message']],
  ['seroval-plugins/web/Event', ['type', 'options']],
  ['seroval-plugins/web/File', ['name', 'options', 'buffer']],
  ['seroval-plugins/web/FormData', ['entries']],
  ['seroval-plugins/web/Headers', ['value']],
  ['seroval-plugins/web/ImageData', ['data', 'width', 'height', 'options']],
  ['seroval/plugins/web/ReadableStream', ['stream']],
  ['seroval-plugins/web/Request', ['url', 'options']],
  ['seroval-plugins/web/Response', ['body', 'options']],
  ['seroval-plugins/web/URL', ['value']],
  ['seroval-plugins/web/URLSearchParams', ['value']],
];

// Every kind of value that JSON can carry, in the shapes that a payload field
// is most likely to be confused with.
const JSON_VALUES: [string, unknown][] = [
  ['null', null],
  ['true', true],
  ['false', false],
  ['0', 0],
  ['-1', -1],
  ['1.5', 1.5],
  ['an empty string', ''],
  ['a string', 'x'],
  ['an empty array', []],
  ['an array of numbers', [1, 2]],
  ['an array of pairs', [['a', 'b']]],
  ['an empty object', {}],
  ['an object', { a: 1 }],
];

// Writes `data` under `tag` as a hostile encoder would.
async function forge(tag: string, data: unknown): Promise<Uint8Array[]> {
  const sentinel = {};
  const forged: AnyPlugin = {
    tag,
    test: (value: unknown) => value === sentinel,
    parse: {},
    serialize: () => '',
    deserialize: () => undefined,
    binary: { serialize: () => data, deserialize: () => undefined },
  };
  const chunks: Uint8Array[] = [];
  // The other plugins write the values inside the payload.
  const writers: AnyPlugin[] = [];
  writers.push(forged);
  for (const [pluginTag, plugin] of PLUGINS_BY_TAG) {
    if (pluginTag !== tag) {
      writers.push(plugin);
    }
  }
  // A promise in the payload is only written once it settles.
  await new Promise<void>((resolve, reject) => {
    binary.serialize(sentinel, {
      refs: new Map(),
      plugins: writers,
      onSerialize(bytes) {
        chunks.push(bytes.slice());
      },
      onDone: resolve,
      onError: reject,
    });
  });
  return chunks;
}

// Resolves with the error that decoding raised, or undefined if it succeeded.
async function decode(chunks: Uint8Array[]): Promise<unknown> {
  const transport = createTransport();
  const reported: unknown[] = [];
  const result = binary.deserialize<unknown>({
    read: async () => await transport.read(),
    plugins: PLUGINS,
    onError(error) {
      reported.push(error);
    },
  });
  for (const chunk of chunks) {
    transport.push(chunk);
  }
  transport.push(undefined);
  try {
    await result;
  } catch (error) {
    return error;
  }
  return reported[0];
}

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : 'not an error';
}

function createCases(): [name: string, tag: string, data: unknown][] {
  const cases: [string, string, unknown][] = [];
  for (const [tag, fields] of FIELDS) {
    const short = tag.slice(tag.lastIndexOf('/') + 1);
    for (const [label, value] of JSON_VALUES) {
      cases.push([`${short} payload is ${label}`, tag, value]);
      for (const field of fields) {
        cases.push([`${short}.${field} is ${label}`, tag, { [field]: value }]);
      }
      const all: Record<string, unknown> = {};
      for (const field of fields) {
        all[field] = value;
      }
      cases.push([`${short} every field is ${label}`, tag, all]);
    }
  }
  return cases;
}

// Strings and options that have the type a plugin checks but that the Web
// constructor behind it refuses.
const REFUSED_VALUES: unknown[] = [
  '\0',
  'a b',
  'http://[',
  '/relative',
  'data:,x',
  'x',
  { method: 'bad method' },
  { method: 'CONNECT' },
  { method: 'GET', body: new ArrayBuffer(1) },
  { status: 99 },
  { status: 204, statusText: 'x' },
  { status: 600 },
  { statusText: '\n' },
  { redirect: 'x' },
  { cache: 'x' },
  { mode: 'navigate' },
  { referrer: 'http://[' },
  { referrerPolicy: 'x' },
  { credentials: 'x' },
  { duplex: 'full' },
  { lastModified: 1.5 },
  { type: '\u0100' },
  { colorSpace: 'x' },
  { detail: 1, bubbles: 'yes' },
];

// What the binary `serialize` of a plugin writes for a value.
function writePayload(
  // oxlint-disable-next-line typescript/no-explicit-any -- The plugins differ in the type they handle.
  plugin: { tag: string; binary: { serialize: (value: any, ctx: any) => unknown } },
  value: unknown,
): [tag: string, data: Record<string, unknown>] {
  const data: unknown = plugin.binary.serialize(value, { addCleanup() {} });
  return [plugin.tag, Object.assign({}, data)];
}

function createClosedStream(): unknown {
  const stream = createStream();
  stream.next(1);
  stream.return(undefined);
  return stream;
}

// A real payload for each plugin, so each field can be replaced alone.
function createBases(): [tag: string, data: Record<string, unknown>][] {
  return [
    writePayload(AbortSignalPlugin, AbortSignal.abort('r')),
    // A signal that is not aborted sends a promise that never settles.
    ['seroval-plugins/web/AbortSignal', { controller: Promise.resolve('r') }],
    writePayload(BlobPlugin, new Blob(['a'])),
    writePayload(CustomEventPlugin, new CustomEvent('a')),
    writePayload(DOMExceptionPlugin, new DOMException('a', 'b')),
    writePayload(EventPlugin, new Event('a')),
    writePayload(FilePlugin, new File(['a'], 'a.txt')),
    writePayload(FormDataPlugin, new FormData()),
    writePayload(HeadersPlugin, new Headers({ a: 'b' })),
    writePayload(ImageDataPlugin, new StubImageData(new Uint8ClampedArray(4), 1, 1)),
    [ReadableStreamPlugin.tag, { stream: createClosedStream() }],
    writePayload(RequestPlugin, new Request('http://a.test/')),
    writePayload(ResponsePlugin, new Response('a')),
    writePayload(URLPlugin, new URL('http://a.test/')),
    writePayload(URLSearchParamsPlugin, new URLSearchParams('a=b')),
  ];
}

function createFieldCases(): [name: string, tag: string, data: unknown][] {
  const cases: [string, string, unknown][] = [];
  for (const [tag, base] of createBases()) {
    const short = tag.slice(tag.lastIndexOf('/') + 1);
    cases.push([`${short} unchanged`, tag, base]);
    for (const field of Object.keys(base)) {
      const { [field]: _removed, ...rest } = base;
      cases.push([`${short} without ${field}`, tag, rest]);
      for (const [label, value] of JSON_VALUES) {
        cases.push([`${short}.${field} is ${label}`, tag, { ...base, [field]: value }]);
      }
      for (const value of REFUSED_VALUES) {
        cases.push([
          `${short}.${field} is ${JSON.stringify(value)}`,
          tag,
          { ...base, [field]: value },
        ]);
      }
    }
  }
  return cases;
}

describe('real plugin payloads in binary mode', () => {
  // The refusals below mean something only if the payload they start from decodes.
  it.each(createBases().map(([tag, data]) => [tag, tag, data] as const))(
    '%s decodes unchanged',
    async (_, tag, data) => {
      expect(await decode(await forge(tag, data))).toBeUndefined();
    },
  );
});

describe('forged fields of a real plugin payload in binary mode', () => {
  it.each(createFieldCases())('%s', async (_, tag, data) => {
    const error = await decode(await forge(tag, data));
    if (error !== undefined) {
      expect(error, describeError(error)).toBeInstanceOf(SerovalError);
    }
  });
});

describe('forged plugin payloads in binary mode', () => {
  it.each(createCases())('%s', async (_, tag, data) => {
    const error = await decode(await forge(tag, data));
    // A payload may be one the plugin accepts. Any refusal is a SerovalError.
    if (error !== undefined) {
      expect(error, describeError(error)).toBeInstanceOf(SerovalError);
    }
  });
});
