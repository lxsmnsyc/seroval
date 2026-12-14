// oxlint-disable no-unsafe-type-assertion -- The decoded value is read as the value that was sent.
import fc from 'fast-check';
import {
  SerovalError,
  crossSerialize,
  crossSerializeAsync,
  serialize,
  serializeAsync,
  toCrossJSON,
  toJSON,
} from 'seroval';
import { describe, expect, it } from 'vitest';
import { FUZZ_PARAMETERS, isAdoptedValue } from '../../../seroval/test/properties/arbitraries';
import { type CompareOptions, findDifferenceAsync } from './compare';
import {
  ASYNC_MODES,
  type Mode,
  STREAM_MODES,
  SYNC_MODES,
  binaryRoundTrip,
  cutsArb,
} from './modes';
import { PLUGINS } from './plugins';
import { expectNoUnhandled, resetUnhandled, watchUnhandled } from './unhandled';
import {
  asyncOnlyArb,
  asyncPluginArb,
  asyncValueArb,
  bytesOnlyArb,
  streamPluginArb,
  streamValueArb,
  syncPluginArb,
  syncValueArb,
} from './values';

watchUnhandled();

async function expectSame(
  actual: unknown,
  expected: unknown,
  options: CompareOptions,
): Promise<void> {
  const difference = await findDifferenceAsync(actual, expected, options);
  if (difference) {
    throw new Error(`the decoded value differs at ${difference}`);
  }
}

// The root is an object: a mode that streams keeps a primitive root as it is,
// with no reference to read it from.
async function expectRoundTrip(mode: Mode, value: unknown): Promise<void> {
  const input = { value };
  await expectSame(await mode.run(input), input, mode);
}

const CLOSING_TAG = /<\/script|<!--/i;
const LINE_SEPARATORS = new RegExp(`[${String.fromCharCode(0x2028, 0x2029)}]`);

function expectScriptSafe(output: string): void {
  expect(output).not.toMatch(CLOSING_TAG);
  expect(output).not.toMatch(LINE_SEPARATORS);
}

// A value alone, or among the values of the core generator.
const anySyncArb = fc.oneof(syncPluginArb, syncValueArb);
const anyAsyncArb = fc.oneof(asyncPluginArb, asyncValueArb);
const anyStreamArb = fc.oneof(streamPluginArb, streamValueArb);

// A promise never holds a value that `resolve` would adopt.
const promisedArb = fc
  .oneof(asyncPluginArb, asyncValueArb)
  .filter((value) => !isAdoptedValue(value));

