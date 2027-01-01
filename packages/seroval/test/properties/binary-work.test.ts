// oxlint-disable no-unsafe-type-assertion -- The test plugin reads its own payload back.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { SerovalBinaryWorkLimitError, SerovalError, createPlugin } from '../../src';
import * as binary from '../../src/binary';
import { FUZZ_PARAMETERS } from './arbitraries';
import { decode, encode } from './binary';

// The work a binary decoder does must grow with its input. Many small nodes
// must not make it walk one large value again and again, or hand one long
// string to many plugin values to parse.

class Source {
  constructor(public text: string) {}
}

class Sink {
  constructor(public source: unknown) {}
}

class Link {
  constructor(
    public label: string,
    public next: Link | null,
  ) {}
}

class List {
  constructor(public items: number[]) {}
}

class Text {
  constructor(public text: string) {}
}

const WORK_PARAMETERS: fc.Parameters<unknown> = { ...FUZZ_PARAMETERS, numRuns: 5 };

// Bytes of repeated plugin input allowed per byte of input, past a free amount.
const REPEATED_BYTES_PER_BYTE = 64;
const FREE_REPEATED_BYTES = 64 * 1024 * 1024;

class Writer {
  private readonly parts: Uint8Array[] = [];

  byte(value: number): this {
    this.parts.push(Uint8Array.of(value));
    return this;
  }

  uint(value: number): this {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value, true);
    this.parts.push(bytes);
    return this;
  }

  string(id: number, value: string): this {
    const encoded = new TextEncoder().encode(value);
    this.byte(4).uint(id).uint(encoded.length);
    this.parts.push(encoded);
    return this;
  }

  bytes(): Uint8Array {
    let length = 0;
    for (const part of this.parts) {
      length += part.length;
    }
    const result = new Uint8Array(length);
    let offset = 0;
    for (const part of this.parts) {
      result.set(part, offset);
      offset += part.length;
    }
    return result;
  }
}

const NODE_PREAMBLE = 0;
const NODE_ROOT = 1;
const NODE_OBJECT_ASSIGN = 7;
const NODE_ARRAY_ASSIGN = 8;
const NODE_ARRAY = 10;
const NODE_PLUGIN = 17;
const NODE_OBJECT = 18;
const NODE_PROMISE = 31;
const NODE_PENDING = 38;

// A plugin whose value waits on a promise that never settles, and a plugin
// that only reads its payload.
const BlockedPlugin = createPlugin<object, never, { value: unknown }>({
  tag: 'test/blocked',
  test: () => false,
  parse: {},
  serialize: () => '',
  deserialize: () => undefined as never,
  binary: {
    serialize: () => ({ value: undefined }),
    deserialize: () => ({}),
  },
});

const ReaderPlugin = createPlugin<object, never, unknown>({
  tag: 'test/reader',
  test: () => false,
  parse: {},
  serialize: () => '',
  deserialize: () => undefined as never,
  binary: {
    serialize: () => undefined,
    deserialize: () => ({}),
  },
});

/**
 * An array of `size` items, the first a plugin value that waits on a promise
 * that never settles, so the array never completes. Then `plugins` plugin
 * values whose payloads all hold that array.
 */
