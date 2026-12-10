// oxlint-disable no-unsafe-type-assertion -- The generators build values of every plugin type.
import fc from 'fast-check';
import { createValueArbWith, registerLeaf } from '../../../seroval/test/properties/arbitraries';
import './plugins';

// Generators for the values the web plugins handle. A value that can be used
// up (a stream, an abort signal that fires later) keeps a record of what it
// holds, so the comparison never has to read the original.

export interface StreamSpec {
  chunks: unknown[];
  /** The message of the error that ends the stream, or `undefined` if it closes. */
  error: string | undefined;
}

/** What each generated stream holds. */
export const STREAM_SPECS = new WeakMap<object, StreamSpec>();

/** The signals that abort on their own a few milliseconds after they are made. */
export const TIMED_SIGNALS = new WeakSet<object>();

const NAME_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-';

const HEADER_VALUE_CHARS = ' !"#$%&\'()*+,-./0123456789:;<=>?@AZaz[]^_`{|}~\u00e9\u00ff';

// A header name has only the characters of a token, and these are the ones that
// the generator uses: letters, digits and a dash (NAME_CHARS).
const headerNameArb = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.string({
      unit: fc.constantFrom(...NAME_CHARS.split('')),
      minLength: 1,
      maxLength: 8,
    }),
  },
  { weight: 1, arbitrary: fc.constantFrom('set-cookie', 'Set-Cookie', 'content-type', 'X-Custom') },
);

// A header value has no leading or trailing space, no control characters and
// only Latin-1 characters, which is all that `Headers` accepts and keeps as is.
const headerValueArb = fc
  .string({
    unit: fc.constantFrom(...HEADER_VALUE_CHARS.split('')),
    maxLength: 12,
  })
  .map((value) => value.trim());

// Headers that share a name join their values with a comma and a space, and a
// joined value that starts or ends with an empty value loses the space when a
// new Headers trims it. That is how Headers work, not a loss of the plugin.
const headerEntriesArb = fc
  .array(fc.tuple(headerNameArb, headerValueArb), { maxLength: 5 })
  .filter((entries) => [...new Headers(entries)].every(([, value]) => value === value.trim()));

const headersArb = headerEntriesArb.map((entries) => registerLeaf(new Headers(entries)));

const urlArb = fc
  .oneof(
    fc.webUrl({ withQueryParameters: true, withFragments: true }),
    fc.constantFrom(
      'file:///a%20b/c',
      'data:text/plain,hi',
      'http://[::1]:8080/x?y=1#z',
      'https://xn--mnchen-3ya.de/',
      'http://example.com/a/../b/./c',
      'mailto:someone@example.com',
    ),
  )
  .map((href) => registerLeaf(new URL(href)));

const searchParamsArb = fc
  .array(
    fc.tuple(
      fc.string({ unit: 'binary', maxLength: 8 }),
      fc.string({ unit: 'binary', maxLength: 8 }),
    ),
    {
      maxLength: 5,
    },
  )
  .map((entries) => registerLeaf(new URLSearchParams(entries)));

const eventTypeArb = fc.oneof(
  fc.string({ maxLength: 12 }),
  fc.constantFrom('', 'click', '</script>', '__proto__', 'then'),
);

const flagsArb = fc.record({
  bubbles: fc.boolean(),
  cancelable: fc.boolean(),
  composed: fc.boolean(),
});

const eventArb = fc
  .tuple(eventTypeArb, flagsArb)
  .map(([type, flags]) => registerLeaf(new Event(type, flags)));

// A chunk of a stream or the detail of an event. These are values that
// every mode keeps whole, and a few plugin values.
const detailArb = fc.oneof(
  fc.string({ unit: 'binary', maxLength: 16 }),
  fc.integer(),
  fc.boolean(),
  fc.constant(null),
  fc.uint8Array({ maxLength: 8 }),
  fc.jsonValue({ maxDepth: 2 }),
  headersArb,
  urlArb,
);

const customEventArb = fc
  .tuple(eventTypeArb, flagsArb, detailArb)
  .map(([type, flags, detail]) => registerLeaf(new CustomEvent(type, { ...flags, detail })));

const domExceptionArb = fc
  .tuple(
    fc.string({ unit: 'binary', maxLength: 16 }),
    fc.oneof(
      fc.constantFrom('AbortError', 'NotFoundError', 'DataCloneError', 'Custom', ''),
      fc.string({ maxLength: 8 }),
    ),
  )
  .map(([message, name]) => registerLeaf(new DOMException(message, name)));

