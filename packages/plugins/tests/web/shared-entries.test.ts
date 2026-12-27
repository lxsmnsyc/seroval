// oxlint-disable no-unsafe-type-assertion, no-unsafe-assignment, no-unsafe-argument, no-unsafe-member-access, no-unsafe-call, promise-function-async -- The tests edit JSON by hand.
import { fromJSON, toJSON } from 'seroval';
import { describe, expect, it } from 'vitest';
import { FormDataPlugin, HeadersPlugin } from '../../web';

// The serializer writes a pair of its own for every entry. A pair that input
// lists twice would make the constructor parse the same strings again.
describe('entries of Headers and FormData', () => {
  it.each([
    ['Headers', HeadersPlugin, 'value'],
    ['FormData', FormDataPlugin, 'entries'],
  ] as const)('rejects one pair listed twice in binary mode: %s', (_, plugin, field) => {
    const pair: [string, string] = ['key', 'value'];
    expect(() => plugin.binary.deserialize({ [field]: [pair, pair] } as never)).toThrow();
    const equal = [
      ['key', 'value'],
      ['key', 'value'],
    ];
    expect(() => plugin.binary.deserialize({ [field]: equal } as never)).not.toThrow();
  });

  it.each([
    ['Headers', new Headers([['key', 'value']]), 'value'],
    ['FormData', createForm(), 'entries'],
  ] as const)('rejects one pair listed twice in JSON mode: %s', (_, value, field) => {
    const plugins = [HeadersPlugin, FormDataPlugin];
    const json = JSON.parse(JSON.stringify(toJSON(value, { plugins })));
    expect(() => fromJSON(json, { plugins })).not.toThrow();
    const list = json.t.s[field];
    const id = list.a[0].i;
    list.a.push({ t: 4, i: id });
    json.m = [id];
    expect(() => fromJSON(json, { plugins })).toThrow();
  });
});

function createForm(): FormData {
  const form = new FormData();
  form.append('key', 'value');
  return form;
}
