import { NIL } from '../constants';

/**
 * Whether `key` is an array index: the canonical string of an integer from 0
 * to 2 ** 32 - 2.
 */
export function isArrayIndexKey(key: string): boolean {
  const index = Number(key);
  return index >>> 0 === index && index !== 4_294_967_295 && String(index) === key;
}

/**
 * The own enumerable string keys of an array that are not indices, with their
 * values, or `undefined` when there are none. `Object.keys` lists the indices
 * first, in order, then the other keys, so the last key tells whether there
 * are any, and a binary search finds where they start.
 */
export function getArrayProperties(current: unknown[]): Record<string, unknown> | undefined {
  const keys = Object.keys(current);
  let end = keys.length;
  if (end === 0 || isArrayIndexKey(keys[end - 1])) {
    return NIL;
  }
  let start = 0;
  end--;
  while (start < end) {
    const middle = (start + end) >>> 1;
    if (isArrayIndexKey(keys[middle])) {
      start = middle + 1;
    } else {
      end = middle;
    }
  }
  // oxlint-disable-next-line no-unsafe-assignment -- Object.create returns any, and a null-prototype record is intended.
  const properties: Record<string, unknown> = Object.create(null);
  for (let i = start, len = keys.length, key: string; i < len; i++) {
    key = keys[i];
    properties[key] = current[key as unknown as number];
  }
  return properties;
}
