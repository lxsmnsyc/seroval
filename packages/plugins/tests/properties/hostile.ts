// oxlint-disable no-unsafe-type-assertion -- The generators build malformed input on purpose.
import fc from 'fast-check';
import { createReference, createStream } from 'seroval';
import { type AnyPlugin, PLUGINS } from './plugins';
import { payloadSourceArb, settledPluginArb } from './values';

// Input that an attacker could send to a plugin: a payload under the tag of a
// real plugin, with fields that the plugin does not expect. An encoder that
// claims the tag writes it, and the real plugins read it.

/** Where the tag of each plugin leads: the fields that its payload may have. */
export const PLUGIN_FIELDS: Record<string, string[]> = {
  'seroval-plugins/web/AbortSignal': ['reason', 'controller', 'factory'],
  'seroval-plugins/web/AbortControllerFactoryPlugin': [],
  'seroval-plugins/web/Blob': ['type', 'buffer', 'bytes'],
  'seroval-plugins/web/CustomEvent': ['type', 'options'],
  'seroval-plugins/web/DOMException': ['name', 'message'],
  'seroval-plugins/web/Event': ['type', 'options'],
  'seroval-plugins/web/File': ['name', 'options', 'buffer'],
  'seroval-plugins/web/FormData': ['factory', 'entries'],
  'seroval-plugins/web/FormDataFactory': [],
  'seroval-plugins/web/Headers': ['value'],
  'seroval-plugins/web/ImageData': ['data', 'width', 'height', 'options'],
  'seroval/plugins/web/ReadableStream': ['factory', 'stream'],
  'seroval-plugins/web/ReadableStreamFactory': [],
  'seroval-plugins/web/Request': ['url', 'options'],
  'seroval-plugins/web/Response': ['body', 'options'],
  'seroval-plugins/web/URL': ['value'],
  'seroval-plugins/web/URLSearchParams': ['value'],
};

export const PLUGIN_TAGS = Object.keys(PLUGIN_FIELDS);

let gadgetCalls = 0;

// A reference, so that the value can be sent. The decoder never needs to call it.
const gadgetFunction = createReference('plugins-properties/gadget', (): undefined => {
  gadgetCalls++;
});

/** How many times a decoder called a method of the input. */
export function countGadgetCalls(): number {
  return gadgetCalls;
}

export function resetGadgetCalls(): void {
  gadgetCalls = 0;
}

// An object whose every method that a conversion or an adoption would call is
// a trap. A decoder that treats it as data never calls one.
function createGadget(): Record<string, unknown> {
  return {
    // oxlint-disable-next-line unicorn/no-thenable -- The decoder must not call it.
    then: gadgetFunction,
    toString: gadgetFunction,
    valueOf: gadgetFunction,
    toJSON: gadgetFunction,
    href: gadgetFunction,
    on: gadgetFunction,
    next: gadgetFunction,
    length: 1,
  };
}

const gadgetArb = fc.constant(null).map(createGadget);

const OPTION_KEYS = [
  'type',
  'lastModified',
  'bubbles',
  'cancelable',
  'composed',
  'detail',
  'colorSpace',
  'body',
  'cache',
  'credentials',
  'headers',
  'integrity',
  'keepalive',
  'method',
  'mode',
  'redirect',
  'referrer',
  'referrerPolicy',
  'duplex',
  'status',
  'statusText',
  'signal',
  'window',
];

const hostileLeafArb = fc.oneof(
  fc.string({ unit: 'binary', maxLength: 12 }),
  fc.constantFrom('__proto__', 'constructor', 'GET', 'POST', 'half', 'srgb', 'follow', ''),
  fc.integer({ min: -2, max: 8 }),
  fc.constantFrom(NaN, Infinity, -0, 1.5, 2 ** 32, -1),
  fc.bigInt(),
  fc.boolean(),
  fc.constant(null),
  fc.constant(undefined),
  gadgetArb,
  fc.uint8Array({ maxLength: 8 }),
  fc.uint8Array({ maxLength: 8 }).map((bytes) => bytes.buffer),
  fc.uint8ClampedArray({ maxLength: 8 }),
  fc.date(),
);

