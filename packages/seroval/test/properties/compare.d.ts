export type FindDifference = (actual: unknown, expected: unknown, options?: {
    ignoreStack?: boolean;
    onPair?: (actual: object, expected: object) => boolean;
}) => string | undefined;
/**
 * Creates the comparison for one copy of `seroval`. `references` holds the
 * values that copy registered with `createReference`.
 */
export declare function createComparison(references: ReadonlySet<unknown>): FindDifference;
