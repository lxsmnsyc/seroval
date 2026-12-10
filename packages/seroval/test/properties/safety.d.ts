type ErrorConstructor = abstract new (...args: never[]) => Error;
export declare function snapshotPrototypes(): unknown[][];
export declare function isExpectedError(error: unknown, expected: ErrorConstructor[]): boolean;
export {};
