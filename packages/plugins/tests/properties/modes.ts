import {
  compileJSON,
  crossSerialize,
  crossSerializeAsync,
  deserialize,
  fromCrossJSON,
  fromJSON,
  serialize,
  serializeAsync,
  toCrossJSON,
  toCrossJSONAsync,
  toJSON,
  toJSONAsync,
} from 'seroval';
import * as binary from 'seroval/binary';
import { cutsArb, settleWithin, split } from '../../../seroval/test/properties/helpers';
import { evaluateCross, streamCross, streamCrossJSON } from '../utils/cross';
import { PLUGINS } from './plugins';

export { cutsArb, settleWithin, split };

// Writes the JSON node tree out as text and reads it back, as a transport would.
function sendJSON<T>(value: T): T {
  // oxlint-disable-next-line no-unsafe-type-assertion -- The text came from a T.
  return JSON.parse(JSON.stringify(value)) as T;
}

function rethrow(error: unknown): never {
  throw error;
}

export interface Mode {
  name: string;
  /** Decodes what the mode encoded. */
  run(value: unknown): unknown;
  /**
   * `now` when the mode reads the value while it runs, so a signal keeps its
   * state at that time. `eventually` when it waits for the value to settle.
   */
  signals: 'now' | 'eventually';
}

const options = { plugins: PLUGINS };

/** Modes that read the value in one go. They refuse a plugin value that needs to read bytes. */
export const SYNC_MODES: Mode[] = [
  {
    name: 'serialize',
    signals: 'now',
    run: (value) => deserialize(serialize(value, options)),
  },
  {
    name: 'toJSON and fromJSON',
    signals: 'now',
    run: (value) => fromJSON(sendJSON(toJSON(value, options)), options),
  },
  {
    name: 'toJSON and compileJSON',
    signals: 'now',
    run: (value) => deserialize(compileJSON(sendJSON(toJSON(value, options)), options)),
  },
  {
    name: 'crossSerialize',
    signals: 'now',
    run: (value) => evaluateCross(crossSerialize(value, options)),
  },
  {
    name: 'crossSerialize with a scope',
    signals: 'now',
    run: (value) => evaluateCross(crossSerialize(value, { ...options, scopeId: 'scope' }), 'scope'),
  },
  {
    name: 'toCrossJSON and fromCrossJSON',
    signals: 'now',
    run: (value) =>
      fromCrossJSON(sendJSON(toCrossJSON(value, options)), { ...options, refs: new Map() }),
  },
];

/** Modes that wait for every promise, stream and signal. */
export const ASYNC_MODES: Mode[] = [
  {
    name: 'serializeAsync',
    signals: 'eventually',
    run: async (value) => deserialize(await serializeAsync(value, options)),
  },
  {
    name: 'toJSONAsync and fromJSON',
    signals: 'eventually',
    run: async (value) => fromJSON(sendJSON(await toJSONAsync(value, options)), options),
  },
  {
    name: 'toJSONAsync and compileJSON',
    signals: 'eventually',
    run: async (value) =>
      deserialize(compileJSON(sendJSON(await toJSONAsync(value, options)), options)),
  },
  {
    name: 'crossSerializeAsync',
    signals: 'eventually',
    run: async (value) => evaluateCross(await crossSerializeAsync(value, options)),
  },
  {
    name: 'crossSerializeAsync with a scope',
    signals: 'eventually',
    run: async (value) =>
      evaluateCross(await crossSerializeAsync(value, { ...options, scopeId: 'scope' }), 'scope'),
  },
  {
    name: 'toCrossJSONAsync and fromCrossJSON',
    signals: 'eventually',
    run: async (value) =>
      fromCrossJSON(sendJSON(await toCrossJSONAsync(value, options)), {
        ...options,
        refs: new Map(),
      }),
  },
];

/** Modes that send the value as it settles. */
export const STREAM_MODES: Mode[] = [
  {
    name: 'crossSerializeStream',
    signals: 'eventually',
    run: async (value) => await streamCross(value, options),
  },
  {
    name: 'crossSerializeStream with a scope',
    signals: 'eventually',
    run: async (value) => await streamCross(value, { ...options, scopeId: 'scope' }),
  },
  {
    name: 'toCrossJSONStream and fromCrossJSON',
    signals: 'eventually',
    run: async (value) => await streamCrossJSON(value, options),
  },
];

/**
 * Binary mode. `cuts` splits the bytes into chunks, so a node may arrive in
 * pieces. `session` reads them through a deserializer session instead of a
 * `read` function.
 */
export async function encode(value: unknown): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const done = new Promise<void>((resolve, reject) => {
    binary.serialize(value, {
      refs: new Map(),
      plugins: PLUGINS,
      onSerialize(bytes) {
        chunks.push(bytes.slice());
      },
      onDone: resolve,
      onError: reject,
    });
  });
  await settleWithin(done, 'serialize');
  let length = 0;
  for (const chunk of chunks) {
    length += chunk.length;
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

export async function decode(
  chunks: Uint8Array[],
  onError: (error: unknown) => void,
): Promise<{ value: unknown }> {
  let index = 0;
  return await binary.deserialize<unknown>({
    plugins: PLUGINS,
    onError,
    async read() {
      return await Promise.resolve(index < chunks.length ? chunks[index++] : undefined);
    },
  });
}

export async function binaryRoundTrip(
  value: unknown,
  cuts: number[],
  session: boolean,
): Promise<unknown> {
  const bytes = await encode(value);
  const chunks = split(bytes, cuts);
  if (!session) {
    return (await decode(chunks, rethrow)).value;
  }
  const deserializer = binary.createDeserializer({ plugins: PLUGINS, onError: rethrow });
  const payload = deserializer.open<unknown>();
  for (const chunk of chunks) {
    payload.push(chunk);
  }
  payload.end();
  return (await payload.result).value;
}
