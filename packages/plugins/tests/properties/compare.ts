// oxlint-disable no-unsafe-type-assertion -- Each branch has checked the original's type.
import { settleWithin } from '../../../seroval/test/properties/binary';
import findCoreDifference from '../../../seroval/test/properties/compare';
import { STREAM_SPECS, TIMED_SIGNALS } from './values';

// The comparison of the core generator, extended to the plugin values. The core
// comparison checks the shape (containers, shared references, cycles) and hands
// each pair of plugin values to this module, which compares what the plugin
// promises to keep: the fields that the constructor takes.

export interface CompareOptions {
  /**
   * When the decoded signal must be aborted. Synchronous modes keep the state
   * at the time of serialization (`now`). The others wait until a signal that
   * will abort has aborted (`eventually`).
   */
  signals: 'now' | 'eventually';
}

type Pair = [actual: object, expected: object];

function isPluginValue(value: object): boolean {
  return (
    value instanceof Headers ||
    value instanceof URL ||
    value instanceof URLSearchParams ||
    value instanceof Event ||
    value instanceof DOMException ||
    value instanceof ImageData ||
    value instanceof FormData ||
    value instanceof Blob ||
    value instanceof Request ||
    value instanceof Response ||
    value instanceof ReadableStream ||
    value instanceof AbortSignal
  );
}

function describeValue(value: unknown): string {
  return typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value);
}

function findFieldDifference(
  path: string,
  actual: Record<string, unknown>,
  expected: Record<string, unknown>,
  fields: string[],
): string | undefined {
  for (const field of fields) {
    if (!Object.is(actual[field], expected[field])) {
      return `${path}.${field}: ${describeValue(actual[field])} instead of ${describeValue(expected[field])}`;
    }
  }
  return undefined;
}

function findHeadersDifference(
  path: string,
  actual: Headers,
  expected: Headers,
): string | undefined {
  const actualEntries = JSON.stringify([...actual]);
  const expectedEntries = JSON.stringify([...expected]);
  if (actualEntries !== expectedEntries) {
    return `${path}: headers ${actualEntries} instead of ${expectedEntries}`;
  }
  const actualCookies = JSON.stringify(actual.getSetCookie());
  const expectedCookies = JSON.stringify(expected.getSetCookie());
  if (actualCookies !== expectedCookies) {
    return `${path}: cookies ${actualCookies} instead of ${expectedCookies}`;
  }
  return undefined;
}

function findBytesDifference(
  path: string,
  actual: ArrayBuffer,
  expected: ArrayBuffer,
): string | undefined {
  const left = new Uint8Array(actual);
  const right = new Uint8Array(expected);
  if (left.length !== right.length) {
    return `${path}: ${left.length} bytes instead of ${right.length}`;
  }
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) {
      return `${path}: different bytes`;
    }
  }
  return undefined;
}

async function findBlobDifference(
  path: string,
  actual: Blob,
  expected: Blob,
): Promise<string | undefined> {
  if (expected instanceof File !== actual instanceof File) {
    return `${path}: a ${actual.constructor.name} instead of a ${expected.constructor.name}`;
  }
  const fields =
    expected instanceof File ? ['type', 'size', 'name', 'lastModified'] : ['type', 'size'];
  const difference = findFieldDifference(
    path,
    actual as unknown as Record<string, unknown>,
    expected as unknown as Record<string, unknown>,
    fields,
  );
  if (difference) {
    return difference;
  }
  return findBytesDifference(
    path,
    await settleWithin(actual.arrayBuffer(), 'the decoded blob'),
    await expected.arrayBuffer(),
  );
}

async function findBodyDifference(
  path: string,
  actual: Request | Response,
  expected: Request | Response,
): Promise<string | undefined> {
  // A body that was read before serialization is not sent.
  if (expected.bodyUsed) {
    return actual.body === null ? undefined : `${path}.body: a body instead of none`;
  }
  return findBytesDifference(
    `${path}.body`,
    await settleWithin(actual.clone().arrayBuffer(), 'the decoded body'),
    await expected.clone().arrayBuffer(),
  );
}

