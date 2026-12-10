// oxlint-disable no-unsafe-type-assertion -- The tests build malformed input on purpose.
import fc from 'fast-check';
import { Readable } from 'node:stream';
import { describe, it } from 'vitest';
import { FUZZ_PARAMETERS, valueArb } from '../../../seroval/test/properties/arbitraries';
import { asyncRootArb, buildAsyncValue } from '../../../seroval/test/properties/async-values';
import { fromBinaryStream, toBinaryStream } from '../../src/binary';
import type { Message } from '../../src/frame';
import { SerovalTransportError, encodeFrame } from '../../src/frame';
import { fromJSONStream, toJSONStream } from '../../src';
import { fromNodeStream } from '../../src/node';
import { fromResponse, fromWebStream } from '../../src/web';
import type { ValueReader } from '../../src/read';
import {
  type ByteMutation,
  type JSONMutation,
  byteMutationsArb,
  concat,
  cutsArb,
  expectDecoderError,
  jsonMutationsArb,
  mutateBytes,
  mutateJSON,
  settleAll,
  settleWithin,
  split,
} from './support';

// The `js` format is left out on purpose: its reader runs the messages with
// `eval`, so it is only for input from a trusted writer and is not fuzzed.
type Format = 'json' | 'binary';

const formatArb = fc.constantFrom<Format>('json', 'binary');

// A value that sends its first message at once, and more later.
const sourceArb = fc.oneof(
  valueArb.map((value) => ({ value })),
  asyncRootArb.map((root) => buildAsyncValue(root)),
);

/** Sends `value` with a writer, and returns every message once it is done. */
async function capture(format: Format, value: unknown): Promise<Message[]> {
  const messages: Message[] = [];
  const done = new Promise<void>((resolve) => {
    const sink = {
      send(message: Message) {
        messages.push(structuredClone(message));
      },
      onDone: resolve,
    };
    if (format === 'json') {
      toJSONStream(value, sink);
    } else {
      toBinaryStream(value, sink);
    }
  });
  await settleWithin(done, 'the writer');
  return messages;
}

function createReader(format: Format, maxKeys?: number): ValueReader<unknown> {
  return format === 'json' ? fromJSONStream({ maxKeys }) : fromBinaryStream({ maxKeys });
}

function encodeMessages(messages: Message[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const message of messages) {
    parts.push(...encodeFrame(message));
  }
  return concat(parts);
}

/** What a reader must do once its input stopped: settle every promise and stream it handed out. */
async function expectSettled(reader: ValueReader<unknown>): Promise<void> {
  reader.end();
  let value: unknown;
  try {
    value = await settleWithin(reader.value, 'the value');
  } catch (error) {
    expectDecoderError(error);
  }
  try {
    await settleWithin(reader.settled, 'the stream');
  } catch (error) {
    expectDecoderError(error);
  }
  await settleWithin(settleAll(value), 'what the value holds');
}

type MessageEdit =
  | {
      kind: 'json';
      at: number;
      mutations: JSONMutation[];
    }
  | { kind: 'bytes'; at: number; mutations: ByteMutation[] }
  | { kind: 'drop'; at: number }
  | { kind: 'repeat'; at: number }
  | { kind: 'redata'; at: number; data: unknown }
  | { kind: 'rekey'; at: number; key: string }
  | { kind: 'retype'; at: number; type: number };

const positionArb = fc.double({ min: 0, max: 1, noNaN: true });

const editArb = fc.oneof(
  fc.record({ kind: fc.constant('json' as const), at: positionArb, mutations: jsonMutationsArb }),
  fc.record({ kind: fc.constant('bytes' as const), at: positionArb, mutations: byteMutationsArb }),
  fc.record({ kind: fc.constant('drop' as const), at: positionArb }),
  fc.record({ kind: fc.constant('repeat' as const), at: positionArb }),
  fc.record({
    kind: fc.constant('redata' as const),
    at: positionArb,
    data: fc.oneof(fc.jsonValue({ maxDepth: 2 }), fc.uint8Array({ maxLength: 8 })),
  }),
  fc.record({
    kind: fc.constant('rekey' as const),
    at: positionArb,
    key: fc.constantFrom('0', '1', 'x', '__proto__'),
  }),
  fc.record({
    kind: fc.constant('retype' as const),
    at: positionArb,
    type: fc.integer({ min: -1, max: 4 }),
  }),
) as fc.Arbitrary<MessageEdit>;

