// oxlint-disable no-unsafe-type-assertion -- The decoded form value is read as the value that was sent.
import fc from 'fast-check';
import { SerovalError, createReference } from 'seroval';
import { describe, expect, it } from 'vitest';
import { FUZZ_PARAMETERS, isAdoptedValue } from '../../../seroval/test/properties/arbitraries';
import {
  FILE_FIELD,
  SerovalTransportError,
  VALUE_FIELD,
  fromFormData,
  fromFormRequest,
  toFormData,
  toFormRequest,
} from '../../src/web';
import { findDifference, valueArb } from './generators';
import {
  byteMutationsArb,
  expectDecoderError,
  isExpectedError,
  jsonMutationsArb,
  mutateBytes,
  mutateJSON,
  settleWithin,
} from './support';

let thenables = 0;

// seroval refuses a thenable as it decodes, and the reader refuses one that
// gets past it.
function isThenableRefusal(error: unknown): boolean {
  return error instanceof SerovalTransportError || error instanceof SerovalError;
}

const typeArb = fc.constantFrom('', 'text/plain', 'application/octet-stream', 'image/png');

// A file name that a multipart body keeps as it is.
const nameArb = fc.stringMatching(/^[a-z0-9._-]{1,8}$/);

const blobArb = fc
  .tuple(fc.uint8Array({ maxLength: 32 }), typeArb)
  .map(([bytes, type]) => new Blob([bytes], { type }));

const fileArb = fc
  .tuple(fc.uint8Array({ maxLength: 32 }), nameArb, typeArb, fc.nat({ max: 2 ** 40 }))
  .map(([bytes, name, type, lastModified]) => new File([bytes], name, { type, lastModified }));

const partArb = fc.oneof(blobArb, fileArb);

const formArb = fc
  .array(
    fc.tuple(
      nameArb,
      fc.oneof(
        fc.string({ maxLength: 8 }),
        fc.tuple(fileArb, nameArb).map(([file, name]) => ({ file, name })),
      ),
    ),
    { maxLength: 4 },
  )
  .map((entries) => {
    const form = new FormData();
    for (const [name, entry] of entries) {
      if (typeof entry === 'string') {
        form.append(name, entry);
      } else {
        form.append(name, entry.file, entry.name);
      }
    }
    return form;
  });

/** A value with files and blobs at any depth, shared, in form data and behind a promise. */
const fileValueArb = fc
  .tuple(
    valueArb.filter((value) => !isAdoptedValue(value)),
    fc.array(partArb, { maxLength: 4 }),
    formArb,
    partArb,
    fc.boolean(),
  )
  .map(([data, parts, form, later, share]) => ({
    data,
    parts: share && parts.length > 0 ? [...parts, parts[0]] : parts,
    nested: { form, list: [form] },
    later: Promise.resolve(later),
  }));

/** Describes blobs, files, form data and promises as plain values, so `findDifference` compares them. */
async function describeValue(value: unknown): Promise<unknown> {
  if (value instanceof Promise) {
    return { promise: await describeValue(await value) };
  }
  if (value instanceof File) {
    return {
      file: [
        value.name,
        value.type,
        value.lastModified,
        [...new Uint8Array(await value.arrayBuffer())],
      ],
    };
  }
  if (value instanceof Blob) {
    return { blob: [value.type, [...new Uint8Array(await value.arrayBuffer())]] };
  }
  if (value instanceof FormData) {
    const entries: unknown[] = [];
    for (const [name, entry] of value.entries()) {
      entries.push([name, await describeValue(entry)]);
    }
    return { form: entries };
  }
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const item of value) {
      items.push(await describeValue(item));
    }
    return items;
  }
  if (typeof value === 'object' && value !== null) {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (key !== 'data') {
        result[key] = await describeValue(Reflect.get(value, key));
      }
    }
    return result;
  }
  return value;
}

async function expectSameFiles(actual: unknown, expected: unknown): Promise<void> {
  const decoded = actual as { data: unknown };
  const sent = expected as { data: unknown };
  const dataDifference = findDifference(decoded.data, sent.data);
  if (dataDifference) {
    throw new Error(`the decoded value differs at data${dataDifference.slice(1)}`);
  }
  const difference = findDifference(
    await settleWithin(describeValue(actual), 'the decoded files'),
    await describeValue(expected),
  );
  if (difference) {
    throw new Error(`the decoded value differs at ${difference}`);
  }
}

