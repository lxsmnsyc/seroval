import type { SerovalNode, Stream } from 'seroval/shared';
import { createPlugin, isStream } from 'seroval/shared';
import {
  READABLE_STREAM_FACTORY_CONSTRUCTOR,
  SERIALIZED_READABLE_STREAM_FACTORY_CONSTRUCTOR,
} from './factories';
import { claim } from './validate';

const READABLE_STREAM_FACTORY = {};

const ReadableStreamFactoryPlugin = /* @__PURE__ */ createPlugin<
  object,
  Record<string, never>,
  Record<string, never>
>({
  tag: 'seroval-plugins/web/ReadableStreamFactory',
  test(value) {
    return value === READABLE_STREAM_FACTORY;
  },
  parse: {
    sync() {
      return READABLE_STREAM_FACTORY;
    },
    async async() {
      return await Promise.resolve(READABLE_STREAM_FACTORY);
    },
    stream() {
      return READABLE_STREAM_FACTORY;
    },
  },
  serialize() {
    return SERIALIZED_READABLE_STREAM_FACTORY_CONSTRUCTOR;
  },
  deserialize() {
    return READABLE_STREAM_FACTORY;
  },
  binary: {
    serialize() {
      return READABLE_STREAM_FACTORY;
    },
    deserialize() {
      return READABLE_STREAM_FACTORY;
    },
  },
});

function toAsyncIterable<T>(value: ReadableStream<T>): AsyncIterable<T | undefined> {
  return {
    [Symbol.asyncIterator]() {
      const reader = value.getReader();
      let active = true;
      let reading = false;
      const release = (): void => {
        try {
          reader.releaseLock();
        } catch {
          // no-op
        }
      };
      return {
        async next() {
          if (!active) {
            return { done: true, value: undefined };
          }
          reading = true;
          let result: ReadableStreamReadResult<T>;
          try {
            result = await reader.read();
          } catch (error) {
            reading = false;
            release();
            // oxlint-disable-next-line typescript/no-unnecessary-condition -- return() can clear it during the await.
            if (!active) {
              return { done: true, value: undefined };
            }
            active = false;
            throw error;
          }
          reading = false;
          // oxlint-disable-next-line typescript/no-unnecessary-condition -- return() can clear it during the await.
          if (!active || result.done) {
            active = false;
            release();
            return { done: true, value: undefined };
          }
          return result;
        },
        // oxlint-disable-next-line typescript/promise-function-async -- async would change the timing.
        return(reason?: unknown) {
          if (active) {
            active = false;
            try {
              reader.cancel(reason).catch(() => {
                // no-op
              });
            } catch {
              // no-op
            }
            if (!reading) {
              release();
            }
          }
          return Promise.resolve({ done: true, value: undefined });
        },
      };
    },
  };
}

type ReadableStreamNode = {
  factory: SerovalNode;
  stream: SerovalNode;
};

type ReadableStreamBinaryData = {
  stream: Stream<unknown>;
};

const ReadableStreamPlugin = /* @__PURE__ */ createPlugin<
  ReadableStream,
  ReadableStreamNode,
  ReadableStreamBinaryData
>({
  tag: 'seroval/plugins/web/ReadableStream',
  extends: [ReadableStreamFactoryPlugin],
  skipPlainObjects: true,
  test(value) {
    if (typeof ReadableStream === 'undefined') {
      return false;
    }
    return value instanceof ReadableStream;
  },
  // No sync parser: the sync modes cannot send the stream's chunks, so a
  // ReadableStream throws there, as an async iterable does.
  parse: {
    async async(value, ctx) {
      return {
        factory: await ctx.parse(READABLE_STREAM_FACTORY),
        stream: await ctx.parseStreamSource(toAsyncIterable(value)),
      };
    },
    stream(value, ctx) {
      return {
        factory: ctx.parse(READABLE_STREAM_FACTORY),
        stream: ctx.parseStreamSource(toAsyncIterable(value)),
      };
    },
  },
  serialize(node, ctx) {
    return '(' + ctx.serialize(node.factory) + ')(' + ctx.serialize(node.stream) + ')';
  },
  validate: { stream: isStream },
  deserialize(node, ctx) {
    const stream = ctx.deserialize<Stream<unknown>>(node.stream);
    // Each ReadableStream subscribes to its source, so a source shared by
    // several of them would deliver every chunk once per ReadableStream.
    return READABLE_STREAM_FACTORY_CONSTRUCTOR(
      claim(stream, 'seroval/plugins/web/ReadableStream', 'stream'),
    );
  },
  binary: {
    serialize(value, ctx) {
      return {
        stream: ctx.streamSource(toAsyncIterable(value)) as Stream<unknown>,
      };
    },
    validate: { stream: isStream },
    deserialize(data) {
      // A stream replays its events to every subscriber, so a stream shared
      // between ReadableStream values would be copied into each of them.
      return READABLE_STREAM_FACTORY_CONSTRUCTOR(
        claim(
          claim(data, 'seroval/plugins/web/ReadableStream', 'stream').stream,
          'seroval/plugins/web/ReadableStream',
          'stream',
        ),
      );
    },
  },
});

export default ReadableStreamPlugin;
