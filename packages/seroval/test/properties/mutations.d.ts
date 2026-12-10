import fc from 'fast-check';
export declare const NODE_FIELDS: string[];
export declare const hostileArb: fc.Arbitrary<null[] | number[] | {
    length: number;
} | {
    __proto__: null;
} | fc.JsonValue>;
export interface Mutation {
    target: number;
    field: string;
    value: {
        kind: 'hostile';
        value: unknown;
    } | {
        kind: 'reuse';
        index: number;
    } | {
        kind: 'delete';
    };
}
export declare const mutationsArb: fc.Arbitrary<Mutation[]>;
export declare function mutate(root: unknown, mutations: Mutation[]): void;
export type ByteMutation = {
    kind: 'set';
    at: number;
    byte: number;
} | {
    kind: 'insert';
    at: number;
    bytes: Uint8Array;
} | {
    kind: 'delete';
    at: number;
    length: number;
} | {
    kind: 'duplicate';
    at: number;
    length: number;
    to: number;
} | {
    kind: 'truncate';
    at: number;
};
export declare const byteMutationsArb: fc.Arbitrary<ByteMutation[]>;
export declare function join(...parts: Uint8Array[]): Uint8Array;
export declare function mutateBytes(source: Uint8Array, mutations: ByteMutation[]): Uint8Array;
