// oxlint-disable no-unsafe-type-assertion -- The decoded value is read as the value that was sent.
import fc from 'fast-check';
import type { Plugin, SerovalNode } from 'seroval';
import { createPlugin } from 'seroval';
import { describe, it } from 'vitest';
import { FUZZ_PARAMETERS } from '../../../seroval/test/properties/arbitraries';
import { carrierArb, connect } from './pipelines';
import { settleWithin } from './support';

class Point {
  x: number;

  constructor(x: number) {
    this.x = x;
  }
}

const PointPlugin: Plugin<Point, { x: SerovalNode }> = createPlugin<Point, { x: SerovalNode }>({
  tag: 'transport/point',
  test(value) {
    return value instanceof Point;
  },
  parse: {
    sync: (value, ctx) => ({ x: ctx.parse(value.x) }),
    async: async (value, ctx) => ({ x: await ctx.parse(value.x) }),
    stream: (value, ctx) => ({ x: ctx.parse(value.x) }),
  },
  serialize: (node, ctx) => `new Point(${ctx.serialize(node.x)})`,
  deserialize: (node, ctx) => new Point(ctx.deserialize<number>(node.x)),
});

async function* generate(points: Point[]): AsyncGenerator<Point> {
  for (const point of points) {
    await Promise.resolve();
    yield point;
  }
}

const pointArb = fc.integer({ min: -1000, max: 1000 }).map((x) => new Point(x));

describe('plugin values', () => {
  it('arrive as instances in a value, a promise and a stream chunk, over every carrier', async () => {
    await fc.assert(
      fc.asyncProperty(
        carrierArb,
        pointArb,
        fc.array(pointArb, { maxLength: 4 }),
        pointArb,
        fc.array(pointArb, { maxLength: 4 }),
        async (carrier, point, list, later, items) => {
          const connection = connect(
            'json',
            carrier,
            { point, list, later: Promise.resolve(later), items: generate(items) },
            { plugins: [PointPlugin] },
          );
          const decoded = (await settleWithin(connection.reader.value, 'the value')) as {
            point: Point;
            list: Point[];
            later: Promise<Point>;
            items: AsyncIterable<Point>;
          };
          const received: Point[] = [];
          for await (const item of decoded.items) {
            received.push(item);
          }
          const sent = [point, ...list, later, ...items];
          const got = [decoded.point, ...decoded.list, await decoded.later, ...received];
          if (sent.length !== got.length) {
            throw new Error('a plugin value went missing');
          }
          for (let i = 0; i < sent.length; i++) {
            if (!(got[i] instanceof Point) || got[i].x !== sent[i].x) {
              throw new Error(`the plugin value ${i} did not arrive as it was sent`);
            }
          }
          await settleWithin(connection.reader.settled, 'the stream');
        },
      ),
      FUZZ_PARAMETERS,
    );
  });
});
