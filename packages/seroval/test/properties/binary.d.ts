import fc from 'fast-check';
import * as binary from '../../src/binary';
/** Rejects if `promise` does not settle in time, so a hang fails the property. */
export declare function settleWithin<T>(promise: Promise<T>, label: string): Promise<T>;
/** Serializes a value and joins the chunks into one byte array. */
export declare function encode(value: unknown, options?: Partial<binary.SerializeOptions>): Promise<Uint8Array>;
/**
 * Where to cut the bytes into chunks, as fractions of the length. A transport
 * may split the stream anywhere, including inside a node.
 */
export declare const cutsArb: fc.Arbitrary<number[]>;
/** Cuts the bytes into chunks at the given fractions of the length. */
export declare function split(bytes: Uint8Array, cuts: number[]): Uint8Array[];
/** Decodes the chunks, then reports the end of the stream on every later read. */
export declare function decode<T>(chunks: Uint8Array[], options: Omit<binary.DeserializeOptions, 'read'>): Promise<{
    value: T;
}>;
