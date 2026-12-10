// oxlint-disable no-unsafe-type-assertion -- The decoded value is read as the value that was sent.
import fc from 'fast-check';
import { createStream } from 'seroval';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { FUZZ_PARAMETERS } from '../../../seroval/test/properties/arbitraries';
import { asyncRootArb, buildAsyncValue } from '../../../seroval/test/properties/async-values';
import { carrierArb, connect, formatArb } from './pipelines';
import { settleAll, settleWithin, tick } from './support';

beforeAll(() => {
  (globalThis as { self?: unknown }).self = globalThis;
});
afterAll(() => {
  delete (globalThis as { self?: unknown }).self;
});

type Stop =
  | 'writer-close'
  | 'writer-cancel'
  | 'writer-signal'
  | 'reader-end'
  | 'reader-signal'
  | 'aborted-first';

const stopArb = fc.constantFrom<Stop>(
  'writer-close',
  'writer-cancel',
  'writer-signal',
  'reader-end',
  'reader-signal',
  'aborted-first',
);

describe('stopping a stream half way', () => {
  it('settles every promise and stream, however and whenever it stops', async () => {
    await fc.assert(
      fc.asyncProperty(
        formatArb,
        carrierArb,
        asyncRootArb,
        stopArb,
        fc.nat({ max: 8 }),
        fc.boolean(),
        async (format, carrier, root, stop, ticks, withReason) => {
          const reason = withReason ? new RangeError('stopped') : undefined;
          const writerSignal = new AbortController();
          const readerSignal = new AbortController();
          // Two sources that never settle, so only the stop can settle them.
          const value = {
            ...buildAsyncValue(root),
            never: new Promise<void>(() => {}),
            open: createStream<number>(),
          };
          // A signal that aborted before the stream starts stops it at once.
          if (stop === 'aborted-first') {
            readerSignal.abort(reason);
          }
          const connection = connect(format, carrier, value, {
            signal: readerSignal.signal,
            writerSignal: writerSignal.signal,
          });
          for (let i = 0; i < ticks; i++) {
            await tick();
          }
          switch (stop) {
            case 'writer-close':
              connection.writer.close(reason);
              break;
            case 'writer-cancel':
              connection.writer.cancel('0', reason);
              break;
            case 'writer-signal':
              writerSignal.abort(reason);
              break;
            case 'reader-end':
              connection.reader.end(reason);
              break;
            default:
              // A carrier that is not a stream does not listen to the signal.
              readerSignal.abort(reason);
          }
          // Without a stream, the app ends the reader when its link closes.
          if (carrier === 'direct' || carrier === 'chunked') {
            await tick();
            connection.reader.end(reason);
          }
          let decoded: unknown;
          try {
            decoded = await settleWithin(connection.reader.value, 'the value');
          } catch (error) {
            if (!(error instanceof Error)) {
              throw new Error('the value failed with something that is not an error', {
                cause: error,
              });
            }
          }
          await settleWithin(settleAll(decoded), 'what the value holds');
          // `settled` rejects, since `never` could not settle on its own.
          const rejected = await settleWithin(connection.reader.settled, 'the stream').then(
            () => false,
            () => true,
          );
          if (!rejected) {
            throw new Error('a value that never settled reported that it settled');
          }
          // `end` stops the reader, not the stream: only the writer, or the
          // signal of the reading function, stops that.
          if (stop === 'reader-end') {
            connection.writer.close(reason);
          }
          await settleWithin(connection.done, 'the carrier');
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});
