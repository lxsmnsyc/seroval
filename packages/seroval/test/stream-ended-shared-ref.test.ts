import { describe, expect, it } from 'vitest';
import {
  createLiveStream,
  createPlugin,
  createStream,
  crossSerializeStream,
  fromCrossJSON,
  toCrossJSONStream,
} from '../src';
import type { SerovalNode, StreamParsePluginContext } from '../src';
import { SerovalNodeType } from '../src/core/constants';
import { createStreamParserContext, startStreamParse } from '../src/core/context/stream-parser';

function endedStream(thrown: unknown): ReturnType<typeof createStream<unknown>> {
  const stream = createStream<unknown>();
  stream.throw(thrown);
  return stream;
}

function evaluateChunk(chunk: string, refs: unknown[]): unknown {
  // oxlint-disable-next-line eslint/no-new-func, typescript/no-implied-eval, typescript/no-unsafe-call -- evaluates the serialized output.
  const result: unknown = new Function('$R', 'return ' + chunk)(refs);
  return result;
}

function evaluateChunks(chunks: string[]): unknown {
  const refs: unknown[] = [];
  let root: unknown;
  for (const chunk of chunks) {
    root ??= evaluateChunk(chunk, refs);
  }
  return root;
}

function readKey(root: unknown, key: string | number): unknown {
  return root !== null && typeof root === 'object' ? Reflect.get(root, key) : undefined;
}

function readEntry(map: unknown, key: unknown): unknown {
  return map instanceof Map ? map.get(key) : undefined;
}

function serializeChunks(value: unknown): string[] {
  const chunks: string[] = [];
  crossSerializeStream(value, {
    onSerialize(chunk) {
      chunks.push(chunk);
    },
  });
  return chunks;
}

function readNodes(value: unknown): unknown {
  const nodes: SerovalNode[] = [];
  toCrossJSONStream(value, {
    onParse(node) {
      nodes.push(node);
    },
  });
  const refs = new Map<number, unknown>();
  let root: unknown;
  for (const node of nodes) {
    const result: unknown = fromCrossJSON(node, { refs });
    root ??= result;
  }
  return root;
}

