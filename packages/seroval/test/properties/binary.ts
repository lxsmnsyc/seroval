import * as binary from '../../src/binary';
import { settleWithin } from './helpers';

/** Serializes a value and joins the chunks into one byte array. */
export async function encode(
  value: unknown,
  options?: Partial<binary.SerializeOptions>,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const done = new Promise<void>((resolve, reject) => {
    binary.serialize(value, {
      refs: new Map(),
      ...options,
      onSerialize(bytes) {
        chunks.push(bytes.slice());
      },
      onDone: resolve,
      onError: reject,
    });
  });
  await settleWithin(done, 'serialize');
  let length = 0;
  for (const chunk of chunks) {
    length += chunk.length;
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

/** Decodes the chunks, then reports the end of the stream on every later read. */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- The caller says what the payload holds.
export async function decode<T>(
  chunks: Uint8Array[],
  options: Omit<binary.DeserializeOptions, 'read'>,
): Promise<{ value: T }> {
  let index = 0;
  return await binary.deserialize<T>({
    ...options,
    async read() {
      return await Promise.resolve(index < chunks.length ? chunks[index++] : undefined);
    },
  });
}