describe('form data round trip', () => {
  it('sends any value through form data', async () => {
    await fc.assert(
      fc.asyncProperty(valueArb, async (value) => {
        const result = fromFormData(await toFormData({ value }));
        const difference = findDifference(result, { value });
        if (difference) {
          throw new Error(`the decoded value differs at ${difference}`);
        }
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('sends files, blobs and form data as parts', async () => {
    await fc.assert(
      fc.asyncProperty(fileValueArb, async (value) => {
        const form = await toFormData(value);
        await expectSameFiles(fromFormData(form), value);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('sends files through a request body', async () => {
    await fc.assert(
      fc.asyncProperty(fileValueArb, async (value) => {
        const request = await toFormRequest('http://localhost/api', value);
        await expectSameFiles(await fromFormRequest(request), value);
      }),
      FUZZ_PARAMETERS,
    );
  });
});

/** Copies `form`, changing the fields `change` picks. */
function copyForm(
  form: FormData,
  change: (name: string, entry: FormDataEntryValue) => FormDataEntryValue | undefined,
): FormData {
  const copy = new FormData();
  for (const [name, entry] of form.entries()) {
    const changed = change(name, entry);
    if (changed !== undefined) {
      copy.append(name, changed);
    }
  }
  return copy;
}

const tamperArb = fc.oneof(
  fc.record({ kind: fc.constant('json' as const), mutations: jsonMutationsArb }),
  fc.record({ kind: fc.constant('text' as const), mutations: byteMutationsArb }),
  fc.record({ kind: fc.constant('drop' as const), at: fc.nat({ max: 8 }) }),
  fc.record({
    kind: fc.constant('string' as const),
    at: fc.nat({ max: 8 }),
    text: fc.string({ maxLength: 8 }),
  }),
  fc.record({
    kind: fc.constant('extra' as const),
    name: fc.constantFrom(VALUE_FIELD, `${FILE_FIELD}0`, `${FILE_FIELD}9`, `${FILE_FIELD}-1`),
  }),
  fc.record({ kind: fc.constant('field' as const), text: fc.string({ maxLength: 16 }) }),
);

describe('untrusted form data', () => {
  it('refuses a form whose file part is missing or is not a file', async () => {
    await fc.assert(
      fc.asyncProperty(
        fileValueArb.filter((value) => value.parts.length > 0),
        fc.boolean(),
        fc.string({ maxLength: 8 }),
        async (value, drop, text) => {
          const form = await toFormData(value);
          const replacement = drop ? undefined : text;
          // The first file of `parts` is read as the value decodes, not behind a promise.
          const tampered = copyForm(form, (name, entry) =>
            name === `${FILE_FIELD}0` ? replacement : entry,
          );
          let error: unknown;
          try {
            fromFormData(tampered);
          } catch (thrown) {
            error = thrown;
          }
          // `fromJSON` wraps the error of a plugin in its own.
          if (!isExpectedError(error)) {
            throw new Error('a form without its file part must fail');
          }
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('refuses a request whose value is a thenable, and never calls its then', async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), async (nested) => {
        let called = 0;
        const thenable = createReference(`form-then-${thenables++}`, {
          // oxlint-disable-next-line unicorn/no-thenable -- A hostile value that the reader must not call.
          then() {
            called++;
          },
        });
        // `toFormData` never calls `then` of a thenable it only reads as a reference.
        const form = await toFormData(nested ? { thenable } : thenable);
        const request = new Request('http://localhost/api', { method: 'POST', body: form });
        await expect(fromFormRequest(request)).rejects.toSatisfy(isThenableRefusal);
        expect(called).toBe(0);
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('makes a POST request unless the init says otherwise', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.option(fc.constantFrom('PUT', 'PATCH', 'DELETE'), { nil: undefined }),
        async (method) => {
          const request = await toFormRequest(
            'http://localhost/api',
            1,
            method ? { init: { method } } : {},
          );
          expect(request.method).toBe(method ?? 'POST');
        },
      ),
      FUZZ_PARAMETERS,
    );
  });

  it('fails with a seroval error on tampered form data, and never hangs', async () => {
    await fc.assert(
      fc.asyncProperty(fileValueArb, tamperArb, async (value, tamper) => {
        const form = await toFormData(value);
        let tampered: FormData;
        switch (tamper.kind) {
          case 'json': {
            const json = mutateJSON(JSON.parse(form.get(VALUE_FIELD) as string), tamper.mutations);
            tampered = copyForm(form, (name, entry) =>
              name === VALUE_FIELD ? JSON.stringify(json) : entry,
            );
            break;
          }
          case 'text': {
            const text = new TextEncoder().encode(form.get(VALUE_FIELD) as string);
            const changed = new TextDecoder().decode(mutateBytes(text, tamper.mutations));
            tampered = copyForm(form, (name, entry) => (name === VALUE_FIELD ? changed : entry));
            break;
          }
          case 'drop': {
            let index = 0;
            tampered = copyForm(form, (_, entry) => (index++ === tamper.at ? undefined : entry));
            break;
          }
          case 'string': {
            let index = 0;
            tampered = copyForm(form, (name, entry) =>
              index++ === tamper.at && name !== VALUE_FIELD ? tamper.text : entry,
            );
            break;
          }
          case 'extra':
            tampered = copyForm(form, (_, entry) => entry);
            tampered.append(tamper.name, 'extra');
            break;
          default:
            tampered = new FormData();
            tampered.append(VALUE_FIELD, tamper.text);
        }
        let decoded: unknown;
        try {
          decoded = fromFormData(tampered);
        } catch (error) {
          expectDecoderError(error);
          return;
        }
        // Whatever decoded must be settled without a call into the input.
        await settleWithin(describeValue(decoded), 'the decoded files');
      }),
      FUZZ_PARAMETERS,
    );
  });

  it('refuses a form without the value field, and a request without form data', async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ maxLength: 32 }), async (text) => {
        const form = new FormData();
        form.append(`${FILE_FIELD}0`, text);
        let error: unknown;
        try {
          fromFormData(form);
        } catch (thrown) {
          error = thrown;
        }
        if (!(error instanceof SerovalTransportError)) {
          throw new Error('a form without the value field must fail');
        }
        const request = new Request('http://localhost/api', { method: 'POST', body: text });
        await fromFormRequest(request).then(
          () => {
            throw new Error('a body that is not form data must fail');
          },
          (rejection: unknown) => {
            if (!(rejection instanceof SerovalTransportError)) {
              throw rejection;
            }
          },
        );
      }),
      FUZZ_PARAMETERS,
    );
  });
});
