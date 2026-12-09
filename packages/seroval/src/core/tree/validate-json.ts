// oxlint-disable import/prefer-default-export -- named exports, like the other helpers of core.
import { SerovalMalformedNodeError } from '../errors';
import type { SerovalJSON } from './read';

function isNonNegativeInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Checks the root of a {@link SerovalJSON} payload before any field is read.
 * `f` must be an integer and `m` an array of non-negative integers. The node
 * in `t` is validated by the deserializer while it walks the tree.
 */
export function assertSerovalJSON(source: unknown): asserts source is SerovalJSON {
  // Check that the payload is an object, not null, a primitive or an array.
  if (typeof source !== 'object' || source === null || Array.isArray(source)) {
    throw new SerovalMalformedNodeError(source, 'payload is not an object');
  }
  // Read each root field once.
  const features: unknown = Reflect.get(source, 'f');
  const marked: unknown = Reflect.get(source, 'm');
  // Check the feature flags.
  if (typeof features !== 'number' || !Number.isInteger(features)) {
    throw new SerovalMalformedNodeError(source, 'features are not an integer');
  }
  // Check the marked ids.
  if (!Array.isArray(marked)) {
    throw new SerovalMalformedNodeError(source, 'marked ids are not an array');
  }
  for (const id of marked) {
    if (!isNonNegativeInteger(id)) {
      throw new SerovalMalformedNodeError(source, 'marked id is not a non-negative integer');
    }
  }
}
