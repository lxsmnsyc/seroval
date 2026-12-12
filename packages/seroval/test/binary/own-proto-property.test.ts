import { describe, expect, it } from 'vitest';
import { roundtrip } from './utils';

describe('binary own __proto__ property', () => {
  it('does not pollute the prototype', async () => {
    const source: Record<string, unknown> = {};
    Object.defineProperty(source, '__proto__', {
      value: { polluted: true },
      configurable: true,
      enumerable: true,
      writable: true,
    });
    const { value } = await roundtrip<Record<string, unknown>>(source);
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(Object.hasOwn(value, '__proto__')).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBe(undefined);
  });
});
