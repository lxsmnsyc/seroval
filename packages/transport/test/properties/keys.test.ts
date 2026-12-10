// oxlint-disable no-unsafe-type-assertion -- The decoded value is read as the value that was sent.
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { FUZZ_PARAMETERS } from '../../../seroval/test/properties/arbitraries';
import type { AsyncRoot } from '../../../seroval/test/properties/async-values';
import { createBinaryReader, createBinaryWriter } from '../../src/binary';
import { createJSONReader, createJSONWriter } from '../../src';
import { toCrossJSON } from 'seroval';
import type { Reader } from '../../src';
import { SerovalTransportError } from '../../src/message';
import type { Message } from '../../src/message';
import { settleAll, settleWithin, tick } from './support';
import { asyncRootArb, buildAsyncValue, findAsyncDifference } from './generators';

// Many values share one reader and one writer. Each value may be cancelled by
// either side, and its promise may be requested at any time.
interface Plan {
  root: AsyncRoot;
  writeAt: number;
  getAt: number;
  settledAt: number;
  readerCancelAt: number | undefined;
  writerCancelAt: number | undefined;
}

const planArb: fc.Arbitrary<Plan> = fc.record({
  root: asyncRootArb,
  writeAt: fc.nat({ max: 4 }),
  getAt: fc.nat({ max: 6 }),
  settledAt: fc.nat({ max: 6 }),
  readerCancelAt: fc.option(fc.nat({ max: 6 }), { nil: undefined }),
  writerCancelAt: fc.option(fc.nat({ max: 6 }), { nil: undefined }),
});

const SKIP = Symbol('skipped');