function buildBlockedWalk(plugins: number, size: number, blocked: boolean): Uint8Array {
  const w = new Writer().byte(NODE_PREAMBLE).byte(1);
  w.string(1, BlockedPlugin.tag).string(2, ReaderPlugin.tag).string(3, 'value');
  w.string(4, 'items').string(5, '');
  let first = 5;
  if (blocked) {
    w.byte(NODE_PROMISE).uint(6);
    w.byte(NODE_OBJECT).uint(7).byte(NODE_OBJECT_ASSIGN).uint(7).uint(3).uint(6);
    w.byte(NODE_PENDING).uint(7).uint(1);
    w.byte(NODE_PLUGIN).uint(8).uint(1).uint(7);
    first = 8;
  }
  w.byte(NODE_ARRAY).uint(9).uint(size);
  w.byte(NODE_ARRAY_ASSIGN).uint(9).uint(0).uint(first);
  for (let i = 1; i < size; i++) {
    w.byte(NODE_ARRAY_ASSIGN).uint(9).uint(i).uint(5);
  }
  w.byte(NODE_PENDING).uint(9).uint(size);
  w.byte(NODE_OBJECT).uint(10).byte(NODE_OBJECT_ASSIGN).uint(10).uint(4).uint(9);
  w.byte(NODE_PENDING).uint(10).uint(1);
  for (let i = 0; i < plugins; i++) {
    w.byte(NODE_PLUGIN)
      .uint(100 + i)
      .uint(2)
      .uint(10);
  }
  w.byte(NODE_ROOT).uint(5);
  return w.bytes();
}

function timePush(bytes: Uint8Array): number {
  const session = binary.createDeserializer({
    plugins: [BlockedPlugin, ReaderPlugin],
    onError() {},
  });
  const payload = session.open({ onError() {} });
  payload.result.catch(() => {});
  const start = performance.now();
  try {
    payload.push(bytes);
  } catch (error) {
    expect(error).toBeInstanceOf(SerovalError);
  }
  const elapsed = performance.now() - start;
  session.abort(new Error('done'));
  return elapsed;
}