async function findFormDataDifference(
  path: string,
  actual: FormData,
  expected: FormData,
  options: CompareOptions,
): Promise<string | undefined> {
  const actualEntries = [...actual];
  const expectedEntries = [...expected];
  if (actualEntries.length !== expectedEntries.length) {
    return `${path}: ${actualEntries.length} entries instead of ${expectedEntries.length}`;
  }
  for (let i = 0; i < expectedEntries.length; i++) {
    if (actualEntries[i][0] !== expectedEntries[i][0]) {
      return `${path}<${i}>: key ${JSON.stringify(actualEntries[i][0])} instead of ${JSON.stringify(expectedEntries[i][0])}`;
    }
    const difference = await findDifferenceAsync(
      actualEntries[i][1],
      expectedEntries[i][1],
      options,
      `${path}<${i}>`,
    );
    if (difference) {
      return difference;
    }
  }
  return undefined;
}

interface Read {
  chunks: unknown[];
  error: unknown[];
}

async function readStream(stream: ReadableStream): Promise<Read> {
  const reader = stream.getReader();
  const result: Read = { chunks: [], error: [] };
  for (;;) {
    try {
      const read: ReadableStreamReadResult<unknown> = await settleWithin(
        reader.read(),
        'a read of the decoded stream',
      );
      if (read.done) {
        return result;
      }
      result.chunks.push(read.value);
    } catch (error) {
      result.error.push(error);
      return result;
    }
  }
}

async function findStreamDifference(
  path: string,
  actual: ReadableStream,
  expected: ReadableStream,
  options: CompareOptions,
): Promise<string | undefined> {
  const spec = STREAM_SPECS.get(expected);
  if (!spec) {
    return `${path}: a stream that the generator did not make`;
  }
  const read = await readStream(actual);
  if (spec.error === undefined) {
    if (read.error.length > 0) {
      return `${path}: the stream failed with ${String(read.error[0])}`;
    }
    if (read.chunks.length !== spec.chunks.length) {
      return `${path}: ${read.chunks.length} chunks instead of ${spec.chunks.length}`;
    }
  } else {
    // An error discards the chunks that were not read yet, so the chunks that
    // arrived before it are a prefix of the chunks that were sent.
    if (read.chunks.length > spec.chunks.length) {
      return `${path}: ${read.chunks.length} chunks, more than the ${spec.chunks.length} sent`;
    }
    if (read.error.length === 0) {
      return `${path}: the stream ended without its error`;
    }
    const error = read.error[0];
    if (!(error instanceof Error) || error.message !== spec.error) {
      return `${path}: the stream failed with ${String(error)} instead of ${spec.error}`;
    }
  }
  for (let i = 0; i < read.chunks.length; i++) {
    const difference = await findDifferenceAsync(
      read.chunks[i],
      spec.chunks[i],
      options,
      `${path}<${i}>`,
    );
    if (difference) {
      return difference;
    }
  }
  return undefined;
}

async function waitForAbort(signal: AbortSignal): Promise<void> {
  await settleWithin(
    new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
      } else {
        signal.addEventListener('abort', () => {
          resolve();
        });
      }
    }),
    'the abort of the decoded signal',
  );
}

async function findSignalDifference(
  path: string,
  actual: AbortSignal,
  expected: AbortSignal,
  options: CompareOptions,
): Promise<string | undefined> {
  const aborts =
    expected.aborted || (options.signals === 'eventually' && TIMED_SIGNALS.has(expected));
  if (aborts) {
    await waitForAbort(actual);
  }
  if (actual.aborted !== aborts) {
    return `${path}: aborted is ${actual.aborted} instead of ${aborts}`;
  }
  if (!aborts) {
    return undefined;
  }
  return await findDifferenceAsync(actual.reason, expected.reason, options, `${path}.reason`);
}