const imageDataArb = fc
  .tuple(
    fc.integer({ min: 1, max: 4 }),
    fc.integer({ min: 1, max: 4 }),
    fc.constantFrom('srgb', 'display-p3'),
  )
  .chain(([width, height, colorSpace]) =>
    fc
      .uint8ClampedArray({ minLength: width * height * 4, maxLength: width * height * 4 })
      .map((data) => registerLeaf(new ImageData(data, width, height, { colorSpace }))),
  );

const reasonArb = fc.oneof(
  fc.string({ unit: 'binary', maxLength: 16 }),
  fc.integer(),
  fc.constant(null),
  // No reason makes the default DOMException.
  fc.constant(undefined),
  domExceptionArb,
  fc.jsonValue({ maxDepth: 1 }),
  // The factory that revives a reason unwraps an object that has this key.
  fc.record({ __serovalAbortReason: fc.jsonValue({ maxDepth: 1 }), other: fc.integer() }),
);

const abortedSignalArb = reasonArb.map((reason) => registerLeaf(AbortSignal.abort(reason)));

const pendingSignalArb = fc.constant(null).map(() => registerLeaf(new AbortController().signal));

const timedSignalArb = fc.tuple(reasonArb, fc.nat({ max: 3 })).map(([reason, delay]) => {
  const controller = new AbortController();
  setTimeout(() => {
    controller.abort(reason);
  }, delay);
  TIMED_SIGNALS.add(controller.signal);
  return registerLeaf(controller.signal);
});

const bytesArb = fc.uint8Array({ maxLength: 24 });

const MIME_TYPES = ['', 'text/plain', 'application/json', 'image/png', 'text/html;charset=utf-8'];

const blobArb = fc
  .tuple(
    fc.array(fc.oneof(bytesArb, fc.string({ maxLength: 8 })), { maxLength: 3 }),
    fc.constantFrom(...MIME_TYPES),
  )
  .map(([parts, type]) => registerLeaf(new Blob(parts as BlobPart[], { type })));

const fileArb = fc
  .tuple(
    fc.array(fc.oneof(bytesArb, fc.string({ maxLength: 8 })), { maxLength: 3 }),
    fc.string({ unit: 'binary', maxLength: 12 }),
    fc.constantFrom(...MIME_TYPES),
    fc.integer({ min: 0, max: 8_640_000_000_000_000 }),
  )
  .map(([parts, name, type, lastModified]) =>
    registerLeaf(new File(parts as BlobPart[], name, { type, lastModified })),
  );

const formKeyArb = fc.string({ unit: 'binary', maxLength: 8 });

function createFormData(entries: [string, string | Blob][]): FormData {
  const form = new FormData();
  for (const [key, value] of entries) {
    form.append(key, value);
  }
  return registerLeaf(form);
}

const textFormDataArb = fc
  .array(fc.tuple(formKeyArb, fc.string({ unit: 'binary', maxLength: 12 })), { maxLength: 5 })
  .map(createFormData);

const fileFormDataArb = fc
  .array(
    fc.tuple(formKeyArb, fc.oneof(fc.string({ unit: 'binary', maxLength: 12 }), fileArb, blobArb)),
    { maxLength: 4 },
  )
  .map(createFormData);

function openSpecStream(spec: StreamSpec): ReadableStream {
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      if (index < spec.chunks.length) {
        controller.enqueue(spec.chunks[index++]);
      } else if (spec.error === undefined) {
        controller.close();
      } else {
        controller.error(new Error(spec.error));
      }
    },
  });
}

// Each read starts from the first chunk, so a plugin that reads the stream
// leaves it as it was, and a test that runs again with the same value
// (as fast-check does while it shrinks) finds the chunks again.
function createSpecStream(spec: StreamSpec): ReadableStream {
  const stream = new ReadableStream();
  Object.defineProperty(stream, 'getReader', {
    value: () => openSpecStream(spec).getReader(),
  });
  STREAM_SPECS.set(stream, spec);
  return registerLeaf(stream);
}

const streamArb = fc
  .record({
    chunks: fc.array(detailArb, { maxLength: 4 }),
    error: fc.option(fc.string({ maxLength: 8 }), { nil: undefined }),
  })
  .map(createSpecStream);

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'];

