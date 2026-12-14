import { SerovalDeserializationError, SerovalPluginValidationError, toJSON } from 'seroval';
import { describe, expect, it, vi } from 'vitest';
import { SerovalTransportError, VALUE_FIELD, fromFormData, toFormData } from '../src/web';

function getCause(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SerovalDeserializationError);
    return error instanceof SerovalDeserializationError ? error.cause : undefined;
  }
  throw new Error('Expected an error.');
}

// Copies `form` with one field of the root plugin node replaced by `value`.
function tamperRoot(form: FormData, field: string, value: unknown): FormData {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The test builds malformed input on purpose.
  const json = JSON.parse(String(form.get(VALUE_FIELD))) as { t: { s: Record<string, unknown> } };
  json.t.s[field] = toJSON(value).t;
  const tampered = new FormData();
  for (const [name, part] of form.entries()) {
    tampered.set(name, name === VALUE_FIELD ? JSON.stringify(json) : part);
  }
  return tampered;
}

describe('form data', () => {
  it('checks the fields of a blob node with its validators', async () => {
    const form = await toFormData(new File(['x'], 'a.txt', { lastModified: 1 }));
    const fields: [field: string, value: unknown][] = [
      ['i', -1],
      ['i', 0.5],
      ['t', 1],
      ['n', 1],
      ['l', '1'],
    ];
    for (const [field, value] of fields) {
      const cause = getCause(() => fromFormData(tamperRoot(form, field, value)));
      expect(cause).toBeInstanceOf(SerovalPluginValidationError);
      expect(cause).toMatchObject({ field });
    }
  });

  it('checks the entries of a form data node with its validator', async () => {
    const form = await toFormData(new FormData());
    const entries: unknown[] = ['text', [['name']], [[1, 'value']], [['name', 1]]];
    for (const value of entries) {
      const cause = getCause(() => fromFormData(tamperRoot(form, 'e', value)));
      expect(cause).toBeInstanceOf(SerovalPluginValidationError);
      expect(cause).toMatchObject({ field: 'e' });
    }
  });

  it('refuses form data values that share one entries list', async () => {
    const first = new FormData();
    first.set('name', 'value');
    const second = new FormData();
    second.set('name', 'value');
    const field = (await toFormData([first, second])).get(VALUE_FIELD);
    if (typeof field !== 'string') {
      throw new Error('Expected the value field.');
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The test builds malformed input on purpose.
    const json = JSON.parse(field) as {
      t: { a: { s: { e: { t: number; i: number } } }[] };
      m: number[];
    };
    // Point the second value at the entries list of the first.
    const shared = json.t.a[0].s.e.i;
    json.t.a[1].s.e = { t: 4, i: shared };
    json.m.push(shared);
    const tampered = new FormData();
    tampered.set(VALUE_FIELD, JSON.stringify(json));
    const cause = getCause(() => fromFormData(tampered));
    expect(cause).toBeInstanceOf(SerovalTransportError);
  });

  it('decodes a form data value that the value holds twice', async () => {
    const entry = new FormData();
    entry.set('name', 'value');
    const result = fromFormData<FormData[]>(await toFormData([entry, entry]));
    expect(result[0]).toBe(result[1]);
    expect(result[0].get('name')).toBe('value');
  });

  it('reads the form fields once, however many blobs the value has', async () => {
    const blobs: Blob[] = [];
    for (let i = 0; i < 100; i++) {
      blobs.push(new Blob([String(i)]));
    }
    const form = await toFormData(blobs);
    const get = vi.spyOn(form, 'get');
    const result = fromFormData<Blob[]>(form);
    expect(result).toHaveLength(100);
    expect(await result[99].text()).toBe('99');
    // One read of the value field. The parts are indexed in one pass, since
    // `form.get` scans every entry.
    expect(get).toHaveBeenCalledTimes(1);
  });
});
