import { describe, expect, it } from 'vitest';
import {
  Feature,
  compileJSON,
  createPlugin,
  crossSerializeAsync,
  crossSerializeStream,
  serializeAsync,
  toJSONAsync,
} from '../src';

async function settle(): Promise<void> {
  for (let i = 0; i < 2; i++) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  }
}

async function countUnhandled(run: () => unknown): Promise<number> {
  let count = 0;
  const onUnhandled = (): void => {
    count++;
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    await run();
    await settle();
    return count;
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
}

type Result = Record<string, Promise<unknown>>;

function isResult(value: unknown): value is Result {
  return typeof value === 'object' && value !== null;
}

function toResult(value: unknown): Result {
  if (!isResult(value)) {
    throw new TypeError('expected an object');
  }
  return value;
}

function evaluateVanilla(code: string): Result {
  // oxlint-disable-next-line eslint/no-new-func, typescript/no-implied-eval, typescript/no-unsafe-call -- evaluates the serialized output.
  const value: unknown = new Function('return ' + code)();
  return toResult(value);
}

function evaluateCrossChunk(refs: unknown[], code: string): unknown {
  // oxlint-disable-next-line eslint/no-new-func, typescript/no-implied-eval, typescript/no-unsafe-call -- evaluates the serialized output.
  const value: unknown = new Function('$R', 'return ' + code)(refs);
  return value;
}

function evaluateCross(refs: unknown[], code: string): Result {
  return toResult(evaluateCrossChunk(refs, code));
}

const FEATURE_VARIANTS = [
  ['default', 0],
  ['no ObjectAssign', Feature.ObjectAssign],
  ['no ErrorPrototypeStack', Feature.ErrorPrototypeStack],
  ['no AggregateError', Feature.AggregateError],
] as const;

class ThenableReason {
  readonly marker = true;
}

// A plugin can produce a rejection reason with a `then` that rejects.
const THENABLE_PLUGIN = createPlugin<ThenableReason, Record<string, never>>({
  tag: 'test/thenable-reason',
  test: (value) => value instanceof ThenableReason,
  parse: {
    sync: () => ({}),
    // oxlint-disable-next-line typescript/require-await -- The parse key must return a promise.
    async: async () => ({}),
  },
  serialize: () => '{then(r,j){j(new Error("then"))}}',
  deserialize: () => new ThenableReason(),
});

function createThenableRejection(): Record<string, unknown> {
  // oxlint-disable-next-line prefer-promise-reject-errors -- The reason is a thenable.
  return { ignored: Promise.reject(new ThenableReason()) };
}

function createCyclicRejection(): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  // oxlint-disable-next-line prefer-promise-reject-errors -- The rejection reason is the parent.
  root.self = Promise.reject(root);
  return root;
}

for (const [label, disabledFeatures] of FEATURE_VARIANTS) {
  describe('promises in generated code (' + label + ')', () => {
    it('serializeAsync: an ignored rejected promise is handled', async () => {
      const code = await serializeAsync(
        { ignored: Promise.reject(new Error('ignored')), n: 1 },
        { disabledFeatures },
      );
      expect(await countUnhandled(() => evaluateVanilla(code))).toBe(0);
    });

    it('serializeAsync: awaiting the promise still rejects with the reason', async () => {
      const code = await serializeAsync(
        { failed: Promise.reject(new Error('failed')) },
        { disabledFeatures },
      );
      const result = evaluateVanilla(code);
      await expect(result.failed).rejects.toThrow('failed');
    });

    it('serializeAsync: a rejection that points at its parent is handled', async () => {
      const code = await serializeAsync(createCyclicRejection(), { disabledFeatures });
      const holder: Result[] = [];
      const unhandled = await countUnhandled(() => {
        holder.push(evaluateVanilla(code));
      });
      expect(unhandled).toBe(0);
      await expect(holder[0].self).rejects.toBe(holder[0]);
    });

    it('serializeAsync: a rejection reason with a rejecting then is handled', async () => {
      const code = await serializeAsync(createThenableRejection(), {
        disabledFeatures,
        plugins: [THENABLE_PLUGIN],
      });
      expect(await countUnhandled(() => evaluateVanilla(code))).toBe(0);
    });

    it('compileJSON: an ignored rejected promise is handled', async () => {
      const json = await toJSONAsync(
        { ignored: Promise.reject(new Error('ignored')), n: 1 },
        { disabledFeatures },
      );
      const code = compileJSON(json);
      expect(await countUnhandled(() => evaluateVanilla(code))).toBe(0);
    });

    it('crossSerializeAsync: a rejection reason with a rejecting then is handled', async () => {
      const code = await crossSerializeAsync(createThenableRejection(), {
        disabledFeatures,
        plugins: [THENABLE_PLUGIN],
      });
      expect(await countUnhandled(() => evaluateCross([], code))).toBe(0);
    });

    it('crossSerializeAsync: an ignored rejected promise is handled', async () => {
      const code = await crossSerializeAsync(
        { ignored: Promise.reject(new Error('ignored')), n: 1 },
        { disabledFeatures },
      );
      expect(await countUnhandled(() => evaluateCross([], code))).toBe(0);
    });

    it('crossSerializeAsync: awaiting the promise still rejects with the reason', async () => {
      const code = await crossSerializeAsync(
        { failed: Promise.reject(new Error('failed')) },
        { disabledFeatures },
      );
      const result = evaluateCross([], code);
      await expect(result.failed).rejects.toThrow('failed');
    });

    it('crossSerializeAsync: a rejection that points at its parent is handled', async () => {
      const code = await crossSerializeAsync(createCyclicRejection(), { disabledFeatures });
      const holder: Result[] = [];
      const unhandled = await countUnhandled(() => {
        holder.push(evaluateCross([], code));
      });
      expect(unhandled).toBe(0);
      await expect(holder[0].self).rejects.toBe(holder[0]);
    });

    async function runStream(read: boolean): Promise<{ unhandled: number; reason: unknown }> {
      let reject!: (reason: unknown) => void;
      const pending = new Promise((_, rej) => {
        reject = rej;
      });
      const refs: unknown[] = [];
      let count = 0;
      let finished!: () => void;
      const done = new Promise<void>((resolve) => {
        finished = resolve;
      });
      let reason: unknown;
      let waiting: Promise<void> | undefined;
      const unhandled = await countUnhandled(async () => {
        crossSerializeStream(
          { late: pending },
          {
            disabledFeatures,
            onSerialize(chunk) {
              const value = evaluateCrossChunk(refs, chunk);
              count++;
              if (count === 1 && read) {
                waiting = toResult(value).late.then(
                  () => {},
                  (error: unknown) => {
                    reason = error;
                  },
                );
              }
            },
            onDone: finished,
          },
        );
        reject(new Error('late'));
        await done;
        await waiting;
      });
      return { unhandled, reason };
    }

    it('crossSerializeStream: a pending promise rejected by a later chunk is handled', async () => {
      const { unhandled } = await runStream(false);
      expect(unhandled).toBe(0);
    });

    it('crossSerializeStream: awaiting the pending promise still rejects with the reason', async () => {
      const { unhandled, reason } = await runStream(true);
      expect(unhandled).toBe(0);
      expect(reason).toBeInstanceOf(Error);
      expect(reason).toHaveProperty('message', 'late');
    });
  });
}
