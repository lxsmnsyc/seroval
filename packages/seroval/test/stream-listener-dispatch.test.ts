import { describe, expect, it } from 'vitest';
import { type Stream, createStream, serialize } from '../src';
import type { StreamListener } from '../src/core/stream';
import { SERIALIZED_STREAM_CONSTRUCTOR, STREAM_CONSTRUCTOR } from '../src/core/constructors';

type Make = () => Stream<unknown>;

// The serialized output embeds the constructor as source text, so run it the same way.
// oxlint-disable-next-line eslint/no-new-func, typescript/no-implied-eval, typescript/no-unsafe-call, typescript/no-unsafe-type-assertion -- evaluates the library's own source text.
const evaluate = new Function(
  `return (${SERIALIZED_STREAM_CONSTRUCTOR})`,
)() as () => Stream<unknown>;

const IMPLEMENTATIONS: [string, Make][] = [
  ['createStream', () => createStream()],
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the constructor returns a structural stream.
  ['STREAM_CONSTRUCTOR', () => STREAM_CONSTRUCTOR() as unknown as Stream<unknown>],
  ['evaluated STREAM_CONSTRUCTOR source', () => evaluate()],
];

function record(
  into: unknown[],
  tag: string,
  fail?: Error,
  only?: string,
): StreamListener<unknown> {
  return {
    next(value: unknown) {
      into.push([tag, 'next', value]);
      if (fail && (!only || only === 'next')) {
        throw fail;
      }
    },
    return(value: unknown) {
      into.push([tag, 'return', value]);
      if (fail && (!only || only === 'return')) {
        throw fail;
      }
    },
    throw(value: unknown) {
      into.push([tag, 'throw', value]);
      if (fail && (!only || only === 'throw')) {
        throw fail;
      }
    },
  };
}

// Counts the subscription entries a stream holds. The class keeps them in a
// field. The constructor keeps them in a closure, so its array is caught as it
// receives its first entry.
function spyOnSubscriptions(stream: Stream<unknown>): { count(): number; stop(): void } {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- reads a private field of the class.
  const field = (stream as unknown as { listeners?: unknown[] }).listeners;
  if (field) {
    return {
      count: () => field.length,
      stop() {},
    };
  }
  let held: unknown[] | undefined;
  const original = Array.prototype.push;
  // vi.spyOn would call push itself while tracking, so the method is swapped by hand.
  // oxlint-disable-next-line eslint/no-extend-native -- restored by stop().
  Array.prototype.push = function push(this: unknown[], ...items: unknown[]): number {
    const [first] = items;
    if (items.length === 1 && typeof first === 'object' && first !== null && 'l' in first) {
      // oxlint-disable-next-line typescript/no-this-alias -- keeps the array that receives the entry.
      held = this;
    }
    return original.apply(this, items);
  };
  return {
    count: () => held?.length ?? Infinity,
    stop() {
      // oxlint-disable-next-line eslint/no-extend-native -- puts the method back.
      Array.prototype.push = original;
    },
  };
}