function editMessages(messages: Message[], edits: MessageEdit[]): unknown[] {
  const result: unknown[] = [...messages];
  for (const edit of edits) {
    if (result.length === 0) {
      break;
    }
    const index = Math.min(result.length - 1, Math.floor(edit.at * result.length));
    const message = result[index] as unknown[];
    switch (edit.kind) {
      case 'redata':
        // Data that a writer of the other format would send.
        result[index] =
          Array.isArray(message) && message.length === 3
            ? [message[0], message[1], edit.data]
            : message;
        break;
      case 'drop':
        result.splice(index, 1);
        break;
      case 'repeat':
        result.splice(index, 0, message);
        break;
      case 'rekey':
        result[index] = Array.isArray(message)
          ? [message[0], edit.key, ...message.slice(2)]
          : message;
        break;
      case 'retype':
        result[index] = Array.isArray(message) ? [edit.type, ...message.slice(1)] : message;
        break;
      case 'bytes':
        // A binary message holds bytes as its data.
        if (Array.isArray(message) && message[2] instanceof Uint8Array) {
          result[index] = [message[0], message[1], mutateBytes(message[2], edit.mutations)];
        }
        break;
      default:
        // JSON cannot hold bytes, so a message of a binary writer is skipped.
        if (Array.isArray(message) && !(message[2] instanceof Uint8Array)) {
          result[index] = mutateJSON(message, edit.mutations);
        }
    }
  }
  return result;
}