const { hostile } = fc.letrec<{ hostile: unknown }>((tie) => ({
  hostile: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    hostileLeafArb,
    fc.array(tie('hostile'), { maxLength: 3 }),
    fc.array(fc.tuple(tie('hostile'), tie('hostile')), { maxLength: 3 }),
    fc.dictionary(fc.constantFrom(...OPTION_KEYS, 'then', '__proto__'), tie('hostile'), {
      maxKeys: 4,
      noNullPrototype: true,
    }),
  ),
}));

const optionsArb = fc.dictionary(
  fc.constantFrom(...OPTION_KEYS),
  fc.oneof(hostileLeafArb, fc.constantFrom('cors', 'omit', 'half', 'follow', 'srgb')),
  { maxKeys: 5, noNullPrototype: true },
);

const entriesArb = fc.array(
  fc.oneof(
    fc.tuple(fc.string({ maxLength: 6 }), fc.string({ maxLength: 6 })),
    fc.tuple(fc.string({ maxLength: 6 }), hostileLeafArb),
    fc.tuple(fc.string({ maxLength: 6 })),
    hostileLeafArb,
  ),
  { maxLength: 3 },
);

// What a plugin would be happy to read in a field, so that a payload gets past
// its first checks.
function createPlausibleArb(field: string): fc.Arbitrary<unknown> {
  switch (field) {
    case 'type':
    case 'name':
    case 'message':
    case 'value':
    case 'url':
    case 'statusText':
      return fc.oneof(fc.string({ maxLength: 8 }), fc.webUrl(), fc.constantFrom('a=b&c=d', 'x:y'));
    case 'width':
    case 'height':
      return fc.integer({ min: 0, max: 4 });
    case 'buffer':
    case 'bytes':
    case 'body':
      return fc.oneof(
        fc.uint8Array({ maxLength: 8 }).map((bytes) => bytes.buffer),
        // oxlint-disable-next-line typescript/promise-function-async -- The value is a promise on purpose.
        fc.uint8Array({ maxLength: 8 }).map((bytes) => Promise.resolve(bytes.buffer)),
        fc.constant(null),
      );
    case 'data':
      return fc.uint8ClampedArray({ minLength: 4, maxLength: 16 });
    case 'options':
      return optionsArb;
    case 'entries':
      return entriesArb;
    default:
      return hostile;
  }
}

// Settled values only: the binary encoder waits for a pending value (such as a
// live AbortSignal) inside a forged payload, so the test would wait for it too.
// A field holds a value that fits it, a value of another plugin, or something
// that does not belong in any field.
function createFieldArb(field: string): fc.Arbitrary<unknown> {
  return fc.oneof(
    { weight: 3, arbitrary: createPlausibleArb(field) },
    { weight: 2, arbitrary: hostile },
    { weight: 1, arbitrary: settledPluginArb },
    { weight: 1, arbitrary: optionsArb },
    { weight: 1, arbitrary: entriesArb },
  );
}

export interface Payload {
  tag: string;
  /** The payload of the plugin value, or any value that is not an object. */
  data: unknown;
}

const FIELD_ARBS = new Map<string, fc.Arbitrary<unknown>>();

function getFieldArb(field: string): fc.Arbitrary<unknown> {
  let arb = FIELD_ARBS.get(field);
  if (!arb) {
    arb = createFieldArb(field);
    FIELD_ARBS.set(field, arb);
  }
  return arb;
}

const EXTRA_FIELDS = ['then', 'toString', 'extra', 'length', 'constructor'];

