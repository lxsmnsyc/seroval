import { describe, expect, it } from 'vitest';
import { type Stream, createStream } from '../src';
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
});
