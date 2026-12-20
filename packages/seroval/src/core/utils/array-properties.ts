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
 * first, in order, then the other keys, so those keys are found from the end.
 */
export function getArrayProperties(current: unknown[]): Record<string, unknown> | undefined {
  const keys = Object.keys(current);
  const len = keys.length;
  let start = len;
  while (start > 0 && !isArrayIndexKey(keys[start - 1])) {
    start--;
  }
  if (start === len) {
    return NIL;
  }
  // oxlint-disable-next-line no-unsafe-assignment -- Object.create returns any, and a null-prototype record is intended.
  const properties: Record<string, unknown> = Object.create(null);
  for (let key: string; start < len; start++) {
    key = keys[start];
    properties[key] = Reflect.get(current, key);
  }
  return properties;
}