async function findPluginDifference(
  actual: object,
  expected: object,
  options: CompareOptions,
  path: string,
): Promise<string | undefined> {
  if (Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) {
    return `${path}: a ${actual.constructor.name} instead of a ${expected.constructor.name}`;
  }
  if (expected instanceof Headers) {
    return findHeadersDifference(path, actual as Headers, expected);
  }
  if (expected instanceof URL) {
    return findFieldDifference(
      path,
      actual as unknown as Record<string, unknown>,
      expected as unknown as Record<string, unknown>,
      ['href'],
    );
  }
  if (expected instanceof URLSearchParams) {
    const left = JSON.stringify([...(actual as URLSearchParams)]);
    const right = JSON.stringify([...expected]);
    return left === right ? undefined : `${path}: ${left} instead of ${right}`;
  }
  if (expected instanceof CustomEvent) {
    const difference = findFieldDifference(
      path,
      actual as unknown as Record<string, unknown>,
      expected as unknown as Record<string, unknown>,
      ['type', 'bubbles', 'cancelable', 'composed'],
    );
    return (
      difference ??
      (await findDifferenceAsync(
        (actual as CustomEvent).detail,
        expected.detail,
        options,
        `${path}.detail`,
      ))
    );
  }
  if (expected instanceof Event) {
    return findFieldDifference(
      path,
      actual as unknown as Record<string, unknown>,
      expected as unknown as Record<string, unknown>,
      ['type', 'bubbles', 'cancelable', 'composed'],
    );
  }
  if (expected instanceof DOMException) {
    return findFieldDifference(
      path,
      actual as unknown as Record<string, unknown>,
      expected as unknown as Record<string, unknown>,
      ['name', 'message', 'code'],
    );
  }
  if (expected instanceof ImageData) {
    const image = actual as ImageData;
    return (
      findFieldDifference(
        path,
        image as unknown as Record<string, unknown>,
        expected as unknown as Record<string, unknown>,
        ['width', 'height', 'colorSpace'],
      ) ?? findCoreDifference(image.data, expected.data)
    );
  }
  if (expected instanceof FormData) {
    return await findFormDataDifference(path, actual as FormData, expected, options);
  }
  if (expected instanceof Blob) {
    return await findBlobDifference(path, actual as Blob, expected);
  }
  if (expected instanceof Request) {
    const request = actual as Request;
    return (
      findFieldDifference(
        path,
        request as unknown as Record<string, unknown>,
        expected as unknown as Record<string, unknown>,
        [
          'method',
          'url',
          'cache',
          'credentials',
          'mode',
          'redirect',
          'referrer',
          'referrerPolicy',
          'integrity',
          'keepalive',
        ],
      ) ??
      findHeadersDifference(`${path}.headers`, request.headers, expected.headers) ??
      (await findBodyDifference(path, request, expected))
    );
  }
  if (expected instanceof Response) {
    const response = actual as Response;
    return (
      findFieldDifference(
        path,
        response as unknown as Record<string, unknown>,
        expected as unknown as Record<string, unknown>,
        ['status', 'statusText'],
      ) ??
      findHeadersDifference(`${path}.headers`, response.headers, expected.headers) ??
      (await findBodyDifference(path, response, expected))
    );
  }
  if (expected instanceof ReadableStream) {
    return await findStreamDifference(path, actual as ReadableStream, expected, options);
  }
  return await findSignalDifference(path, actual as AbortSignal, expected as AbortSignal, options);
}

/**
 * Describes the first place where `actual` differs from `expected`, if any.
 * Reads the streams, bodies and blobs of the decoded value and of the original.
 */
export async function findDifferenceAsync(
  actual: unknown,
  expected: unknown,
  options: CompareOptions,
  path = '$',
  ignoreStack = false,
): Promise<string | undefined> {
  const pairs: Pair[] = [];
  const difference = findCoreDifference(actual, expected, {
    ignoreStack,
    onPair(left, right) {
      if (!isPluginValue(right)) {
        return false;
      }
      pairs.push([left, right]);
      return true;
    },
  });
  if (difference) {
    return path === '$' ? difference : `${path}${difference.slice(1)}`;
  }
  for (const [left, right] of pairs) {
    const pairDifference = await findPluginDifference(left, right, options, path);
    if (pairDifference) {
      return pairDifference;
    }
  }
  return undefined;
}