function createDataArb(tag: string): fc.Arbitrary<unknown> {
  const fields = [...PLUGIN_FIELDS[tag], ...EXTRA_FIELDS];
  return fc.oneof(
    {
      weight: 8,
      arbitrary: fc.subarray(fields).chain((names) =>
        fc.tuple(...names.map((name) => getFieldArb(name))).map((values) => {
          const data: Record<string, unknown> = {};
          for (let i = 0; i < names.length; i++) {
            data[names[i]] = values[i];
          }
          return data;
        }),
      ),
    },
    // A payload that is not an object.
    { weight: 1, arbitrary: hostileLeafArb },
    { weight: 1, arbitrary: hostile },
  );
}

interface WritingPlugin {
  tag: string;
  test(value: unknown): boolean;
  binary: { serialize(value: unknown, ctx: unknown): unknown };
}

// A plugin encodes a stream through the context of the encoder. A closed stream
// with one chunk is enough for a payload.
function createEncoderContext(): { addCleanup(): void; streamSource(): unknown } {
  return {
    addCleanup() {
      // no-op
    },
    streamSource() {
      const stream = createStream();
      stream.next(1);
      stream.return(undefined);
      return stream;
    },
  };
}

// The payload that the real plugin writes for a real value, with up to two of
// its fields replaced. The plugin's validators accept the payload unless a
// field was replaced, so the replacement is what the plugin has to withstand.
const validPayloadArb: fc.Arbitrary<Payload> = payloadSourceArb.chain((value) => {
  for (const entry of PLUGINS) {
    const plugin = entry as WritingPlugin;
    if (!plugin.test(value)) {
      continue;
    }
    const written: unknown = plugin.binary.serialize(value, createEncoderContext());
    const base: Record<string, unknown> = Object.assign({}, written);
    const keys = Object.keys(base);
    const tag = getTag(plugin);
    return fc
      .oneof(
        { weight: 3, arbitrary: fc.constant<string[]>([]) },
        { weight: 3, arbitrary: fc.subarray(keys, { maxLength: Math.min(2, keys.length) }) },
      )
      .chain((names) =>
        fc.tuple(...names.map((name) => getFieldArb(name))).map((values) => {
          const data = { ...base };
          for (let i = 0; i < names.length; i++) {
            data[names[i]] = values[i];
          }
          return { tag, data };
        }),
      );
  }
  throw new Error('no plugin handles a generated value');
});

const anyPayloadArb: fc.Arbitrary<Payload> = fc
  .constantFrom(...PLUGIN_TAGS)
  .chain((tag) => createDataArb(tag).map((data) => ({ tag, data })));

/** A payload under the tag of a real plugin: mostly valid, sometimes not. */
export const payloadArb: fc.Arbitrary<Payload> = fc.oneof(
  { weight: 4, arbitrary: validPayloadArb },
  { weight: 1, arbitrary: anyPayloadArb },
);

export function getTag(plugin: unknown): string {
  return (plugin as { tag: string }).tag;
}

/**
 * An encoder that writes `data` for a value that it recognizes, under the tag
 * of the plugin that will read it. It also encodes the plugin values inside
 * `data`.
 */
export function forgePlugin(
  tag: string,
  data: unknown,
): { sentinel: object; plugins: AnyPlugin[]; forged: object } {
  const sentinel = {};
  const forged = {
    tag,
    test: (value: unknown) => value === sentinel,
    parse: {
      sync(_value: unknown, ctx: { parse(value: unknown): unknown }) {
        // A payload that is not an object has no field to parse.
        if (typeof data !== 'object' || data === null || Array.isArray(data)) {
          return { data: ctx.parse(data) };
        }
        const node: Record<string, unknown> = {};
        for (const key of Object.keys(data)) {
          node[key] = ctx.parse((data as Record<string, unknown>)[key]);
        }
        return node;
      },
    },
    serialize: () => '',
    deserialize: () => undefined,
    binary: {
      serialize: () => data,
      deserialize: () => undefined,
    },
  };
  // The real plugin of that tag is replaced, and the others stay to encode what is in the payload.
  const plugins: AnyPlugin[] = [forged];
  for (const plugin of PLUGINS) {
    if (getTag(plugin) !== tag) {
      plugins.push(plugin);
    }
  }
  return { sentinel, plugins, forged };
}
