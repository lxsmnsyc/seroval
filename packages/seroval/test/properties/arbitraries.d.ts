import fc from 'fast-check';
import 'temporal-polyfill/global';
export declare const binaryArb: fc.Arbitrary<ArrayBuffer | BigInt64Array<ArrayBuffer> | BigUint64Array<ArrayBuffer> | DataView<ArrayBuffer> | Float32Array<ArrayBuffer> | Float64Array<ArrayBuffer> | Int16Array<ArrayBuffer> | Int32Array<ArrayBuffer> | Int8Array<ArrayBuffer> | Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer> | Uint8Array<ArrayBuffer> | Uint8ClampedArray<ArrayBuffer>>;
/** An object whose `Symbol.iterator` yields the items, as seroval rebuilds it. */
export declare function createIterable(items: unknown[]): object;
/** The symbol keys that seroval keeps on a plain object. */
export declare const SYMBOL_KEYS: symbol[];
export interface ErrorTraits {
    /** An own `name` that replaces the inherited one. */
    name: string | undefined;
    /** Own fields that the constructor does not set. */
    extras: [string, unknown][];
    /** Builds the error with a class that seroval does not know. */
    subclass: boolean;
    /** A stack to set, or `undefined` to remove it. */
    stack: string | undefined;
    /** A message that is not a string, which the modes send as a string. */
    message: {
        value: unknown;
    } | undefined;
}
export declare const NUM_RUNS: number;
/** Set `FUZZ_SEED` (and `FUZZ_PATH`) to replay a failure that fast-check reported. */
export declare const FUZZ_PARAMETERS: fc.Parameters<unknown>;
/**
 * Checks if `resolve`, `await` or `yield` would adopt the value: they call the
 * `then` method of any object that has one.
 */
export declare function isAdoptedValue(value: unknown): boolean;
/**
 * A Map with an entry that refers to the Map itself, followed by an entry whose
 * key and value are both shared with the root. Those two parts are created
 * before the entries that come after the cycle. A fixed example, so every run
 * covers that path whatever the seed.
 */
export declare function createSharedEntryMap(): unknown[];
/** The functions of `seroval` that keep state per module copy. */
export interface ArbitrariesOptions {
    createReference: <T>(id: string, value: T) => T;
}
export interface Arbitraries {
    REFERENCE_IDS: ReadonlyMap<unknown, string>;
    REFERENCES: ReadonlySet<unknown>;
    valueArb: fc.Arbitrary<unknown>;
    createValueArbWith: (extraLeaves: fc.Arbitrary<unknown>) => fc.Arbitrary<unknown>;
    registerLeaf: <T extends object>(value: T) => T;
}
/**
 * Creates the value generators on top of one copy of `seroval`. `createReference`
 * keeps its registry in each copy, so the values must be made by the copy that
 * decodes them: the sources in `packages/seroval`, the built package elsewhere.
 */
export declare function createArbitraries({ createReference }: ArbitrariesOptions): Arbitraries;