describe('stream ended before serialization', () => {
  it('defines a well-known symbol before the root reads it', () => {
    const value = {
      ' ': endedStream({ async *[Symbol.asyncIterator]() {} }),
      '': new Map([[0, Symbol.asyncIterator]]),
    };
    const root = evaluateChunks(serializeChunks(value));
    expect(readEntry(readKey(root, ''), 0)).toBe(Symbol.asyncIterator);
  });
  it('defines a symbol shared with the stream in toCrossJSONStream', () => {
    const value = {
      ' ': endedStream({ async *[Symbol.asyncIterator]() {} }),
      '': new Map([[0, Symbol.asyncIterator]]),
    };
    const root = readNodes(value);
    expect(readEntry(readKey(root, ''), 0)).toBe(Symbol.asyncIterator);
  });
  it('keeps an object shared between the root and the thrown value', () => {
    const shared = { a: 1 };
    const value = [endedStream({ shared }), shared, new Map([[0, shared]])];
    const root = evaluateChunks(serializeChunks(value));
    expect(readKey(root, 1)).toEqual({ a: 1 });
    expect(readEntry(readKey(root, 2), 0)).toBe(readKey(root, 1));
  });
  it('defines a symbol before an event that holds an ended stream reads it', () => {
    const inner = endedStream(Symbol.asyncIterator);
    const outer = createStream<unknown>();
    const chunks: string[] = [];
    crossSerializeStream(outer, {
      onSerialize(chunk) {
        chunks.push(chunk);
      },
    });
    outer.next({ inner, sym: new Map([[0, Symbol.asyncIterator]]) });
    const refs: unknown[] = [];
    for (const chunk of chunks) {
      evaluateChunk(chunk, refs);
    }
    const event = refs.find((ref) => ref instanceof Map);
    expect(event instanceof Map && event.get(0)).toBe(Symbol.asyncIterator);
  });

  it('flushes events a plugin parses outside the entry points', async () => {
    const token = {};
    let pluginCtx!: StreamParsePluginContext;
    const plugin = createPlugin<object, Record<string, never>>({
      tag: 'late-ended-stream',
      test: (value) => value === token,
      parse: {
        stream(_value, current) {
          pluginCtx = current;
          current.pushPendingState();
          return {};
        },
      },
      serialize: () => '({})',
      deserialize: () => token,
    });
    const nodes: SerovalNode[] = [];
    let done = 0;
    const ctx = createStreamParserContext({
      plugins: [plugin],
      onParse(node) {
        nodes.push(node);
      },
      onDone() {
        done++;
      },
    });
    startStreamParse(ctx, token);
    await Promise.resolve();
    const node = pluginCtx.parse({ s: endedStream(1) });
    pluginCtx.onParse(node);
    pluginCtx.popPendingState();
    // The plugin node, the node it queued and the replayed event.
    expect(nodes).toHaveLength(3);
    expect(ctx.state.alive).toBe(false);
    expect(done).toBe(1);
  });
  it('reports a replayed event that fails to parse', () => {
    const failure = new Error('bad event');
    const stream = endedStream({
      get x(): unknown {
        throw failure;
      },
    });
    const errors: unknown[] = [];
    crossSerializeStream([stream], {
      onSerialize() {},
      onError(error) {
        errors.push(error);
      },
    });
    expect(errors).toHaveLength(1);
  });
  it('keeps replayed events in order after the root', () => {
    const stream = createStream<unknown>();
    stream.next('a');
    stream.next('b');
    stream.return('c');
    const chunks = serializeChunks({ stream });
    expect(chunks).toHaveLength(4);
    expect(chunks[1]).toContain('"a"');
    expect(chunks[2]).toContain('"b"');
    expect(chunks[3]).toContain('"c"');
  });
  it('serializes a live stream next to an ended one', async () => {
    const live = createLiveStream<unknown>();
    const chunks: string[] = [];
    let done = false;
    crossSerializeStream([endedStream(Symbol.asyncIterator), live.stream], {
      onSerialize(chunk) {
        chunks.push(chunk);
      },
      onDone() {
        done = true;
      },
    });
    await live.producer.write(Symbol.asyncIterator);
    await live.producer.close(1);
    expect(done).toBe(true);
    const refs: unknown[] = [];
    for (const chunk of chunks) {
      evaluateChunk(chunk, refs);
    }
    expect(refs).toContain(Symbol.asyncIterator);
  });

  it('emits held-back replay events before a live event that arrives first', async () => {
    const token = {};
    let pluginCtx!: StreamParsePluginContext;
    const plugin = createPlugin<object, Record<string, never>>({
      tag: 'held-back-order',
      test: (value) => value === token,
      parse: {
        stream(_value, current) {
          pluginCtx = current;
          current.pushPendingState();
          return {};
        },
      },
      serialize: () => '({})',
      deserialize: () => token,
    });
    const live = createLiveStream<unknown>();
    const nodes: SerovalNode[] = [];
    const ctx = createStreamParserContext({
      plugins: [plugin],
      onParse(node) {
        nodes.push(node);
      },
    });
    startStreamParse(ctx, [token, live.stream]);
    const node = pluginCtx.parse({ s: endedStream(1) });
    const written = live.producer.write(2);
    await Promise.resolve();
    await Promise.resolve();
    const types: number[] = [];
    for (const entry of nodes) {
      types.push(entry.t);
    }
    const replay = types.indexOf(SerovalNodeType.StreamThrow);
    const next = types.indexOf(SerovalNodeType.StreamNext);
    expect(replay).toBeGreaterThan(-1);
    expect(next).toBeGreaterThan(replay);
    pluginCtx.onParse(node);
    pluginCtx.popPendingState();
    await written;
    await live.producer.close(3);
  });
});