describe.each(IMPLEMENTATIONS)('%s', (_name, make) => {
  describe('listener that throws on the end event', () => {
    for (const end of ['return', 'throw'] as const) {
      it(`still ends the stream on ${end}`, () => {
        const s = make();
        const log: unknown[] = [];
        const boom = new Error('boom');
        s.on(record(log, 'A', boom, end));
        s.on(record(log, 'B'));
        s.next(1);
        expect(() => {
          s[end](9);
        }).toThrow(boom);
        // B still gets the end event.
        expect(log).toContainEqual(['B', end, 9]);
        // Later calls do nothing.
        s.next(2);
        expect(log).not.toContainEqual(['B', 'next', 2]);
        // A late listener sees the values and the end.
        const late: unknown[] = [];
        s.on(record(late, 'L'));
        expect(late).toEqual([
          ['L', 'next', 1],
          ['L', end, 9],
        ]);
      });
    }
  });

  describe('listener that throws on next', () => {
    it('lets the other listeners get the value, then rethrows', () => {
      const s = make();
      const log: unknown[] = [];
      const boom = new Error('boom');
      s.on(record(log, 'A', boom));
      s.on(record(log, 'B'));
      expect(() => {
        s.next(1);
      }).toThrow(boom);
      expect(log).toEqual([
        ['A', 'next', 1],
        ['B', 'next', 1],
      ]);
      // The stream stays open.
      expect(() => {
        s.next(2);
      }).toThrow(boom);
      expect(log).toContainEqual(['B', 'next', 2]);
    });
  });

  describe('listener added during next', () => {
    it('gets the value once', () => {
      const s = make();
      const late: unknown[] = [];
      let added = false;
      s.on({
        next() {
          if (!added) {
            added = true;
            s.on(record(late, 'L'));
          }
        },
        return() {},
        throw() {},
      });
      s.next(1);
      s.next(2);
      expect(late).toEqual([
        ['L', 'next', 1],
        ['L', 'next', 2],
      ]);
    });

    it('gets the value once when it reuses a removed slot', () => {
      const s = make();
      const late: unknown[] = [];
      const removeB: { current?: () => void } = {};
      s.on({
        next() {
          if (removeB.current) {
            removeB.current();
            removeB.current = undefined;
            s.on(record(late, 'L'));
          }
        },
        return() {},
        throw() {},
      });
      removeB.current = s.on(record([], 'B'));
      s.on(record([], 'C'));
      s.next(1);
      expect(late).toEqual([['L', 'next', 1]]);
    });

    it('does not call a listener removed during the dispatch', () => {
      const s = make();
      const log: unknown[] = [];
      const removeB: { current?: () => void } = {};
      s.on({
        next() {
          removeB.current?.();
        },
        return() {},
        throw() {},
      });
      removeB.current = s.on(record(log, 'B'));
      s.next(1);
      expect(log).toEqual([]);
    });
  });

  it('gives later listeners the value, then the end, when a listener ends the stream', () => {
    const s = make();
    const log: unknown[] = [];
    s.on({
      next() {
        s.return(7);
      },
      return() {},
      throw() {},
    });
    s.on(record(log, 'B'));
    s.next(1);
    expect(log).toEqual([
      ['B', 'next', 1],
      ['B', 'return', 7],
    ]);
  });

  it('delivers an event sent from a listener after the current one reaches everyone', () => {
    const s = make();
    const log: unknown[] = [];
    let sent = false;
    s.on({
      next() {
        if (!sent) {
          sent = true;
          s.next(2);
        }
      },
      return() {},
      throw() {},
    });
    s.on(record(log, 'B'));
    s.next(1);
    expect(log).toEqual([
      ['B', 'next', 1],
      ['B', 'next', 2],
    ]);
  });

  it('ends a listener once when it ends the stream during its replay', () => {
    const s = make();
    const log: unknown[] = [];
    s.next(1);
    s.next(2);
    s.on({
      next() {
        s.return(99);
      },
      return(value) {
        log.push(['return', value]);
      },
      throw() {},
    });
    expect(log).toEqual([['return', 99]]);
  });

  it('ignores extra arguments to on', () => {
    const plain = make();
    const extra = make();
    const a: unknown[] = [];
    const b: unknown[] = [];
    for (const s of [plain, extra]) {
      s.next(1);
      s.next(2);
      s.next(3);
    }
    plain.on(record(a, 'L'));
    (extra.on as (listener: StreamListener<unknown>, start: number) => () => void)(
      record(b, 'L'),
      2,
    );
    expect(b).toEqual(a);
    expect(a).toHaveLength(3);
  });

  it('keeps the listener list bounded when a listener resubscribes during next', () => {
    const s = make();
    const quiet = { next() {}, return() {}, throw() {} };
    let off: (() => void) | undefined;
    const spy = spyOnSubscriptions(s);
    try {
      off = s.on(quiet);
      s.on({
        next() {
          off?.();
          off = s.on(quiet);
        },
        return() {},
        throw() {},
      });
      for (let i = 0; i < 300; i++) {
        s.next(i);
      }
      expect(spy.count()).toBeLessThanOrEqual(3);
    } finally {
      spy.stop();
    }
  });

  it('removes a listener after the end without effect', () => {
    const s = make();
    const log: unknown[] = [];
    const off = s.on(record(log, 'A'));
    s.next(1);
    s.return(2);
    off();
    expect(log).toEqual([
      ['A', 'next', 1],
      ['A', 'return', 2],
    ]);
  });
});

describe('serialized stream', () => {
  it('evaluates from serialize output and behaves like createStream', () => {
    const source = createStream<number>();
    source.next(1);
    source.return(2);
    // oxlint-disable-next-line eslint/no-new-func, typescript/no-implied-eval, typescript/no-unsafe-call, typescript/no-unsafe-type-assertion -- evaluates serialize output.
    const copy = new Function(`return ${serialize({ s: source })}`)() as { s: Stream<number> };
    const fromSource: unknown[] = [];
    const fromCopy: unknown[] = [];
    source.on(record(fromSource, 'L'));
    copy.s.on(record(fromCopy, 'L'));
    expect(fromCopy).toEqual(fromSource);
    expect(fromCopy).toEqual([
      ['L', 'next', 1],
      ['L', 'return', 2],
    ]);
  });
});
