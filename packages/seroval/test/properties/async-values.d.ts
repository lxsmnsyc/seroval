import fc from 'fast-check';
import type { FindDifference } from './compare';
/**
 * Promises, streams and async iterables. A stream or an iterator can be
 * read only once, so the arbitrary makes a spec: `buildAsyncValue` creates
 * fresh values from it for each run, and `findAsyncDifference` checks a
 * decoded value against the spec instead of the consumed original.
 */
export type AsyncSpec = {
    kind: 'promise';
    ok: boolean;
    value: Item;
    delay: number;
} | {
    kind: 'stream';
    items: Item[];
    ok: boolean;
    end: Item;
    delay: number;
} | {
    kind: 'iterable';
    items: Item[];
    delay: number;
};
/** A value inside a spec: plain data, or another spec. */
export type Item = {
    spec: AsyncSpec;
} | {
    value: unknown;
};
/** The root: an object whose fields are specs or plain data. Fields may share a spec. */
export interface AsyncRoot {
    fields: [string, number | {
        value: unknown;
    }][];
    specs: AsyncSpec[];
}
/** The part of a seroval stream that the generators use. */
export interface StreamLike<T> {
    next(value: T): void;
    throw(value: unknown): void;
    return(value: T): void;
    on(listener: {
        next(value: T): void;
        throw(value: unknown): void;
        return(value: T): void;
    }): unknown;
}
/** What the async values need from one copy of `seroval` and the generators built on it. */
export interface AsyncValuesOptions {
    createStream: <T>() => StreamLike<T>;
    isStream: (value: unknown) => boolean;
    valueArb: fc.Arbitrary<unknown>;
    findDifference: FindDifference;
}
export interface AsyncValues {
    asyncRootArb: fc.Arbitrary<AsyncRoot>;
    buildAsyncValue: (root: AsyncRoot) => Record<string, unknown>;
    findAsyncDifference: (actual: unknown, root: AsyncRoot) => Promise<string | undefined>;
}
/** Creates the async generators on top of one copy of `seroval`. */
export declare function createAsyncValues({ createStream, isStream, valueArb, findDifference, }: AsyncValuesOptions): AsyncValues;
