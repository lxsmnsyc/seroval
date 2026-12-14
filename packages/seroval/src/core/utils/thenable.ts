// `await`, `return` from an async function and `resolve` all call the `then`
// method of a thenable. A decoder must never hand one out, or the payload
// would choose a function for the app to call.
export function isThenable(value: unknown): boolean {
  return (
    !!value &&
    (typeof value === 'object' || typeof value === 'function') &&
    'then' in value &&
    typeof value.then === 'function'
  );
}

// A native promise is a thenable, but its `then` is the built-in one, which
// only reads the value the promise already holds.
export function isNativePromise(value: unknown): boolean {
  return (
    value instanceof Promise &&
    Object.getPrototypeOf(value) === Promise.prototype &&
    !Object.hasOwn(value, 'then')
  );
}

// Whether a value that comes from outside the decoder, such as a registered
// reference or a plugin's result, may be handed out.
export function isForeignThenable(value: unknown): boolean {
  return isThenable(value) && !isNativePromise(value);
}

// A function stored under `then` turns the object that holds it into a thenable.
export function isThenMethod(key: string | symbol, value: unknown): boolean {
  return key === 'then' && typeof value === 'function';
}