describe('binary decoder work grows with the input', () => {
  it('waits of many plugin values on one blocked value', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 80_000, max: 100_000 }),
        fc.integer({ min: 80_000, max: 100_000 }),
        (plugins, size) => {
          // The same nodes without the blocked value are the baseline.
          const baseline = timePush(buildBlockedWalk(plugins, size, false));
          const blocked = timePush(buildBlockedWalk(plugins, size, true));
          expect(blocked).toBeLessThan(baseline * 8 + 200);
        },
      ),
      WORK_PARAMETERS,
    );
  });

  it('repeated checks of a plugin payload that is not closed', () => {
    fc.assert(
      fc.property(fc.integer({ min: 50_000, max: 100_000 }), (size) => {
        // An array whose last item is an object that never closes, then many
        // tiny payloads that each name the array as a plugin payload.
        const w = new Writer().byte(NODE_PREAMBLE).byte(1);
        w.string(2, ReaderPlugin.tag).string(5, '');
        w.byte(NODE_OBJECT).uint(11);
        w.byte(NODE_ARRAY).uint(9).uint(size);
        for (let i = 0; i < size - 1; i++) {
          w.byte(NODE_ARRAY_ASSIGN).uint(9).uint(i).uint(5);
        }
        w.byte(NODE_ARRAY_ASSIGN)
          .uint(9)
          .uint(size - 1)
          .uint(11);
        w.byte(NODE_PENDING).uint(9).uint(size);
        const errors: unknown[] = [];
        const session = binary.createDeserializer({
          plugins: [ReaderPlugin],
          onError(error) {
            errors.push(error);
          },
        });
        function pushPayload(bytes: Uint8Array): void {
          const payload = session.open({
            onError(error) {
              errors.push(error);
            },
          });
          payload.result.catch(() => {});
          try {
            payload.push(bytes);
          } catch (error) {
            errors.push(error);
          }
        }
        pushPayload(w.bytes());
        for (let i = 0; i < 300; i++) {
          const payload = new Writer().byte(NODE_PREAMBLE).byte(1);
          payload
            .byte(NODE_PLUGIN)
            .uint(1000 + i)
            .uint(2)
            .uint(9);
          pushPayload(payload.bytes());
        }
        session.abort(new Error('done'));
        let limited = false;
        for (const error of errors) {
          expect(error).toBeInstanceOf(SerovalError);
          if (error instanceof SerovalBinaryWorkLimitError) {
            limited = true;
          }
        }
        expect(limited).toBe(true);
      }),
      WORK_PARAMETERS,
    );
  });

  it('many plugin values sharing one large value', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 5_000, max: 20_000 }),
        fc.integer({ min: 300, max: 1_000 }),
        async (size, count) => {
          const ListPlugin = createPlugin<List, never, { items: number[] }>({
            tag: 'test/list',
            test: (value) => value instanceof List,
            parse: {},
            serialize: () => '',
            deserialize: () => undefined as never,
            binary: {
              serialize: (value) => ({ items: value.items }),
              deserialize: (data) => new List(data.items),
            },
          });
          const items: number[] = [];
          for (let i = 0; i < size; i++) {
            items.push(i);
          }
          const values: List[] = [];
          for (let i = 0; i < count; i++) {
            values.push(new List(items));
          }
          const bytes = await encode(values, { plugins: [ListPlugin] });
          const errors: unknown[] = [];
          const result = await decode<List[]>([bytes], {
            plugins: [ListPlugin],
            onError(error) {
              errors.push(error);
            },
          });
          expect(errors).toEqual([]);
          expect(result.value).toHaveLength(count);
        },
      ),
      WORK_PARAMETERS,
    );
  });

  it('later payloads never wait on a container of a failed payload', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 50 }),
        fc.nat(),
        fc.boolean(),
        async (size, filled, throughPlugin) => {
          const errors: unknown[] = [];
          const session = binary.createDeserializer({
            plugins: [ReaderPlugin],
            onError(error) {
              errors.push(error);
            },
          });
          // An array that is still missing items when its payload fails.
          const w = new Writer().byte(NODE_PREAMBLE).byte(1);
          w.string(2, ReaderPlugin.tag).string(5, '').string(6, 'items');
          w.byte(NODE_ARRAY).uint(9).uint(size);
          for (let i = 0; i < filled % size; i++) {
            w.byte(NODE_ARRAY_ASSIGN).uint(9).uint(i).uint(5);
          }
          w.byte(0xff);
          const first = session.open({ onError() {} });
          first.result.catch(() => {});
          try {
            first.push(w.bytes());
          } catch {
            // The payload fails on the unknown node.
          }
          // A later payload hands the array to a plugin, or returns it.
          const next = new Writer().byte(NODE_PREAMBLE).byte(1);
          if (throughPlugin) {
            next.byte(NODE_OBJECT).uint(20).byte(NODE_OBJECT_ASSIGN).uint(20).uint(6).uint(9);
            next.byte(NODE_PENDING).uint(20).uint(1);
            next.byte(NODE_PLUGIN).uint(21).uint(2).uint(20).byte(NODE_ROOT).uint(21);
          } else {
            next.byte(NODE_ROOT).uint(9);
          }
          const second = session.open({ onError() {} });
          const settled = second.result.then(
            () => 'resolved',
            () => 'rejected',
          );
          try {
            second.push(next.bytes());
            second.end();
          } catch {
            // Refusing the payload outright also settles it.
          }
          const timeout = new Promise((resolve) => {
            setTimeout(resolve, 200, 'hung');
          });
          expect(await Promise.race([settled, timeout])).toBe('rejected');
          session.abort(new Error('done'));
        },
      ),
      { ...FUZZ_PARAMETERS, numRuns: 20 },
    );
  });

  it('nested plugin values', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 300, max: 400 }), async (depth) => {
        const LinkPlugin = createPlugin<Link, never, { label: string; next: Link | null }>({
          tag: 'test/link',
          test: (value) => value instanceof Link,
          parse: {},
          serialize: () => '',
          deserialize: () => undefined as never,
          binary: {
            serialize: (value) => ({ label: value.label, next: value.next }),
            deserialize: (data) => new Link(data.label, data.next),
          },
        });
        // Each plugin value holds the next one and a label of its own.
        let value: Link | null = null;
        for (let i = 0; i < depth; i++) {
          value = new Link(String(i) + 'x'.repeat(5_000), value);
        }
        const bytes = await encode(value, { plugins: [LinkPlugin], depthLimit: depth * 4 });
        const errors: unknown[] = [];
        // Each value can hold every value below it, which counts as bytes
        // that a plugin gets again. A sender of such a chain is trusted here.
        const result = await decode<Link>([bytes], {
          plugins: [LinkPlugin],
          maxRepeatedPluginBytes: 2 ** 32,
          onError(error) {
            errors.push(error);
          },
        });
        expect(errors).toEqual([]);
        let length = 0;
        for (let current: Link | null = result.value; current; current = current.next) {
          length++;
        }
        expect(length).toBe(depth);
      }),
      WORK_PARAMETERS,
    );
  });

  it('one long string passed on by a nested plugin value', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1_000_000, max: 2_000_000 }),
        fc.integer({ min: 200, max: 400 }),
        async (length, count) => {
          let received = 0;
          // A plugin that returns the string it got, and one that reads it.
          const SourcePlugin = createPlugin<Source, never, { text: string }>({
            tag: 'test/source',
            test: (value) => value instanceof Source,
            parse: {},
            serialize: () => '',
            deserialize: () => undefined as never,
            binary: {
              serialize: (value) => ({ text: value.text }),
              deserialize: (data) => data.text as never,
            },
          });
          const SinkPlugin = createPlugin<Sink, never, { source: unknown }>({
            tag: 'test/sink',
            test: (value) => value instanceof Sink,
            parse: {},
            serialize: () => '',
            deserialize: () => undefined as never,
            binary: {
              serialize: (value) => ({ source: value.source }),
              deserialize: (data) => {
                if (typeof data.source === 'string') {
                  received += data.source.length;
                }
                return new Sink(data.source);
              },
            },
          });
          const source = new Source('a'.repeat(length));
          const values: Sink[] = [];
          for (let i = 0; i < count; i++) {
            values.push(new Sink(source));
          }
          const bytes = await encode(values, { plugins: [SourcePlugin, SinkPlugin] });
          const errors: unknown[] = [];
          try {
            await decode([bytes], {
              plugins: [SourcePlugin, SinkPlugin],
              onError(error) {
                errors.push(error);
              },
            });
          } catch (error) {
            errors.push(error);
          }
          const repeated = received - length;
          expect(repeated).toBeLessThanOrEqual(
            bytes.length * REPEATED_BYTES_PER_BYTE + FREE_REPEATED_BYTES,
          );
          for (const error of errors) {
            expect(error).toBeInstanceOf(SerovalBinaryWorkLimitError);
          }
        },
      ),
      WORK_PARAMETERS,
    );
  });

  it('one long string shared by many plugin values', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2_000_000, max: 4_000_000 }),
        fc.integer({ min: 200, max: 400 }),
        async (length, count) => {
          let received = 0;
          const TextPlugin = createPlugin<Text, never, { text: string }>({
            tag: 'test/text',
            test: (value) => value instanceof Text,
            parse: {},
            serialize: () => '',
            deserialize: () => undefined as never,
            binary: {
              serialize: (value) => ({ text: value.text }),
              deserialize: (data) => {
                received += data.text.length;
                return new Text(data.text);
              },
            },
          });
          // Equal strings share one node, so every payload holds the same one.
          const text = 'a'.repeat(length);
          const values: Text[] = [];
          for (let i = 0; i < count; i++) {
            values.push(new Text(text));
          }
          const bytes = await encode(values, { plugins: [TextPlugin] });
          const errors: unknown[] = [];
          try {
            await decode([bytes], {
              plugins: [TextPlugin],
              onError(error) {
                errors.push(error);
              },
            });
          } catch (error) {
            errors.push(error);
          }
          // The first plugin value gets the string, the others only repeat it.
          const repeated = received - length;
          expect(repeated).toBeLessThanOrEqual(
            bytes.length * REPEATED_BYTES_PER_BYTE + FREE_REPEATED_BYTES,
          );
          for (const error of errors) {
            expect(error).toBeInstanceOf(SerovalBinaryWorkLimitError);
          }
        },
      ),
      WORK_PARAMETERS,
    );
  });
});
