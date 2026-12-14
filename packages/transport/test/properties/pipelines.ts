// oxlint-disable no-unsafe-type-assertion -- The pipelines carry values of every type.
import fc from 'fast-check';
import type { Plugin } from 'seroval';
import type { Message, MessageSink, ValueReader, Writer } from '../../src/binary';
import { fromBinaryStream, toBinaryStream } from '../../src/binary';
import { createFrameDecoder, encodeFrame } from '../../src/frame';
import { fromJSONStream, fromJSStream, toJSONStream, toJSStream } from '../../src';
import { fromNodeStream, toNodeStream } from '../../src/node';
import { fromResponse, fromWebStream, toResponse, toWebStream } from '../../src/web';
import { concat, split } from './support';

export type Format = 'json' | 'js' | 'binary';
export type Carrier = 'direct' | 'chunked' | 'web' | 'response' | 'node';

export const FORMATS: Format[] = ['json', 'js', 'binary'];
export const CARRIERS: Carrier[] = ['direct', 'chunked', 'web', 'response', 'node'];

export const formatArb = fc.constantFrom(...FORMATS);
export const carrierArb = fc.constantFrom(...CARRIERS);

/** Kinds of values a pipeline can carry. */
export const SHAREABLE: Format[] = ['json', 'binary'];

export interface ConnectOptions {
  /** Cuts that split each frame of the `chunked` carrier, and the frames of the streams. */
  cuts?: number[];
  sharedRefs?: boolean;
  highWaterMark?: number;
  /** Stops the reading side. Only the stream carriers listen to it. */
  signal?: AbortSignal;
  /** Closes the writer. */
  writerSignal?: AbortSignal;
  // oxlint-disable-next-line typescript/no-explicit-any -- A plugin of any value and node type.
  plugins?: Plugin<any, any>[];
  onError?: (error: unknown) => void;
}

export interface Connection {
  /** The reader of the receiving side. */
  reader: ValueReader<unknown>;
  /** The writer of the sending side. */
  writer: Writer;
  /** Settles when the receiving side stopped reading. Never rejects. */
  done: Promise<void>;
}

let scopes = 0;

/**
 * Sends `value` from a writer of `format` to a reader through `carrier`, as a
 * server and a client would.
 */
export function connect(
  format: Format,
  carrier: Carrier,
  value: unknown,
  options: ConnectOptions = {},
): Connection {
  const scopeId = `properties-${scopes++}`;
  const { sharedRefs, plugins, onError } = options;
  let reader: ValueReader<unknown>;
  if (format === 'json') {
    reader = fromJSONStream({ sharedRefs, plugins });
  } else if (format === 'js') {
    reader = fromJSStream({ scopeId });
  } else {
    reader = fromBinaryStream({ sharedRefs, plugins: plugins as never });
  }
  let writer!: Writer;
  function start(sink: Required<MessageSink>): Writer {
    const base = {
      ...sink,
      plugins,
      signal: options.writerSignal,
      onError: onError
        ? (error: unknown) => {
            onError(error);
          }
        : undefined,
    };
    if (format === 'json') {
      writer = toJSONStream(value, { ...base, sharedRefs });
    } else if (format === 'js') {
      writer = toJSStream(value, { ...base, scopeId });
    } else {
      writer = toBinaryStream(value, { ...base, plugins: plugins as never, sharedRefs });
    }
    return writer;
  }
  const readOptions = { signal: options.signal, onError };
  const streamOptions = { highWaterMark: options.highWaterMark };
  let done: Promise<void> = Promise.resolve();
  switch (carrier) {
    case 'direct':
      start({
        send(message) {
          reader.push(structuredClone(message));
        },
        onDone() {},
      });
      break;
    case 'chunked': {
      const frames = createFrameDecoder({
        onMessage(message) {
          reader.push(message);
        },
      });
      start({
        send(message: Message) {
          const [header, data] = encodeFrame(message);
          for (const chunk of split(concat([header, data]), options.cuts ?? [], true)) {
            frames.push(chunk);
          }
        },
        onDone() {
          frames.end();
        },
      });
      break;
    }
    case 'web':
      done = fromWebStream(toWebStream(start, streamOptions), reader, readOptions);
      break;
    case 'response':
      done = fromResponse(toResponse(start, streamOptions), reader, readOptions);
      break;
    default:
      done = fromNodeStream(toNodeStream(start, streamOptions), reader, readOptions);
  }
  return { reader, writer, done };
}