describe('untrusted messages', () => {
  it('fail with a seroval error or settle, and leave nothing waiting', async () => {
    await fc.assert(
      fc.asyncProperty(
        formatArb,
        sourceArb,
        fc.array(editArb, { minLength: 1, maxLength: 4 }),
        fc.option(fc.integer({ min: 1, max: 3 }), { nil: undefined }),
        async (format, source, edits, maxKeys) => {
          const messages = await capture(format, source);
          const reader = createReader(format, maxKeys);
          for (const message of editMessages(messages, edits)) {
            try {
              reader.push(message);
            } catch (error) {
              // A reader that threw cannot trust the writer anymore.
              expectDecoderError(error);
              reader.end(error);
              break;
            }
          }
          await expectSettled(reader);
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('refuse a message that is not exactly a message', async () => {
    await fc.assert(
      fc.asyncProperty(
        formatArb,
        fc.oneof(
          fc.constantFrom(0, 1, 2),
          fc.integer({ min: -2, max: 4 }),
          fc.string({ maxLength: 2 }),
        ),
        fc.oneof(fc.string({ maxLength: 4 }), fc.integer(), fc.constant(null)),
        fc.array(fc.jsonValue({ maxDepth: 1 }), { maxLength: 3 }),
        async (format, type, key, rest) => {
          const message = [type, key, ...rest];
          // The shape that the reader accepts: data has one field, an end has none.
          const valid =
            typeof key === 'string' &&
            (type === 0 ? rest.length === 1 : (type === 1 || type === 2) && rest.length === 0);
          const reader = createReader(format);
          let error: unknown;
          try {
            reader.push(message);
          } catch (thrown) {
            error = thrown;
          }
          if (!valid && !(error instanceof SerovalTransportError)) {
            throw new Error(`${JSON.stringify(message)} must be refused as a message`);
          }
          // A valid message may still fail to decode, with a seroval error.
          if (valid && error !== undefined) {
            expectDecoderError(error);
          }
          await expectSettled(reader);
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('refuse anything that is not a message', async () => {
    await fc.assert(
      fc.asyncProperty(formatArb, fc.jsonValue({ maxDepth: 3 }), async (format, json) => {
        const reader = createReader(format);
        try {
          reader.push(json);
        } catch (error) {
          expectDecoderError(error);
        }
        await expectSettled(reader);
      }),
      FUZZ_PARAMETERS,
    );
  });
});

type Carrier = 'web' | 'node' | 'response';

const carrierArb = fc.constantFrom<Carrier>('web', 'node', 'response');

/** Reads `chunks` with the decoder of `carrier` into `reader`. */
async function readChunks(
  carrier: Carrier,
  chunks: Uint8Array[],
  reader: ValueReader<unknown>,
  onError: (error: unknown) => void,
  options: { maxFrameSize?: number; status?: number | 'empty' },
): Promise<void> {
  const readOptions = { onError, maxFrameSize: options.maxFrameSize };
  if (carrier === 'node') {
    return fromNodeStream(Readable.from(chunks, { objectMode: false }), reader, readOptions);
  }
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk) {
        controller.enqueue(chunk);
      } else {
        controller.close();
      }
    },
  });
  if (carrier === 'web') {
    return fromWebStream(stream, reader, readOptions);
  }
  if (options.status === 'empty') {
    return fromResponse(new Response(null), reader, readOptions);
  }
  return fromResponse(new Response(stream, { status: options.status }), reader, readOptions);
}

describe('untrusted streams', () => {
  it('end the reader with a seroval error on bytes that are cut, changed or random', async () => {
    await fc.assert(
      fc.asyncProperty(
        formatArb,
        carrierArb,
        sourceArb,
        fc.oneof(
          fc.record({ kind: fc.constant('mutate' as const), mutations: byteMutationsArb }),
          fc.record({
            kind: fc.constant('random' as const),
            bytes: fc.uint8Array({ maxLength: 64 }),
          }),
          fc.record({ kind: fc.constant('plain' as const) }),
        ),
        cutsArb,
        fc.boolean(),
        fc.constantFrom<number | 'empty'>(200, 201, 404, 500, 'empty'),
        fc.constantFrom(undefined, 16, 1024),
        async (format, carrier, source, damage, cuts, empties, status, maxFrameSize) => {
          const bytes = encodeMessages(await capture(format, source));
          let input = bytes;
          if (damage.kind === 'mutate') {
            input = mutateBytes(bytes, damage.mutations);
          } else if (damage.kind === 'random') {
            input = damage.bytes;
          }
          const reader = createReader(format);
          const errors: unknown[] = [];
          await settleWithin(
            readChunks(
              carrier,
              split(input, cuts, empties),
              reader,
              (error) => {
                errors.push(error);
              },
              {
                maxFrameSize,
                status: carrier === 'response' ? status : undefined,
              },
            ),
            'the reader',
          );
          for (const error of errors) {
            expectDecoderError(error);
          }
          // The stream ended, so nothing can be left waiting, with no call to `end`.
          let value: unknown;
          try {
            value = await settleWithin(reader.value, 'the value');
          } catch (error) {
            expectDecoderError(error);
          }
          try {
            await settleWithin(reader.settled, 'the stream');
          } catch (error) {
            expectDecoderError(error);
          }
          await settleWithin(settleAll(value), 'what the value holds');
          if (
            damage.kind === 'plain' &&
            maxFrameSize === undefined &&
            status !== 404 &&
            status !== 500 &&
            status !== 'empty'
          ) {
            // An undamaged stream decodes cleanly.
            if (errors.length > 0) {
              throw new Error('an undamaged stream reported an error');
            }
          }
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});

describe('untrusted Node streams', () => {
  it('end the reader with a transport error on chunks that are not bytes', async () => {
    await fc.assert(
      fc.asyncProperty(
        formatArb,
        sourceArb,
        fc.oneof(
          fc.string({ maxLength: 8 }),
          fc.integer(),
          fc.boolean(),
          fc.object({ maxDepth: 1 }),
        ),
        fc.nat({ max: 3 }),
        async (format, source, odd, before) => {
          const bytes = encodeMessages(await capture(format, source));
          const chunks: unknown[] = split(bytes, [], false).slice(0, before);
          chunks.push(odd);
          const reader = createReader(format);
          const errors: unknown[] = [];
          await settleWithin(
            fromNodeStream(Readable.from(chunks, { objectMode: true }), reader, {
              onError(error) {
                errors.push(error);
              },
            }),
            'the reader',
          );
          if (errors.length !== 1 || !(errors[0] instanceof SerovalTransportError)) {
            throw new Error('a chunk that is not bytes must end the reader with a transport error');
          }
          await expectSettled(reader);
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});