describe('many values on one reader and writer', () => {
  it('settles every promise of every key, however the keys are cancelled and requested', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('json', 'binary'),
        fc.array(planArb, { minLength: 1, maxLength: 4 }),
        fc.boolean(),
        async (format, plans, sharedRefs) => {
          const reader =
            format === 'json'
              ? createJSONReader({ sharedRefs })
              : createBinaryReader({ sharedRefs });
          const send = (message: Message): void => {
            reader.push(structuredClone(message));
          };
          const writer =
            format === 'json'
              ? createJSONWriter({ send, sharedRefs })
              : createBinaryWriter({ send, sharedRefs });
          const gets: Promise<unknown>[] = [];
          const settles: Promise<unknown>[] = [];
          for (let step = 0; step <= 6; step++) {
            for (let i = 0; i < plans.length; i++) {
              const plan = plans[i];
              const key = `k${i}`;
              if (plan.writeAt === step) {
                writer.write(key, buildAsyncValue(plan.root));
              }
              if (plan.getAt === step) {
                gets[i] = reader.get(key);
              }
              if (plan.settledAt === step) {
                settles[i] = reader.settled(key);
              }
              if (plan.writerCancelAt === step) {
                writer.cancel(key);
              }
              if (plan.readerCancelAt === step) {
                reader.cancel(key);
              }
            }
            await tick();
          }
          writer.flush();
          // The writer closes what is left, so every key ends one way or the other.
          writer.close();
          await tick();
          reader.end();
          for (let i = 0; i < plans.length; i++) {
            let value: unknown = SKIP;
            try {
              value = await settleWithin(gets[i], 'a value');
            } catch (error) {
              if (!(error instanceof Error)) {
                throw new Error('a value failed with something that is not an error', {
                  cause: error,
                });
              }
            }
            await settleWithin(
              settles[i].catch(() => {}),
              'a settled promise',
            );
            if (value !== SKIP) {
              await settleWithin(settleAll(value), 'what a value holds');
            }
          }
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('decodes each value on its own, whatever else is on the reader', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('json', 'binary'),
        fc.array(asyncRootArb, { minLength: 1, maxLength: 4 }),
        fc.boolean(),
        async (format, roots, sharedRefs) => {
          const reader =
            format === 'json'
              ? createJSONReader({ sharedRefs })
              : createBinaryReader({ sharedRefs });
          const send = (message: Message): void => {
            reader.push(structuredClone(message));
          };
          const writer =
            format === 'json'
              ? createJSONWriter({ send, sharedRefs })
              : createBinaryWriter({ send, sharedRefs });
          const keys: string[] = [];
          for (const root of roots) {
            keys.push(writer.push(buildAsyncValue(root)));
          }
          writer.flush();
          for (let i = 0; i < roots.length; i++) {
            const value = await settleWithin(reader.get(keys[i]), 'a value');
            const difference = await settleWithin(
              findAsyncDifference(value, roots[i]),
              'the decoded value',
            );
            if (difference) {
              throw new Error(`the decoded value differs at ${difference}`);
            }
            await settleWithin(reader.settled(keys[i]), 'a settled promise');
          }
          // Every key is requested and settled, so the reader holds none.
          if (reader.size !== 0) {
            throw new Error(`the reader still holds ${reader.size} keys`);
          }
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});

type WriterOp =
  | { kind: 'write'; key: string }
  | { kind: 'push' }
  | { kind: 'cancel'; key: string }
  | { kind: 'flush' }
  | { kind: 'close' };

const KEYS = ['0', '1', '2', '3', '01', '-1', '1.0', '', 'a', '4294967296'];

const writerOpArb: fc.Arbitrary<WriterOp> = fc.oneof(
  fc.record({ kind: fc.constant('write' as const), key: fc.constantFrom(...KEYS) }),
  fc.constant({ kind: 'push' as const }),
  fc.constantFrom({ kind: 'flush' as const }, { kind: 'close' as const }),
  fc.record({ kind: fc.constant('cancel' as const), key: fc.constantFrom(...KEYS) }),
);

describe('writer keys', () => {
  it('refuses a key that was used, and gives each push a key nobody used', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('json', 'binary'),
        fc.array(writerOpArb, { maxLength: 24 }),
        (format, ops) => {
          const sent: Message[] = [];
          const send = (message: Message): void => {
            sent.push(message);
          };
          const writer =
            format === 'json' ? createJSONWriter({ send }) : createBinaryWriter({ send });
          // The model: a key is used once it was written or pushed.
          const used = new Set<string>();
          let next = 0;
          const started: string[] = [];
          // After `flush` or `close`, the writer takes no more values.
          let finished = false;
          for (const op of ops) {
            if (op.kind === 'flush' || op.kind === 'close') {
              if (op.kind === 'flush') {
                writer.flush();
              } else {
                writer.close();
              }
              finished = true;
            } else if (op.kind === 'write' && finished) {
              writer.write(op.key, op.key);
            } else if (op.kind === 'write') {
              let error: unknown;
              try {
                writer.write(op.key, op.key);
              } catch (thrown) {
                error = thrown;
              }
              if (used.has(op.key)) {
                if (!(error instanceof SerovalTransportError)) {
                  throw new Error(`the key "${op.key}" was written twice`);
                }
              } else {
                if (error !== undefined) {
                  throw new Error('write threw', { cause: error });
                }
                used.add(op.key);
                started.push(op.key);
              }
            } else if (op.kind === 'push') {
              while (used.has(String(next))) {
                next++;
              }
              const key = writer.push('pushed');
              if (key !== String(next)) {
                throw new Error(`push used "${key}" instead of "${next}"`);
              }
              used.add(key);
              if (!finished) {
                started.push(key);
              }
            } else {
              // Cancelling a key that is done, or was never written, does nothing.
              writer.cancel(op.key);
            }
          }
          // Every value is a primitive, so each key sent its data and then its end.
          const keys: string[] = [];
          for (const message of sent) {
            if (message[0] === 0) {
              keys.push(message[1]);
            }
          }
          if (keys.join('|') !== started.join('|')) {
            throw new Error(
              `the writer sent the keys ${keys.join(',')} instead of ${started.join(',')}`,
            );
          }
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('sends nothing more for a value that was cancelled', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('json', 'binary'),
        asyncRootArb,
        fc.nat({ max: 5 }),
        async (format, root, ticks) => {
          const sent: Message[] = [];
          const send = (message: Message): void => {
            sent.push(message);
          };
          const writer =
            format === 'json' ? createJSONWriter({ send }) : createBinaryWriter({ send });
          writer.write('a', buildAsyncValue(root));
          for (let i = 0; i < ticks; i++) {
            await tick();
          }
          writer.cancel('a');
          const count = sent.length;
          for (let i = 0; i < 8; i++) {
            await tick();
          }
          if (sent.length !== count) {
            throw new Error('a cancelled value sent more messages');
          }
          // A value ends once: with its end, or with the cancel.
          let ends = 0;
          for (const message of sent) {
            if (message[0] !== 0) {
              ends++;
            }
          }
          if (ends !== 1) {
            throw new Error(`the value ended ${ends} times`);
          }
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('sends nothing after its signal aborts, and finishes once', () => {
    fc.assert(
      fc.property(fc.boolean(), fc.nat({ max: 4 }), fc.nat({ max: 4 }), (early, before, after) => {
        const controller = new AbortController();
        if (early) {
          controller.abort();
        }
        const sent: Message[] = [];
        let done = 0;
        const writer = createJSONWriter({
          send: (message) => {
            sent.push(message);
          },
          onDone: () => {
            done++;
          },
          signal: controller.signal,
        });
        for (let i = 0; i < before; i++) {
          writer.push(i);
        }
        const count = sent.length;
        controller.abort();
        for (let i = 0; i < after; i++) {
          writer.push(i);
        }
        writer.flush();
        writer.close();
        if (sent.length !== (early ? 0 : count) || done !== 1) {
          throw new Error(`the writer sent ${sent.length} messages and finished ${done} times`);
        }
      }),
      FUZZ_PARAMETERS,
    );
  });
});

type ReaderOp =
  | { kind: 'data' | 'done' | 'fail' | 'get' | 'settled' | 'cancel'; key: string }
  | { kind: 'end' };

const READER_KEYS = ['a', 'b', 'c', 'd'];

const readerOpArb: fc.Arbitrary<ReaderOp> = fc.oneof(
  {
    weight: 8,
    arbitrary: fc.record({
      kind: fc.constantFrom(
        'data' as const,
        'done' as const,
        'fail' as const,
        'get' as const,
        'settled' as const,
        'cancel' as const,
      ),
      key: fc.constantFrom(...READER_KEYS),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: 'end' as const }) },
);

interface ModelSlot {
  // 0 waiting, 1 open, 2 settled
  state: number;
  got: boolean;
  settled: boolean;
}

interface ReaderModel {
  readonly size: number;
  end: () => void;
  request: (kind: 'get' | 'settled', key: string) => void;
  cancel: (key: string) => void;
  message: (kind: 'data' | 'done' | 'fail', key: string) => boolean;
}

/** What the reader should hold for each key, from the messages and the calls it got. */
function createReaderModel(maxKeys: number): ReaderModel {
  const slots = new Map<string, ModelSlot>();
  const cancelled = new Set<string>();
  let ended = false;

  function release(key: string): void {
    const slot = slots.get(key);
    if (slot?.state === 2 && slot.got && slot.settled) {
      slots.delete(key);
    }
  }

  function countUnrequested(): number {
    let count = 0;
    for (const slot of slots.values()) {
      if (!slot.got && !slot.settled) {
        count++;
      }
    }
    return count;
  }

  // The slot a message uses, or undefined when the reader refuses to open one.
  function openSlot(key: string): ModelSlot | undefined {
    const existing = slots.get(key);
    if (existing) {
      return existing;
    }
    if (countUnrequested() >= maxKeys) {
      return undefined;
    }
    const slot = { state: 0, got: false, settled: false };
    slots.set(key, slot);
    return slot;
  }

  return {
    get size(): number {
      return slots.size + cancelled.size;
    },
    end(): void {
      if (!ended) {
        for (const slot of slots.values()) {
          slot.state = 2;
        }
      }
      ended = true;
      cancelled.clear();
    },
    request(kind: 'get' | 'settled', key: string): void {
      let slot = slots.get(key);
      if (!slot) {
        slot = { state: ended ? 2 : 0, got: false, settled: false };
        slots.set(key, slot);
      }
      if (kind === 'get') {
        slot.got = true;
      } else {
        slot.settled = true;
      }
      release(key);
    },
    cancel(key: string): void {
      const slot = slots.get(key);
      if (slot) {
        slots.delete(key);
        if (!ended && slot.state !== 2) {
          cancelled.add(key);
        }
      }
    },
    // Applies a message of the writer, and says whether the reader refuses it.
    message(kind: 'data' | 'done' | 'fail', key: string): boolean {
      if (ended) {
        return false;
      }
      if (cancelled.has(key)) {
        if (kind !== 'data') {
          cancelled.delete(key);
        }
        return false;
      }
      const slot = openSlot(key);
      if (!slot) {
        return true;
      }
      if (kind === 'data') {
        if (slot.state === 2) {
          return true;
        }
        slot.state = 1;
        return false;
      }
      if (slot.state === 2 || (kind === 'done' && slot.state === 0)) {
        return true;
      }
      slot.state = 2;
      release(key);
      return false;
    },
  };
}

function pushMessage(reader: Reader, message: unknown[]): unknown {
  try {
    reader.push(message);
  } catch (thrown) {
    return thrown;
  }
  return undefined;
}

describe('reader keys', () => {
  it('follows the messages and calls it gets, as the model does', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(readerOpArb, { maxLength: 30 }),
        fc.integer({ min: 1, max: 3 }),
        async (ops, maxKeys) => {
          const reader = createJSONReader({ maxKeys });
          const model = createReaderModel(maxKeys);
          const node = toCrossJSON(1);
          const promises: Promise<unknown>[] = [];
          for (const op of ops) {
            if (op.kind === 'end') {
              reader.end();
              model.end();
            } else if (op.kind === 'get' || op.kind === 'settled') {
              const promise = op.kind === 'get' ? reader.get(op.key) : reader.settled(op.key);
              promises.push(promise.catch(() => {}));
              model.request(op.kind, op.key);
            } else if (op.kind === 'cancel') {
              reader.cancel(op.key);
              model.cancel(op.key);
            } else {
              const message =
                op.kind === 'data' ? [0, op.key, node] : [op.kind === 'done' ? 1 : 2, op.key];
              const expectThrow = model.message(op.kind, op.key);
              const error = pushMessage(reader, message);
              if (expectThrow !== (error !== undefined)) {
                throw new Error(
                  `push of ${JSON.stringify(message)} ${expectThrow ? 'did not throw' : 'threw'}`,
                  { cause: error },
                );
              }
              if (error !== undefined && !(error instanceof SerovalTransportError)) {
                throw new Error('push threw', { cause: error });
              }
            }
            if (reader.size !== model.size) {
              throw new Error(`the reader holds ${reader.size} keys instead of ${model.size}`);
            }
          }
          reader.end();
          await settleWithin(Promise.all(promises), 'the promises of the reader');
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});
