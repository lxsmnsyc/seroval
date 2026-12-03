import { describe, expect, it } from 'vitest';
import { crossSerialize, deserialize, fromJSON, serialize, toJSON } from '../src';
import { evaluateCross } from './utils/cross';

// A cyclic item is written as an empty slot and assigned after the sequence
// exists. Later values have to stay at their own indexes.
describe('iterables that yield themselves', () => {
  function selfThen(value: number): Iterable<unknown> & { tag: string } {
    const source = {
      tag: 'root',
      *[Symbol.iterator]() {
        yield source;
        yield value;
      },
    };
    return source;
  }

  function aroundSelf(): Iterable<unknown> & { tag: string } {
    const source = {
      tag: 'root',
      *[Symbol.iterator]() {
        yield 1;
        yield source;
        yield 3;
      },
    };
    return source;
  }

  function onlySelf(): Iterable<unknown> & { tag: string } {
    const source = {
      tag: 'root',
      *[Symbol.iterator]() {
        yield source;
      },
    };
    return source;
  }

  function throwsAfterSelf(): Iterable<unknown> & { tag: string } {
    const source = {
      tag: 'root',
      *[Symbol.iterator]() {
        yield source;
        throw new Error('fail');
      },
    };
    return source;
  }

  function valuesOf(source: Iterable<unknown>): unknown[] {
    return [...source];
  }

  it('keeps the value after a self yield in serialize', () => {
    const source = selfThen(2);
    const back = deserialize<typeof source>(serialize(source));
    expect(valuesOf(back)).toStrictEqual([back, 2]);
  });

  it('keeps the value after a self yield in crossSerialize', () => {
    const source = selfThen(2);
    const back = evaluateCross<typeof source>(crossSerialize(source));
    expect(valuesOf(back)).toStrictEqual([back, 2]);
  });

  it('keeps a self yield between two values', () => {
    const source = aroundSelf();
    const back = deserialize<typeof source>(serialize(source));
    expect(valuesOf(back)).toStrictEqual([1, back, 3]);
  });

  it('keeps a self yield that is the only value', () => {
    const source = onlySelf();
    const back = deserialize<typeof source>(serialize(source));
    expect(valuesOf(back)).toStrictEqual([back]);
  });

  it('keeps an error thrown after a self yield', () => {
    const back = deserialize<ReturnType<typeof throwsAfterSelf>>(serialize(throwsAfterSelf()));
    const iterator = back[Symbol.iterator]();
    const first = iterator.next();
    expect(first.done).toBe(false);
    expect(first.value).toBe(back);
    expect(() => iterator.next()).toThrow('fail');
  });

  it('keeps the value after a self yield in fromJSON', () => {
    const source = selfThen(2);
    const back = fromJSON<typeof source>(toJSON(source));
    expect(valuesOf(back)).toStrictEqual([back, 2]);
  });
});
