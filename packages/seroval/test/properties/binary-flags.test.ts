import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import * as binary from '../../src/binary';
import { SerovalBinaryType } from '../../src/binary/nodes';
import { FUZZ_PARAMETERS } from './arbitraries';

// Once a value is handed to the application, input that arrives later must not
// change whether it can be modified.

function u32(value: number): number[] {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, value >>> 24];
}

function node(type: SerovalBinaryType, ...fields: number[]): number[] {
  const bytes: number[] = [type];
  for (const field of fields) {
    bytes.push(...u32(field));
  }
  return bytes;
}

function flagNode(id: number, flag: number): number[] {
  return [SerovalBinaryType.ObjectFlag, ...u32(id), flag];
}

const PREAMBLE = [SerovalBinaryType.Preamble, 1];
const TARGET = 1;
const PROMISE = 2;
const FILLER = 3;

const containerArb = fc.constantFrom(
  node(SerovalBinaryType.Object, TARGET),
  node(SerovalBinaryType.NullConstructor, TARGET),
  node(SerovalBinaryType.Array, TARGET, 0),
  node(SerovalBinaryType.Map, TARGET),
  node(SerovalBinaryType.Set, TARGET),
);

const flagArb = fc.integer({ min: 1, max: 3 });
const pending = node(SerovalBinaryType.Pending, TARGET, 0);

function getState(value: unknown): string {
  return [Object.isExtensible(value), Object.isSealed(value), Object.isFrozen(value)].join();
}

/** Lets every reaction to the bytes pushed so far run. */
async function flush(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

/** Pushes each chunk, and returns the state of `delivered` when it arrived and at the end. */
async function observe(
  chunks: number[][],
  nested: boolean,
  later: number[][] = [],
): Promise<{ first: string | undefined; last: string | undefined; failed: boolean }> {
  const session = binary.createDeserializer();
  let delivered: { value: unknown } | undefined;
  let first: string | undefined;
  let failed = false;

  function receive(value: unknown): void {
    delivered = { value };
    first = getState(value);
  }

  function ignore(): void {
    // `push` throws the error too.
  }

  async function pushAll(
    payload: binary.DeserializerPayload<unknown>,
    parts: number[][],
  ): Promise<void> {
    try {
      for (const part of parts) {
        payload.push(Uint8Array.from(part));
        await flush();
      }
      payload.end();
    } catch {
      failed = true;
    }
    await flush();
  }

  const payload = session.open<unknown>();
  payload.result.then((result) => {
    if (nested && result.value instanceof Promise) {
      result.value.then(receive, ignore);
    } else {
      receive(result.value);
    }
  }, ignore);
  await pushAll(payload, chunks);
  if (later.length > 0) {
    const next = session.open<unknown>();
    next.result.catch(ignore);
    await pushAll(next, later);
  }
  return { first, last: delivered && getState(delivered.value), failed };
}

/** Cuts the nodes into chunks, before each node whose cut is set. */
function cutNodes(nodes: number[][], cuts: boolean[]): number[][] {
  const chunks: number[][] = [[...PREAMBLE]];
  for (let i = 0; i < nodes.length; i++) {
    if (cuts[i % cuts.length]) {
      chunks.push([]);
    }
    chunks[chunks.length - 1].push(...nodes[i]);
  }
  return chunks;
}

const cutsArb = fc.array(fc.boolean(), { minLength: 6, maxLength: 6 });

describe('binary object flags', () => {
  it('rejects a flag from a later payload', async () => {
    await fc.assert(
      fc.asyncProperty(containerArb, flagArb, async (container, flag) => {
        const { first, last, failed } = await observe(
          [[...PREAMBLE, ...container, ...pending, ...node(SerovalBinaryType.Root, TARGET)]],
          false,
          [[...PREAMBLE, ...flagNode(TARGET, flag)]],
        );
        expect(first).toBeDefined();
        expect(last).toBe(first);
        expect(failed).toBe(true);
      }),
      { ...FUZZ_PARAMETERS, numRuns: Math.min(FUZZ_PARAMETERS.numRuns ?? 100, 300) },
    );
  });

  it('keeps the state of a delivered value, wherever the flag and the cuts are', async () => {
    await fc.assert(
      fc.asyncProperty(
        containerArb,
        flagArb,
        fc.boolean(),
        fc.nat({ max: 4 }),
        fc.nat({ max: 4 }),
        cutsArb,
        async (container, flag, nested, handOver, position, cuts) => {
          // The node that hands the value over may come before the node that
          // closes it, and the flag may be anywhere after the declaration.
          const nodes = [pending, [SerovalBinaryType.Constant, ...u32(FILLER), 1]];
          nodes.splice(
            handOver % (nodes.length + 1),
            0,
            nested
              ? node(SerovalBinaryType.PromiseSuccess, PROMISE, TARGET)
              : node(SerovalBinaryType.Root, TARGET),
          );
          nodes.splice(position % (nodes.length + 1), 0, flagNode(TARGET, flag));
          nodes.unshift(container);
          if (nested) {
            nodes.unshift(
              node(SerovalBinaryType.Promise, PROMISE),
              node(SerovalBinaryType.Root, PROMISE),
            );
          }
          const { first, last } = await observe(cutNodes(nodes, cuts), nested);
          expect(last).toBe(first);
        },
      ),
      { ...FUZZ_PARAMETERS, numRuns: Math.min(FUZZ_PARAMETERS.numRuns ?? 100, 1000) },
    );
  });

  it('applies the flag that follows the close of a container, before it is delivered', async () => {
    await fc.assert(
      fc.asyncProperty(containerArb, flagArb, cutsArb, async (container, flag, cuts) => {
        const nodes = [
          container,
          node(SerovalBinaryType.Root, TARGET),
          pending,
          flagNode(TARGET, flag),
        ];
        const { first, last, failed } = await observe(cutNodes(nodes, cuts), false);
        expect(failed).toBe(false);
        expect(first).toMatch(/^false/);
        expect(last).toBe(first);
      }),
      { ...FUZZ_PARAMETERS, numRuns: Math.min(FUZZ_PARAMETERS.numRuns ?? 100, 300) },
    );
  });
});
