import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { type Stream, createStream } from '../../src';
import { SERIALIZED_STREAM_CONSTRUCTOR, STREAM_CONSTRUCTOR } from '../../src/core/constructors';
import type { StreamListener } from '../../src/core/stream';
import { FUZZ_PARAMETERS } from './arbitraries';

// The serialized output embeds the constructor as source text, so run it the same way.
// oxlint-disable-next-line eslint/no-new-func, typescript/no-implied-eval, typescript/no-unsafe-call, typescript/no-unsafe-type-assertion -- evaluates the library's own source text.
const evaluate = new Function(
  `return (${SERIALIZED_STREAM_CONSTRUCTOR})`,
)() as () => Stream<unknown>;

const IMPLEMENTATIONS: [string, () => Stream<unknown>][] = [
  ['createStream', () => createStream()],
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the constructor returns a structural stream.
  ['STREAM_CONSTRUCTOR', () => STREAM_CONSTRUCTOR() as unknown as Stream<unknown>],
  ['evaluated STREAM_CONSTRUCTOR source', () => evaluate()],
];

// What a listener does when it receives its n-th event.
type Reaction =
  | { t: 'none' }
  | { t: 'on'; spec: number }
  | { t: 'off'; target: number }
  | { t: 'next' | 'return' | 'throw' | 'fail' };

type Operation =
  | { t: 'on'; spec: number }
  | { t: 'off'; target: number }
  | { t: 'next' | 'return' | 'throw' };

interface Scenario {
  specs: Reaction[][];
  operations: Operation[];
}

const reactionArb: fc.Arbitrary<Reaction> = fc.oneof(
  { weight: 3, arbitrary: fc.constant<Reaction>({ t: 'none' }) },
  {
    weight: 2,
    arbitrary: fc.record({ t: fc.constant('on' as const), spec: fc.nat({ max: 3 }) }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ t: fc.constant('off' as const), target: fc.nat({ max: 11 }) }),
  },
  { weight: 3, arbitrary: fc.constant<Reaction>({ t: 'next' }) },
  { weight: 1, arbitrary: fc.constant<Reaction>({ t: 'return' }) },
  { weight: 1, arbitrary: fc.constant<Reaction>({ t: 'throw' }) },
  { weight: 2, arbitrary: fc.constant<Reaction>({ t: 'fail' }) },
);

const operationArb: fc.Arbitrary<Operation> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ t: fc.constant('on' as const), spec: fc.nat({ max: 3 }) }) },
  {
    weight: 2,
    arbitrary: fc.record({ t: fc.constant('off' as const), target: fc.nat({ max: 11 }) }),
  },
  { weight: 6, arbitrary: fc.constant<Operation>({ t: 'next' }) },
  { weight: 1, arbitrary: fc.constant<Operation>({ t: 'return' }) },
  { weight: 1, arbitrary: fc.constant<Operation>({ t: 'throw' }) },
);

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  specs: fc.array(fc.array(reactionArb, { maxLength: 5 }), { minLength: 4, maxLength: 4 }),
  operations: fc.array(operationArb, { minLength: 1, maxLength: 14 }),
});

type Event = ['next' | 'return' | 'throw', number];

interface Instance {
  events: Event[];
  unsubscribed: boolean;
  // Whether the stream had ended when the listener was removed.
  removedBeforeEnd: boolean;
  unsubscribe: (() => void) | undefined;
}

const MAX_INSTANCES = 12;
const MAX_SENDS = 40;

// Runs a scenario against a stream and returns the instances and the sent values.
function runScenario(
  stream: Stream<unknown>,
  scenario: Scenario,
): { instances: Instance[]; sent: Event[]; ended: boolean } {
  const instances: Instance[] = [];
  const sent: Event[] = [];
  let ended = false;
  let counter = 0;

  function send(kind: 'next' | 'return' | 'throw'): void {
    if (counter >= MAX_SENDS) {
      return;
    }
    const value = ++counter;
    if (!ended) {
      sent.push([kind, value]);
      ended = kind !== 'next';
    }
    stream[kind](value);
  }

  function remove(target: number): void {
    const instance = instances[target % MAX_INSTANCES];
    if (instance.unsubscribe && !instance.unsubscribed) {
      instance.removedBeforeEnd = !ended;
      instance.unsubscribed = true;
      instance.unsubscribe();
    }
  }

  function subscribe(spec: number): void {
    if (instances.length >= MAX_INSTANCES) {
      return;
    }
    const reactions = scenario.specs[spec % scenario.specs.length];
    const instance: Instance = {
      events: [],
      unsubscribed: false,
      removedBeforeEnd: false,
      unsubscribe: undefined,
    };
    instances.push(instance);
    function receive(kind: Event[0], value: unknown): void {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the scenario only sends numbers.
      instance.events.push([kind, value as number]);
      if (instance.events.length > reactions.length) {
        return;
      }
      const reaction = reactions[instance.events.length - 1];
      switch (reaction.t) {
        case 'on':
          subscribe(reaction.spec);
          break;
        case 'off':
          remove(reaction.target);
          break;
        case 'fail':
          throw new Error('listener failed');
        case 'next':
        case 'return':
        case 'throw':
          send(reaction.t);
          break;
        default:
          break;
      }
    }
    const listener: StreamListener<unknown> = {
      next(value) {
        receive('next', value);
      },
      return(value) {
        receive('return', value);
      },
      throw(value) {
        receive('throw', value);
      },
    };
    instance.unsubscribe = stream.on(listener);
  }

  for (const operation of scenario.operations) {
    try {
      switch (operation.t) {
        case 'on':
          subscribe(operation.spec);
          break;
        case 'off':
          remove(operation.target);
          break;
        default:
          send(operation.t);
          break;
      }
    } catch {
      // A listener that throws is part of the scenario.
    }
  }
  return { instances, sent, ended };
}

function checkInstance(instance: Instance, sent: Event[], ended: boolean): void {
  let ends = 0;
  let previous = 0;
  for (const [kind, value] of instance.events) {
    // No event after an end.
    expect(ends).toBe(0);
    if (kind !== 'next') {
      ends++;
    }
    // Values arrive in send order, each at most once.
    expect(value).toBeGreaterThan(previous);
    previous = value;
    // Only values that were sent arrive.
    expect(sent.some((event) => event[0] === kind && event[1] === value)).toBe(true);
  }
  // Every listener that was not removed before the end gets the end once.
  if (ended && !instance.removedBeforeEnd) {
    expect(ends).toBe(1);
  }
  // A listener gets the events from the start, in order and without a gap. One
  // that was removed before the end gets a prefix. Any other gets all of them.
  if (instance.removedBeforeEnd) {
    expect(instance.events).toEqual(sent.slice(0, instance.events.length));
  } else {
    expect(instance.events).toEqual(sent);
  }
}

describe('stream listeners', () => {
  for (const [name, make] of IMPLEMENTATIONS) {
    it(`${name} delivers in order, once, and ends every listener`, () => {
      fc.assert(
        fc.property(scenarioArb, (scenario) => {
          const { instances, sent, ended } = runScenario(make(), scenario);
          for (const instance of instances) {
            checkInstance(instance, sent, ended);
          }
        }),
        FUZZ_PARAMETERS,
      );
    });
  }
});