const requestArb = fc
  .record({
    url: fc.webUrl({ withQueryParameters: true }),
    method: fc.constantFrom(...METHODS),
    headers: headerEntriesArb,
    body: fc.option(bytesArb, { nil: undefined }),
    cache: fc.constantFrom('default', 'no-store', 'reload', 'no-cache', 'force-cache'),
    credentials: fc.constantFrom('omit', 'same-origin', 'include'),
    mode: fc.constantFrom('cors', 'same-origin'),
    redirect: fc.constantFrom('follow', 'error', 'manual'),
    referrer: fc.oneof(fc.constantFrom('', 'about:client'), fc.webUrl()),
    referrerPolicy: fc.constantFrom('', 'no-referrer', 'origin', 'same-origin', 'unsafe-url'),
    integrity: fc.constantFrom('', 'sha256-abc'),
    keepalive: fc.boolean(),
    used: fc.boolean(),
  })
  .map(({ body, method, used, ...init }) => {
    const hasBody = body !== undefined && method !== 'GET' && method !== 'HEAD';
    const request = new Request(init.url, {
      ...init,
      method,
      // A request without a body cannot send it in a stream, which keepalive forbids.
      keepalive: hasBody ? false : init.keepalive,
      body: hasBody ? body.slice().buffer : null,
    });
    if (used && hasBody) {
      // Reading starts at once, so the body counts as used before the read ends.
      request.arrayBuffer().catch(() => undefined);
    }
    return registerLeaf(request);
  });

// The statuses that cannot have a body.
const EMPTY_STATUSES = new Set([204, 205, 304]);

const responseArb = fc
  .record({
    body: fc.option(bytesArb, { nil: undefined }),
    status: fc.oneof(
      fc.constantFrom(200, 201, 204, 205, 304, 404, 500),
      fc.integer({ min: 200, max: 599 }),
    ),
    statusText: fc.constantFrom('', 'OK', 'Not Found', 'Custom text'),
    headers: headerEntriesArb,
    used: fc.boolean(),
  })
  .map(({ body, status, statusText, headers, used }) => {
    const hasBody = body !== undefined && !EMPTY_STATUSES.has(status);
    const response = new Response(hasBody ? body.slice().buffer : null, {
      status,
      statusText,
      headers,
    });
    if (used && hasBody) {
      response.arrayBuffer().catch(() => undefined);
    }
    return registerLeaf(response);
  });

const SHARED_ARBS = [
  headersArb,
  urlArb,
  searchParamsArb,
  eventArb,
  customEventArb,
  domExceptionArb,
  imageDataArb,
  textFormDataArb,
  abortedSignalArb,
];

/** Values that every mode keeps, none that waits for something to happen. */
export const settledPluginArb: fc.Arbitrary<unknown> = fc.oneof(...SHARED_ARBS);

// A signal that never aborts is a signal the other modes would wait for.
const SYNC_ARBS = [...SHARED_ARBS, pendingSignalArb];

// Blob, File and a FormData with files have no streaming parser.
const STREAM_ARBS = [...SHARED_ARBS, timedSignalArb, streamArb, requestArb, responseArb];

const ASYNC_ARBS = [...STREAM_ARBS, blobArb, fileArb, fileFormDataArb];

/** Values that the synchronous modes keep: no stream, no body, no bytes to read. */
export const syncPluginArb: fc.Arbitrary<unknown> = fc.oneof(...SYNC_ARBS);

/**
 * The values whose binary payload a forged payload is made from. Each plugin
 * has the same weight, so a plugin with a small payload gets as many forged
 * payloads as one with a body.
 */
export const payloadSourceArb: fc.Arbitrary<unknown> = fc.oneof(
  headersArb,
  urlArb,
  searchParamsArb,
  eventArb,
  customEventArb,
  domExceptionArb,
  imageDataArb,
  fc.oneof(textFormDataArb, fileFormDataArb),
  abortedSignalArb,
  blobArb,
  fileArb,
  requestArb,
  responseArb,
  streamArb,
);

/** Values for the async and binary modes. */
export const asyncPluginArb: fc.Arbitrary<unknown> = fc.oneof(...ASYNC_ARBS);

/** Values for the streaming modes. */
export const streamPluginArb: fc.Arbitrary<unknown> = fc.oneof(...STREAM_ARBS);

/** Plugin values that only the async and binary modes keep. */
export const bytesOnlyArb: fc.Arbitrary<unknown> = fc.oneof(
  blobArb,
  fileArb,
  fileFormDataArb.filter((form) => [...form.values()].some((value) => typeof value !== 'string')),
);

/** Plugin values the synchronous modes refuse: they need to read bytes first. */
export const asyncOnlyArb: fc.Arbitrary<unknown> = fc.oneof(
  bytesOnlyArb,
  streamArb,
  requestArb,
  responseArb,
);

/** Core values with synchronous plugin values among them. */
export const syncValueArb = createValueArbWith(syncPluginArb);

/** Core values with every plugin's values among them. */
export const asyncValueArb = createValueArbWith(asyncPluginArb);

/** Core values with the plugin values that the streaming modes keep among them. */
export const streamValueArb = createValueArbWith(streamPluginArb);