describe('round trip, synchronous modes', () => {
  for (const mode of SYNC_MODES) {
    it(mode.name, async () => {
      await fc.assert(
        fc.asyncProperty(anySyncArb, async (value) => {
          await expectRoundTrip(mode, value);
        }),
        FUZZ_PARAMETERS,
      );
    });
  }

  it('keeps a plugin value shared', async () => {
    await fc.assert(
      fc.asyncProperty(syncPluginArb, async (plugin) => {
        for (const mode of SYNC_MODES) {
          await expectRoundTrip(mode, [plugin, { again: plugin }, plugin]);
        }
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('writes output that is safe inside a script tag', () => {
    fc.assert(
      fc.property(anySyncArb, (value) => {
        expectScriptSafe(serialize(value, { plugins: PLUGINS }));
        expectScriptSafe(crossSerialize(value, { plugins: PLUGINS }));
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('refuses a plugin value that needs its bytes read only with a Seroval error', () => {
    fc.assert(
      fc.property(
        fc.oneof(asyncOnlyArb, fc.array(asyncOnlyArb, { minLength: 1, maxLength: 3 })),
        (value) => {
          for (const run of [
            () => serialize(value, { plugins: PLUGINS }),
            () => crossSerialize(value, { plugins: PLUGINS }),
            () => toJSON(value, { plugins: PLUGINS }),
            () => toCrossJSON(value, { plugins: PLUGINS }),
          ]) {
            expect(run).toThrow(SerovalError);
          }
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});

describe('round trip, async modes', () => {
  for (const mode of ASYNC_MODES) {
    it(mode.name, async () => {
      resetUnhandled();
      await fc.assert(
        fc.asyncProperty(anyAsyncArb, async (value) => {
          await expectRoundTrip(mode, value);
          await expectNoUnhandled();
        }),
        FUZZ_PARAMETERS,
      );
    });
  }

  it('keeps a plugin value shared', async () => {
    await fc.assert(
      fc.asyncProperty(asyncPluginArb, async (plugin) => {
        for (const mode of ASYNC_MODES) {
          await expectRoundTrip(mode, [plugin, { again: plugin }, plugin]);
        }
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('keeps a plugin value inside a promise', async () => {
    resetUnhandled();
    await fc.assert(
      fc.asyncProperty(promisedArb, async (value) => {
        for (const mode of ASYNC_MODES) {
          const decoded = (await mode.run({ value: Promise.resolve(value) })) as {
            value: Promise<unknown>;
          };
          await expectSame(await decoded.value, value, mode);
        }
        await expectNoUnhandled();
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('writes output that is safe inside a script tag', async () => {
    await fc.assert(
      fc.asyncProperty(anyAsyncArb, async (value) => {
        expectScriptSafe(await serializeAsync(value, { plugins: PLUGINS }));
        expectScriptSafe(await crossSerializeAsync(value, { plugins: PLUGINS }));
      }),
      FUZZ_PARAMETERS,
    );
  });
});

describe('round trip, streaming modes', () => {
  for (const mode of STREAM_MODES) {
    it(mode.name, async () => {
      resetUnhandled();
      await fc.assert(
        fc.asyncProperty(anyStreamArb, async (value) => {
          await expectRoundTrip(mode, value);
          await expectNoUnhandled();
        }),
        FUZZ_PARAMETERS,
      );
    });
  }

  it('keeps a plugin value shared', async () => {
    await fc.assert(
      fc.asyncProperty(streamPluginArb, async (plugin) => {
        for (const mode of STREAM_MODES) {
          await expectRoundTrip(mode, [plugin, { again: plugin }, plugin]);
        }
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('keeps a plugin value inside a promise', async () => {
    resetUnhandled();
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(streamPluginArb, streamValueArb).filter((value) => !isAdoptedValue(value)),
        async (value) => {
          for (const mode of STREAM_MODES) {
            const decoded = (await mode.run({ value: Promise.resolve(value) })) as {
              value: Promise<unknown>;
            };
            await expectSame(await decoded.value, value, mode);
          }
          await expectNoUnhandled();
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('refuses a Blob or a File only with a Seroval error', async () => {
    await fc.assert(
      fc.asyncProperty(bytesOnlyArb, async (value) => {
        for (const mode of STREAM_MODES) {
          await expect(Promise.resolve().then(() => mode.run({ value }))).rejects.toThrow(
            SerovalError,
          );
        }
      }),
      FUZZ_PARAMETERS,
    );
  });
});

describe('round trip, binary mode', () => {
  for (const session of [false, true]) {
    it(session ? 'a deserializer session' : 'serialize and deserialize', async () => {
      resetUnhandled();
      await fc.assert(
        fc.asyncProperty(anyAsyncArb, cutsArb, async (value, cuts) => {
          const input = { value };
          await expectSame(await binaryRoundTrip(input, cuts, session), input, {
            signals: 'eventually',
          });
          await expectNoUnhandled();
        }),
        FUZZ_PARAMETERS,
      );
    });
  }

  it('keeps a plugin value shared', async () => {
    await fc.assert(
      fc.asyncProperty(asyncPluginArb, cutsArb, async (plugin, cuts) => {
        const input = [plugin, { again: plugin }, plugin];
        await expectSame(await binaryRoundTrip(input, cuts, false), input, {
          signals: 'eventually',
        });
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('keeps a plugin value inside a promise', async () => {
    resetUnhandled();
    await fc.assert(
      fc.asyncProperty(promisedArb, cutsArb, async (value, cuts) => {
        const decoded = (await binaryRoundTrip({ value: Promise.resolve(value) }, cuts, false)) as {
          value: Promise<unknown>;
        };
        await expectSame(await decoded.value, value, { signals: 'eventually' });
        await expectNoUnhandled();
      }),
      FUZZ_PARAMETERS,
    );
  });
});
