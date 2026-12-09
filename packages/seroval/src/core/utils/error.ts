import { FeatureFlag } from '../compat';
import { ERROR_CONSTRUCTOR, ERROR_CONSTRUCTOR_STRING, ErrorConstructorTag } from '../constants';

type ErrorValue =
  | Error
  | AggregateError
  | EvalError
  | RangeError
  | ReferenceError
  | TypeError
  | SyntaxError
  | URIError;

export function getErrorConstructor(error: ErrorValue): ErrorConstructorTag {
  // The subclasses are siblings, so any order works; plain Error at tag 0
  // is the fallback and is skipped.
  for (
    let i: ErrorConstructorTag = ErrorConstructorTag.EvalError;
    i <= ErrorConstructorTag.URIError;
    i++
  ) {
    if (error instanceof ERROR_CONSTRUCTOR[i]) {
      return i;
    }
  }
  return ErrorConstructorTag.Error;
}

function isAggregateError(error: Error): boolean {
  return typeof AggregateError !== 'undefined' && error instanceof AggregateError;
}

export function getErrorOptions(
  error: Error,
  features: number,
): Record<string, unknown> | undefined {
  // oxlint-disable-next-line no-unsafe-assignment -- Object.create returns any, and a null-prototype record is intended.
  const options: Record<string, unknown> = Object.create(null);
  // The name the decoded constructor's prototype gives. `AggregateError` has
  // no tag, so the plain `Error` tag would hide its own name `'Error'` and
  // send its default name.
  const construct = isAggregateError(error)
    ? 'AggregateError'
    : ERROR_CONSTRUCTOR_STRING[getErrorConstructor(error)];
  if (error.name !== construct) {
    options.name = error.name;
  } else if (!Object.hasOwn(error, 'name') && error.constructor.name !== construct) {
    // The name is inherited, so the class name stands in for it.
    options.name = error.constructor.name;
  }
  for (const name of Object.getOwnPropertyNames(error)) {
    if (
      name !== 'name' &&
      name !== 'message' &&
      (name !== 'stack' || features & FeatureFlag.ErrorPrototypeStack)
    ) {
      options[name] = error[name as keyof Error];
    }
  }
  return options;
}

export function constructError<T extends Error>(create: () => T): T {
  // A stack trace captured here points into the deserializer and the
  // serialized `stack` replaces it when present, yet capturing it costs
  // more than the rest of the node. Turn capture off while constructing.
  // Runtimes without `Error.stackTraceLimit` are left untouched, and
  // `Reflect.set` does not throw when the property is frozen.
  const limit = Error.stackTraceLimit;
  if (typeof limit !== 'number') {
    return create();
  }
  Reflect.set(Error, 'stackTraceLimit', 0);
  try {
    return create();
  } finally {
    Reflect.set(Error, 'stackTraceLimit', limit);
  }
}
