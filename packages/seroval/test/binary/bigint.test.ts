import { describe, expect, it } from 'vitest';
import * as binary from '../../src/binary';
import { roundtrip } from './utils';

// The whole payload of `value`, in one array.
function encode(value: unknown): Uint8Array {
  const chunks: Uint8Array[] = [];
  binary.serialize(value, {
    refs: new Map(),
    onSerialize(chunk) {
      chunks.push(chunk);
    },
    onDone() {},
    onError(error) {
      throw error;
    },
  });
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

describe('binary bigint', () => {
  it('supports bigints', async () => {
    const { value } = await roundtrip<bigint>(9007199254740991n);
    expect(value).toBe(9007199254740991n);
  });

  it('supports negative bigints', async () => {
    const { value } = await roundtrip<bigint>(-9007199254740991n);
    expect(value).toBe(-9007199254740991n);
  });

  it('supports huge bigints', async () => {
    const source = 2n ** 1024n + 1n;
    const { value } = await roundtrip<bigint>(source);
    expect(value).toBe(source);
  });

  it('supports 1n and -1n', async () => {
    const { value } = await roundtrip<bigint[]>([1n, -1n]);
    expect(value).toEqual([1n, -1n]);
  });

  it('supports 0n', async () => {
    const { value } = await roundtrip<bigint>(0n);
    expect(value).toBe(0n);
  });

  it('supports bigints as Map keys', async () => {
    const { value } = await roundtrip<Map<bigint, string>>(
      new Map([[123456789012345678901234567890n, 'big']]),
    );
    expect(value.get(123456789012345678901234567890n)).toBe('big');
  });

  it('round-trips values around byte boundaries', async () => {
    const values = [
      127n,
      128n,
      255n,
      256n,
      -255n,
      -256n,
      2n ** 64n - 1n,
      -(2n ** 64n),
      2n ** 4096n - 1n,
    ];
    const { value } = await roundtrip<bigint[]>(values);
    expect(value).toEqual(values);
  });

  it('stores the magnitude bytes in the node, with the sign in the length', () => {
    // Preamble (2), BigInt node (9 + 8 bytes), Root (5).
    const bytes = encode(-(2n ** 64n - 1n));
    expect(bytes.length).toBe(2 + 9 + 8 + 5);
    expect(bytes[2]).toBe(5);
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    const littleEndian = bytes[1] === 1;
    expect(view.getUint32(7, littleEndian)).toBe(0x80000000 + 8);
    expect([...bytes.subarray(11, 19)]).toEqual(Array.from({ length: 8 }, () => 0xff));
  });

  it('stores 0n with no bytes', () => {
    expect(encode(0n).length).toBe(2 + 9 + 5);
  });
});
