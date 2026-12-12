import { assert, describe, expect, it } from 'vitest';
import {
  Feature,
  compileJSON,
  crossSerialize,
  deserialize,
  fromJSON,
  serialize,
  serializeAsync,
  toJSON,
} from '../src';

// An own `__proto__` property, or another reserved key, must come back as an
// own property and must never set the prototype. Restored as fixed examples:
// the properties cover these paths by line, but these inputs pin them.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

describe('Object', () => {
  describe('with an own __proto__ property', () => {
    // `JSON.parse` creates an own enumerable `__proto__` data property
    // (not a prototype), as does any record with a `__proto__` field.
    function makeProtoObject(): Record<string, unknown> {
      const value: unknown = JSON.parse('{"__proto__":5,"value":42}');
      assert(isRecord(value));
      return value;
    }
    function expectPreserved(back: Record<string, unknown>): void {
      const descriptor = Object.getOwnPropertyDescriptor(back, '__proto__');
      expect(descriptor).toBeDefined();
      expect(descriptor?.value).toBe(5);
      expect(Object.getPrototypeOf(back)).toBe(Object.prototype);
      expect(back.value).toBe(42);
    }

    it('supports serialize', () => {
      expectPreserved(deserialize<Record<string, unknown>>(serialize(makeProtoObject())));
    });
    it('supports serializeAsync', async () => {
      expectPreserved(
        deserialize<Record<string, unknown>>(await serializeAsync(makeProtoObject())),
      );
    });
    it('supports toJSON', () => {
      expectPreserved(fromJSON<Record<string, unknown>>(toJSON(makeProtoObject())));
    });
  });
  describe('with a circular own __proto__ property', () => {
    // `parent.child` -> `child`, and `child`'s own enumerable `__proto__`
    // data property holds a back-reference to `parent`. The back-reference
    // forces `__proto__` through the deferred assignment path rather than
    // the inline object literal.
    function makeCircularProtoObject(): Record<string, unknown> {
      const parent: Record<string, unknown> = {};
      const child: unknown = JSON.parse('{"__proto__":0}');
      assert(isRecord(child));
      parent.child = child;
      Object.defineProperty(child, '__proto__', {
        value: parent,
        configurable: true,
        enumerable: true,
        writable: true,
      });
      return parent;
    }
    function expectPreserved(back: Record<string, unknown>): void {
      const child = back.child;
      assert(isRecord(child));
      const descriptor = Object.getOwnPropertyDescriptor(child, '__proto__');
      expect(descriptor).toBeDefined();
      expect(descriptor?.value).toBe(back);
      expect(Object.getPrototypeOf(child)).toBe(Object.prototype);
    }

    it('supports serialize', () => {
      expectPreserved(deserialize<Record<string, unknown>>(serialize(makeCircularProtoObject())));
    });
    it('supports serializeAsync', async () => {
      expectPreserved(
        deserialize<Record<string, unknown>>(await serializeAsync(makeCircularProtoObject())),
      );
    });
    it('supports toJSON', () => {
      expectPreserved(fromJSON<Record<string, unknown>>(toJSON(makeCircularProtoObject())));
    });
  });
  describe.each([
    'constructor',
    'prototype',
    '__proto__',
    '__defineGetter__',
    '__defineSetter__',
    '__lookupGetter__',
    '__lookupSetter__',
  ])('with a circular reserved property %s', (key) => {
    function makeCircularObject(): Record<string, unknown> {
      const parent: Record<string, unknown> = {};
      const child = {};
      parent.child = child;
      Object.defineProperty(child, key, {
        value: parent,
        configurable: true,
        enumerable: true,
        writable: true,
      });
      return parent;
    }

    function expectPreserved(back: Record<string, unknown>): void {
      const child = back.child;
      assert(isRecord(child));
      expect(Object.getOwnPropertyDescriptor(child, key)).toEqual({
        value: back,
        configurable: true,
        enumerable: true,
        writable: true,
      });
      expect(Object.getPrototypeOf(child)).toBe(Object.prototype);
    }

    it('preserves the key through serialize', () => {
      expectPreserved(deserialize(serialize(makeCircularObject())));
    });

    it('preserves the key through serializeAsync', async () => {
      expectPreserved(deserialize(await serializeAsync(makeCircularObject())));
    });

    it('preserves the key through compileJSON', () => {
      expectPreserved(deserialize(compileJSON(toJSON(makeCircularObject()))));
    });

    it('preserves the key through crossSerialize', () => {
      const payload = crossSerialize(makeCircularObject());
      // oxlint-disable-next-line eslint/no-new-func, typescript/no-implied-eval, typescript/no-unsafe-call -- evaluates the serialized output.
      const back: unknown = new Function('$R', `return (${payload})`)([]);
      assert(isRecord(back));
      expectPreserved(back);
    });
  });
});

describe('Error', () => {
  describe('with an own __proto__ field', () => {
    function makeError(): Error {
      const error = new Error('field');
      Object.defineProperty(error, '__proto__', {
        value: { retained: true },
        configurable: true,
        enumerable: true,
        writable: true,
      });
      return error;
    }

    function expectPreserved(back: Error): void {
      expect(Object.getPrototypeOf(back)).toBe(Error.prototype);
      expect(Object.getOwnPropertyDescriptor(back, '__proto__')).toEqual({
        value: { retained: true },
        configurable: true,
        enumerable: true,
        writable: true,
      });
      expect(back.message).toBe('field');
    }

    it.each([0, Feature.ObjectAssign])(
      'preserves the field through serialize with disabled features %i',
      (disabledFeatures) => {
        expectPreserved(deserialize(serialize(makeError(), { disabledFeatures })));
      },
    );

    it('preserves the field through serializeAsync', async () => {
      expectPreserved(deserialize(await serializeAsync(makeError())));
    });

    it('preserves the field through JSON', () => {
      expectPreserved(fromJSON(toJSON(makeError())));
    });

    it('preserves the field through crossSerialize', () => {
      const payload = crossSerialize(makeError());
      // oxlint-disable-next-line eslint/no-new-func, typescript/no-implied-eval, typescript/no-unsafe-call -- evaluates the serialized output.
      const back: unknown = new Function('$R', `return (${payload})`)([]);
      assert(back instanceof Error);
      expectPreserved(back);
    });
  });
});
