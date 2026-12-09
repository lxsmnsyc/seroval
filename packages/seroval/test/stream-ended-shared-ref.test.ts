import { describe, expect, it } from 'vitest';
import { createStream, crossSerializeStream, fromCrossJSON, toCrossJSONStream } from '../src';
import type { SerovalNode } from '../src';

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
});
