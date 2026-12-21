/**
 * Ids that a reader accepts beyond the ids declared so far. A serializer hands
 * out ids in order, but a node can arrive after nodes with later ids, such as
 * a value that a promise or a stream sends later.
 */
export const ID_RANGE_FLOOR = 2 ** 20;

/**
 * Tells whether an id from the input is close enough to the count of ids
 * already declared. The readers key their tables by id, and the engine hashes
 * small integers without a seed, so input that picks ids freely can put them
 * all in one bucket. Keeping ids below a bound that grows with the table keeps
 * the number of ids that can share a bucket small.
 */
export function isIdInRange(id: number, declared: number): boolean {
  return id < ID_RANGE_FLOOR + 4 * declared;
}
