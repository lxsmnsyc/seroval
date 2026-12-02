/* oxlint-disable typescript/no-unsafe-type-assertion -- endpoint plugins are typed without `binary`, which binary mode needs at run time. */
import { createBinaryReader, createBinaryWriter } from '@seroval/transport/binary';
import type { PluginWithBinaryMode } from 'seroval';
import type { EndpointFormat } from './types';

type BinaryPlugins = PluginWithBinaryMode<any, any, any>[];

// Binary mode node types, from `seroval/binary`.
const PREAMBLE = 0;
const STREAM_NEXT = 12;
// A `StreamNext` node is a type byte and two 32-bit numbers.
const STREAM_NEXT_SIZE = 9;

/**
 * True when a chunk ends with a `StreamNext` node. The first chunk of a value
 * starts with the preamble, so it is never an item. Every later chunk is one
 * settled promise or one stream event, and ends with the node of that event.
 * Stream items replayed into the first chunk are not counted. The gate clamps
 * credit at 0, so this is harmless.
 */
function isStreamItem(message: unknown[]): boolean {
  const data = message[2];
  if (message[0] !== 0 || !(data instanceof Uint8Array)) {
    return false;
  }
  return (
    data.length >= STREAM_NEXT_SIZE &&
    data[0] !== PREAMBLE &&
    data[data.length - STREAM_NEXT_SIZE] === STREAM_NEXT
  );
}

/**
 * Sends the messages of an endpoint as seroval's binary format. Pass it as
 * the `format` option of `createEndpoint` on both ends. Plugins need a
 * `binary` section.
 */
// oxlint-disable-next-line import/prefer-default-export -- the entry point exports it by name.
export const binaryFormat: EndpointFormat = {
  createWriter(options) {
    return createBinaryWriter({ ...options, plugins: options.plugins as BinaryPlugins });
  },
  createReader(options) {
    return createBinaryReader({ plugins: options.plugins as BinaryPlugins });
  },
  isStreamItem,
};
