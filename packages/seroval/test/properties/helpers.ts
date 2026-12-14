import fc from 'fast-check';

/** How long a round trip may take before it counts as hung, with room for a loaded machine. */
const SETTLE_TIMEOUT = 15_000;

/** Rejects if `promise` does not settle in time, so a hang fails the property. */
export async function settleWithin<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} did not settle`));
    }, SETTLE_TIMEOUT);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Where to cut the bytes into chunks, as fractions of the length. A transport
 * may split the stream anywhere, including inside a node.
 */
export const cutsArb = fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { maxLength: 8 });

/** Cuts the bytes into chunks at the given fractions of the length. */
export function split(bytes: Uint8Array, cuts: number[]): Uint8Array[] {
  const offsets: number[] = [];
  for (const cut of cuts) {
    offsets.push(Math.floor(cut * bytes.length));
  }
  offsets.sort((a, b) => a - b);
  const chunks: Uint8Array[] = [];
  let start = 0;
  for (const offset of offsets) {
    if (offset > start) {
      chunks.push(bytes.slice(start, offset));
      start = offset;
    }
  }
  if (start < bytes.length) {
    chunks.push(bytes.slice(start));
  }
  return chunks;
}
